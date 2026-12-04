import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { installChrome } from "./chrome-stub"
import { macroSchemaVersion } from "../src/agent-relay/protocol"
import { MacroStore } from "../src/background/macro/store"
import { MacroActivity } from "../src/background/macro/activity"

// Task 4 (SPEC-2026-12-02): the replay engine's state machine. The content runner is a stub reply on
// chrome.tabs.sendMessage, storage is the shared chrome-stub (with a hook that can refuse chosen writes), and
// "killing the worker" is modelled by seeding the durable marker a crash would have left, then calling the
// same recovery a waking worker runs.

const stub = installChrome()

// Imported after the stub is in place (the module registers recovery on load).
const { MacroReplay } = await import("../src/background/macro/replay")

let next = 0
const click = (value: string) => ({ kind: "click", selectorCandidates: [{ type: "css", value }], frame: "main" })
const macro = (steps: unknown[], overrides: Record<string, unknown> = {}) => ({
  schemaVersion: macroSchemaVersion,
  id: `macro-${++next}`,
  name: `Macro ${next}`,
  createdAt: 1_700_000_000_000 + next,
  startUrl: "https://example.com/",
  steps,
  ...overrides,
})

/** What the stubbed runner answers for a macro.step message; default: everything works. */
let runnerReply: ((message: { action: string; step?: { kind?: string } }) => unknown) | undefined
const dispatched: { tabId: number; step: { kind: string } }[] = []
const tabs = stub.chrome.tabs as unknown as { sendMessage: (tabId: number, message: unknown) => Promise<unknown> }
const originalSendMessage = tabs.sendMessage
tabs.sendMessage = async (tabId: number, message: unknown) => {
  if ((message as { action?: string }).action !== "macro.step") return await originalSendMessage(tabId, message)
  dispatched.push({ tabId, step: (message as { step: { kind: string } }).step })
  if (runnerReply) return await runnerReply(message as { action: string })
  return { ok: true }
}
afterAll(() => {
  tabs.sendMessage = originalSendMessage
})

/** Refuses chosen chrome.storage.local.set calls (by the state they try to write), one refusal each. */
const local = stub.chrome.storage.local as unknown as { set: (items: Record<string, unknown>) => Promise<void> }
const originalSet = local.set
let refuseWrite: ((items: Record<string, unknown>) => boolean) | undefined
local.set = async (items) => {
  if (refuseWrite?.(items)) {
    refuseWrite = undefined
    throw new Error("QUOTA_BYTES quota exceeded")
  }
  return await originalSet(items)
}
afterAll(() => {
  local.set = originalSet
})

const readMarker = async () =>
  ((await stub.chrome.storage.local.get("macroRunState")) as Record<string, { macroRunState?: Record<string, unknown> }>).macroRunState

/** A focused window, so chrome.tabs.create has somewhere to open the replay tab. */
const openWindow = async () => {
  await stub.chrome.windows.create({ url: "https://example.com/" })
  return [...stub.state.tabs.values()].at(-1)!
}

/** The replay tab start() created (the last tab in the stub). */
const replayTab = () => [...stub.state.tabs.values()].at(-1)!

const reset = async () => {
  await stub.chrome.storage.local.remove(["macroStore", "macroRunState", "macroRecordStatus"])
  // The worker opens recovery-pending; these tests exercise the engine after startup hydration, so open the gate
  // the way index.ts would once the draft/marker/relay state is hydrated.
  MacroActivity.finishRecovery()
  runnerReply = undefined
  refuseWrite = undefined
  dispatched.length = 0
}
beforeEach(reset)

/** The run state a crashed worker would have left behind. */
const seedMarker = async (patch: Record<string, unknown>) => {
  await stub.chrome.storage.local.set({
    macroRunState: {
      runId: "run-seeded",
      macroId: "macro-seeded",
      stepIndex: 1,
      phase: "before-dispatch",
      startedAt: 1_700_000_000_000,
      status: "running",
      total: 3,
      ...patch,
    },
  })
}

const eventually = async (until: () => boolean | Promise<boolean>, ms = 2_000) => {
  const deadline = Date.now() + ms
  while (!(await until()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10))
}

describe("running a macro", () => {
  test("steps dispatch in order through the tab and the run completes", async () => {
    const windowTab = await openWindow()
    const saved = await MacroStore.save(macro([click("#a"), click("#b")]))
    const opened = await MacroReplay.start(saved.id)
    expect(opened.status).toBe("running")
    expect(opened.tabId).not.toBe(windowTab.id)
    await eventually(async () => (await MacroReplay.progress()).status === "complete")
    expect(dispatched.map((entry) => (entry.step as { selectorCandidates?: { value?: string }[] }).selectorCandidates?.[0]?.value)).toEqual(["#a", "#b"])
    const progress = await MacroReplay.progress()
    expect(progress).toMatchObject({ macroId: saved.id, stepIndex: 1, phase: "completed", total: 2, status: "complete" })
    expect(progress.idle).toBeUndefined()
  })

  test("progress is idle when nothing has run", async () => {
    expect(await MacroReplay.progress()).toEqual({ idle: true })
  })

  test("dismissing a completed result clears its marker but leaves the replay tab open", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#a")]))
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "complete")
    const completed = await MacroReplay.progress()
    expect(completed).toMatchObject({ status: "complete", macroId: saved.id })

    const dismissed = await MacroReplay.dismiss(completed.runId as string)
    expect(dismissed).toMatchObject({ dismissed: true, runId: completed.runId })
    expect(await MacroReplay.progress()).toEqual({ idle: true })
    expect(stub.state.tabs.has(completed.tabId as number)).toBe(true)
  })

  test("dismissing a failed result clears the marker", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#a")]))
    runnerReply = () => ({ ok: false, error: "target missing" })
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "failed")
    const failed = await MacroReplay.progress()

    await MacroReplay.dismiss(failed.runId as string)
    expect(await MacroReplay.progress()).toEqual({ idle: true })
  })

  test("a terminal-result dismissal cannot hide an in-flight replay", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#a")]))
    let releaseStep: (() => void) | undefined
    runnerReply = () => new Promise((resolve) => { releaseStep = () => resolve({ ok: true }) })
    await MacroReplay.start(saved.id)
    await eventually(() => dispatched.length === 1)
    const running = await MacroReplay.progress()

    await expect(MacroReplay.dismiss(running.runId as string)).rejects.toThrow("kết quả replay đã kết thúc")
    expect(await MacroReplay.progress()).toMatchObject({ status: "running", runId: running.runId })
    await MacroReplay.stop()
    releaseStep!()
    await eventually(async () => (await MacroReplay.progress()).idle === true)
  })

  test("a double run is refused clearly; Stop clears it and a new run may start", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#a")]))
    await seedMarker({ macroId: saved.id, status: "running" })
    expect(MacroReplay.start(saved.id)).rejects.toThrow("Đang có replay")
    await seedMarker({ macroId: saved.id, status: "interrupted" })
    expect(MacroReplay.start(saved.id)).rejects.toThrow("bị gián đoạn")
    await seedMarker({ macroId: saved.id, status: "waiting-input" })
    expect(MacroReplay.start(saved.id)).rejects.toThrow("đang chờ bạn nhập")
    await MacroReplay.stop()
    expect(await MacroReplay.progress()).toEqual({ idle: true })
    // With the field clear, the same macro runs to completion.
    await openWindow()
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "complete")
  })

  test("stop ends a run in flight: the step under way is the last dispatch, nothing resumes", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#a"), click("#b"), click("#c")]))
    // The runner holds the first step's answer until released, so the run is parked inside it when stop lands.
    let releaseStep: (() => void) | undefined
    runnerReply = () => new Promise((resolve) => {
      releaseStep = () => resolve({ ok: true })
    })
    void MacroReplay.start(saved.id)
    await eventually(() => dispatched.length === 1)
    const stopped = await MacroReplay.stop()
    expect(stopped).toMatchObject({ stopped: true, macroId: saved.id })
    expect(await MacroReplay.progress()).toEqual({ idle: true })
    // The held answer arrives after the stop: the run must end, not dispatch further.
    releaseStep!()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(dispatched.length).toBe(1)
  })

  test("missing macros and empty or non-replayable ones are refused before any tab or step", async () => {
    expect(MacroReplay.start("macro-nope")).rejects.toThrow("Không tìm thấy macro")
    await openWindow()
    await MacroStore.save(macro([]))
    expect(MacroReplay.start(`macro-${next}`)).rejects.toThrow("không có bước nào")
    await MacroStore.save(macro([{ kind: "unsupported", reason: "eval may have side effects", frame: "main" }], { incomplete: { reasons: ["eval"] } }))
    expect(MacroReplay.start(`macro-${next}`)).rejects.toThrow("eval may have side effects")
    const prefixOnly = await MacroStore.save(macro([click("#a")], { incomplete: { reasons: ["an event was lost"] } }))
    const tabsBefore = stub.state.tabs.size
    await expect(MacroReplay.start(prefixOnly.id)).rejects.toThrow("chưa hoàn chỉnh")
    expect(stub.state.tabs.size).toBe(tabsBefore)
    expect(dispatched.length).toBe(0)
    expect(await MacroReplay.progress()).toEqual({ idle: true })
  })

  test("restricted pages fail before dispatch, with the reason", async () => {
    await MacroStore.save(macro([click("#a"), click("#b"), click("#c")]))
    const tab = await stub.chrome.tabs.create({ url: "chrome://settings/" })
    await seedMarker({ macroId: `macro-${next}`, tabId: tab.id })
    await MacroReplay.recover()
    await eventually(async () => (await MacroReplay.progress()).status === "failed")
    expect(dispatched.length).toBe(0)
    expect((await MacroReplay.progress()).reason).toContain("nội bộ của trình duyệt")
  })
})

describe("write-ahead invariant (kill matrix)", () => {
  test("killed before dispatch: recovery re-runs exactly the undispatched step, then finishes", async () => {
    await MacroStore.save(macro([click("#a"), click("#b"), click("#c")]))
    const tab = await stub.chrome.tabs.create({ url: "https://example.com/" })
    // The crash left `before-dispatch` on step 1 (the second step): steps before it are done, this one never ran.
    await seedMarker({ macroId: `macro-${next}`, tabId: tab.id, stepIndex: 1, phase: "before-dispatch" })
    await MacroReplay.recover()
    await eventually(async () => (await MacroReplay.progress()).status === "complete")
    const targets = dispatched.map((entry) => (entry.step as { selectorCandidates?: { value?: string }[] }).selectorCandidates?.[0]?.value)
    expect(targets).toEqual(["#b", "#c"])
  })

  test("browser restart with a missing replay tab at step 0 reopens startUrl and dispatches the safe undispatched step", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#increment")]))
    const oldTab = await stub.chrome.tabs.create({ url: saved.startUrl, active: false })
    stub.state.tabs.delete(oldTab.id!) // browser restart closed the old replay tab but left storage.local intact
    await seedMarker({ macroId: saved.id, tabId: oldTab.id, stepIndex: 0, phase: "before-dispatch" })
    await MacroReplay.recover()
    await eventually(async () => (await MacroReplay.progress()).status === "complete")
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]!.tabId).not.toBe(oldTab.id)
    expect((await stub.chrome.tabs.get(dispatched[0]!.tabId)).url).toBe(saved.startUrl)
  })

  test("recovery does not dispatch on a replacement tab until its id is durably stored", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#increment")]))
    const oldTab = await stub.chrome.tabs.create({ url: saved.startUrl, active: false })
    stub.state.tabs.delete(oldTab.id!)
    await seedMarker({ macroId: saved.id, tabId: oldTab.id, stepIndex: 0, phase: "before-dispatch" })
    refuseWrite = (items) => {
      const marker = items.macroRunState as { phase?: string; tabId?: number } | undefined
      return marker?.phase === "before-dispatch" && marker.tabId !== oldTab.id
    }
    await MacroReplay.recover()
    await eventually(async () => (await MacroReplay.progress()).status === "interrupted")
    expect(dispatched).toHaveLength(0)
    expect((await MacroReplay.progress()).reason).toContain("Không lưu được id tab thay thế")
  })

  test("browser restart after earlier steps does not reconstruct an unknown page state", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#already-done"), click("#next")]))
    const oldTab = await stub.chrome.tabs.create({ url: saved.startUrl, active: false })
    stub.state.tabs.delete(oldTab.id!)
    await seedMarker({ macroId: saved.id, tabId: oldTab.id, stepIndex: 1, phase: "before-dispatch" })
    await MacroReplay.recover()
    await eventually(async () => (await MacroReplay.progress()).status === "interrupted")
    expect(dispatched).toHaveLength(0)
    expect((await MacroReplay.progress()).reason).toContain("tab replay đã bị đóng")
  })

  test("killed after dispatch, before the completed marker: Interrupted, never re-dispatched", async () => {
    await MacroStore.save(macro([click("#a"), click("#b"), click("#c")]))
    const tab = await stub.chrome.tabs.create({ url: "https://example.com/" })
    await seedMarker({ macroId: `macro-${next}`, tabId: tab.id, stepIndex: 1, phase: "dispatch-uncertain" })
    await MacroReplay.recover()
    await eventually(async () => (await MacroReplay.progress()).status === "interrupted")
    expect(dispatched.length).toBe(0) // the uncertain step is not replayed by anyone
    expect((await MacroReplay.progress()).reason).toContain("có thể đã chạy")
    // And it stays interrupted until the user stops it: a new Run is refused.
    expect(MacroReplay.start(`macro-${next}`)).rejects.toThrow("bị gián đoạn")
  })

  test("a refused marker write before dispatch: nothing is dispatched, the run fails with the reason", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#a")]))
    refuseWrite = (items) => (items.macroRunState as { phase?: string } | undefined)?.phase === "dispatch-uncertain"
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "failed")
    expect(dispatched.length).toBe(0)
    expect((await MacroReplay.progress()).reason).toContain("chưa dispatch gì")
    expect((await MacroReplay.progress()).reason).toContain("quota exceeded")
  })

  test("a refused completed-marker write after dispatch: the effect stays uncertain — Interrupted", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#a"), click("#b")]))
    refuseWrite = (items) => (items.macroRunState as { phase?: string } | undefined)?.phase === "completed"
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "interrupted")
    // The step dispatched (its effect happened), but the marker never said so — no step may follow.
    expect(dispatched.length).toBe(1)
    expect(await readMarker()).toMatchObject({ stepIndex: 0, phase: "dispatch-uncertain" })
    expect((await MacroReplay.progress()).reason).toContain("không lưu được marker replay")
  })

  test("the run's own status writes never leave a `running` marker behind on an unexpected error", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#a")]))
    // The runner answers garbage — the outcome is unknown, so the run stops as Interrupted.
    runnerReply = () => ({ nonsense: true })
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "interrupted")
    expect((await MacroReplay.progress()).reason).toContain("không rõ nội dung")
    void saved
  })
})

describe("recorded redirects", () => {
  test("a following assert that matches the new URL consumes itself; the run continues", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#a"), { kind: "navigation", mode: "assert", url: "https://example.com/redirected", frame: "main" }, click("#c")]))
    runnerReply = () => {
      // The click's handler navigated the replay tab, exactly as recorded.
      ;[...stub.state.tabs.values()].at(-1)!.url = "https://example.com/redirected"
      return { ok: true }
    }
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "complete")
    expect(dispatched.map((entry) => (entry.step as { kind: string }).kind)).toEqual(["click", "click"]) // the assert was never dispatched
    expect(await MacroReplay.progress()).toMatchObject({ stepIndex: 2, status: "complete" })
  })

  test("a URL change without a matching assert stops the run as Interrupted", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#a"), click("#b")]))
    runnerReply = () => {
      ;[...stub.state.tabs.values()].at(-1)!.url = "https://example.com/somewhere-else"
      return { ok: true }
    }
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "interrupted")
    expect(dispatched.length).toBe(1)
    expect((await MacroReplay.progress()).reason).toContain("nhảy sang trang khác bất thường")
  })

  test("a goto dispatches, waits out the load, and the run continues with the next step", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([{ kind: "navigation", mode: "goto", url: "https://example.com/next", frame: "main" }, click("#b")]))
    runnerReply = (message) => {
      if ((message.step as { mode?: string }).mode === "goto") {
        ;[...stub.state.tabs.values()].at(-1)!.url = "https://example.com/next"
        return { ok: true, navigating: "goto" }
      }
      return { ok: true }
    }
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "complete")
    expect(dispatched.map((entry) => (entry.step as { kind: string }).kind)).toEqual(["navigation", "click"])
  })

  test("a goto whose answer is lost is confirmed from the tab, not replayed", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([{ kind: "navigation", mode: "goto", url: "https://example.com/next", frame: "main" }, click("#b")]))
    runnerReply = (message) => {
      if ((message.step as { mode?: string }).mode === "goto") {
        ;[...stub.state.tabs.values()].at(-1)!.url = "https://example.com/next"
        throw new Error("message port closed before a response was received") // the page died mid-answer
      }
      return { ok: true }
    }
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "complete")
    expect(dispatched.length).toBe(2)
    expect((await MacroReplay.progress()).reason).toBeUndefined()
  })
})

describe("navigation acknowledgements and observational waits", () => {
  test("a successful click navigation permits the following URL wait", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([
      click("#next"),
      { kind: "wait", condition: "url", value: "https://example.com/next", timeoutMs: 100, frame: "main" },
      click("#done"),
    ]))
    runnerReply = (message) => {
      if (message.step?.kind === "click" && (message.step as { selectorCandidates?: { value: string }[] }).selectorCandidates?.[0]?.value === "#next")
        [...stub.state.tabs.values()].at(-1)!.url = "https://example.com/next"
      return { ok: true }
    }
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "complete")
    expect(await MacroReplay.progress()).toMatchObject({ status: "complete" })
    expect(dispatched.map((entry) => entry.step.kind)).toEqual(["click", "wait", "click"])
  })

  test("lost click response plus observed navigation permits only a following explicit selector wait", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([
      click("#next"),
      { kind: "wait", condition: "selector", value: "#page-title", timeoutMs: 100, frame: "main" },
      click("#done"),
    ]))
    runnerReply = (message) => {
      const selector = (message.step as { selectorCandidates?: { value: string }[] } | undefined)?.selectorCandidates?.[0]?.value
      if (message.step?.kind === "click" && selector === "#next") {
        [...stub.state.tabs.values()].at(-1)!.url = "https://example.com/next"
        throw new Error("The page moved into back/forward cache; the message channel is closed")
      }
      return { ok: true }
    }
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "complete")
    expect(await MacroReplay.progress()).toMatchObject({ status: "complete" })
    expect(dispatched.map((entry) => entry.step.kind)).toEqual(["click", "wait", "click"])
  })

  test("lost click response without an explicit following wait/assert stays interrupted and never retries the click", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#next"), click("#dangerous-next")]))
    runnerReply = (message) => {
      if (message.step?.kind === "click") {
        [...stub.state.tabs.values()].at(-1)!.url = "https://example.com/next"
        throw new Error("Could not establish connection. Receiving end does not exist.")
      }
      return { ok: true }
    }
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "interrupted")
    expect(await MacroReplay.progress()).toMatchObject({ status: "interrupted" })
    expect(dispatched.map((entry) => entry.step.kind)).toEqual(["click"])
  })

  test("an inert press is redelivered while the recorded landing hasn't appeared", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#row"), { kind: "navigation", mode: "assert", url: "https://example.com/board", frame: "main" }]))
    let rowClicks = 0
    runnerReply = () => {
      if ((dispatched.at(-1)?.step as { kind?: string })?.kind === "click") {
        rowClicks += 1
        if (rowClicks >= 2) [...stub.state.tabs.values()].at(-1)!.url = "https://example.com/board"
        return { ok: true }
      }
      return { ok: true }
    }
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "complete", 8_000)
    expect(await MacroReplay.progress()).toMatchObject({ status: "complete", stepIndex: 1 })
    expect(rowClicks).toBe(2)
  })

  test("redelivery is capped at two attempts, then the assert still validates", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#row"), { kind: "navigation", mode: "assert", url: "https://example.com/board", frame: "main" }]))
    let clickDeliveries = 0
    runnerReply = (message) => {
      const kind = (message.step as { kind?: string } | undefined)?.kind
      if (kind === "click") {
        clickDeliveries += 1
        return { ok: true }
      }
      return { ok: false, error: "The page is at https://example.com/workspace, expected https://example.com/board" }
    }
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "failed", 8_000)
    expect(await MacroReplay.progress()).toMatchObject({ status: "failed" })
    expect(clickDeliveries).toBe(3)
  })

  test("a navigation after the final recorded step is the run's landing and completes", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#finish")]))
    runnerReply = () => {
      [...stub.state.tabs.values()].at(-1)!.url = "https://example.com/board"
      return { ok: true }
    }
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "complete")
    expect(await MacroReplay.progress()).toMatchObject({ status: "complete", stepIndex: 0 })
  })

  test("a lost click response with an observed navigation on the final step still completes", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#finish")]))
    runnerReply = () => {
      [...stub.state.tabs.values()].at(-1)!.url = "https://example.com/board"
      throw new Error("Could not establish connection. Receiving end does not exist.")
    }
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "complete")
    expect(await MacroReplay.progress()).toMatchObject({ status: "complete", stepIndex: 0 })
  })

  test("observational wait retries boundedly while the new document's content listener appears", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([{ kind: "wait", condition: "selector", value: "#ready", timeoutMs: 100, frame: "main" }]))
    let waitAttempts = 0
    runnerReply = (message) => {
      if (message.step?.kind === "wait" && ++waitAttempts < 3)
        throw new Error("Could not establish connection. Receiving end does not exist.")
      return { ok: true }
    }
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "complete")
    expect(await MacroReplay.progress()).toMatchObject({ status: "complete" })
    expect(waitAttempts).toBe(3)
  })
})

describe("redacted fills (waiting-input)", () => {
  const redactedFill = { kind: "fill", selectorCandidates: [{ type: "css", value: "#password" }], value: "", redacted: true, frame: "main" }

  test("the run pauses at a redacted fill without dispatching it; Continue goes on from the next step", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([click("#a"), redactedFill, click("#c")]))
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "waiting-input")
    expect(dispatched.map((entry) => (entry.step as { selectorCandidates?: { value?: string }[] }).selectorCandidates?.[0]?.value)).toEqual(["#a"])
    const progress = await MacroReplay.progress()
    expect(progress).toMatchObject({ stepIndex: 1, phase: "before-dispatch", status: "waiting-input" })
    expect(progress.reason).toContain("nhập giá trị trên tab replay")
    // The user typed the value on the tab and pressed Continue: the fill is never dispatched, the run resumes.
    const resumed = await MacroReplay.continueRun()
    expect(resumed.status).toBe("running")
    await eventually(async () => (await MacroReplay.progress()).status === "complete")
    expect(dispatched.map((entry) => (entry.step as { selectorCandidates?: { value?: string }[] }).selectorCandidates?.[0]?.value)).toEqual(["#a", "#c"])
    expect(await MacroReplay.progress()).toMatchObject({ stepIndex: 2, status: "complete" })
  })

  test("Continue on a tab that moved to another origin stops the run as Interrupted", async () => {
    await openWindow()
    const saved = await MacroStore.save(macro([redactedFill, click("#c")]))
    await MacroReplay.start(saved.id)
    await eventually(async () => (await MacroReplay.progress()).status === "waiting-input")
    replayTab().url = "https://other-origin.example/login"
    await MacroReplay.continueRun()
    await eventually(async () => (await MacroReplay.progress()).status === "interrupted")
    expect((await MacroReplay.progress()).reason).toContain("other-origin.example")
    expect(dispatched.length).toBe(0)
  })

  test("Continue with nothing waiting is refused; the same for Stop", async () => {
    expect(MacroReplay.continueRun()).rejects.toThrow("đang chờ nhập")
    expect(MacroReplay.stop()).rejects.toThrow("Không có replay macro nào đang chạy")
  })
})
