import { beforeEach, describe, expect, test } from "bun:test"
import { installChrome, settle, StubEvent } from "../chrome-stub"

// T2 (SPEC-2026-12-04): the Side Panel's direct-recording flow, driven through the same bridge the panel uses
// (chrome.runtime.onMessage → macro.ui). The real worker (index.ts) is imported, so the status answers, the
// record.* actions and the REC badge are the ones the panel actually talks to. Runs in its own bun process
// (isolated.test.ts) because the worker's WebSocket must be a fake and the globals would leak across files.

const stub = installChrome()
// Chrome supports TRUSTED_CONTEXTS; the browser stub needs to expose the permission-boundary API explicitly.
;(stub.chrome.storage.local as unknown as { setAccessLevel: (options: { accessLevel: string }) => Promise<void> }).setAccessLevel = async () => undefined
;(globalThis as { __OPENCODE_BROWSER_BUILD__?: string }).__OPENCODE_BROWSER_BUILD__ = "test"
;(globalThis as { __OPENCODE_BROWSER_TEST_HOOKS__?: boolean }).__OPENCODE_BROWSER_TEST_HOOKS__ = false

/** Never connects: the relay stays offline, which is the point — direct recording must not need it. */
class NoRelaySocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  readyState = NoRelaySocket.CLOSED
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  constructor(readonly url: string) {
    queueMicrotask(() => this.onclose?.({ code: 1006, reason: "", wasClean: false }))
  }
  send() {}
  close() {}
}
;(globalThis as unknown as { WebSocket: unknown }).WebSocket = NoRelaySocket

/** Captures the toolbar badge so the REC marker is checkable. */
const badgeCalls: { tabId: number; text: string }[] = []
const action = (stub.chrome as unknown as { action: { setBadgeText: (call: { tabId: number; text: string }) => Promise<unknown> } }).action
action.setBadgeText = async (call) => {
  badgeCalls.push({ tabId: call.tabId, text: call.text })
  return undefined
}

const runtimeId = (stub.chrome.runtime as unknown as { id: string }).id

// The recorder content script stub: init/stop answered, capture events are delivered by the tests.
let recorderInitOk = true
const tabsApi = stub.chrome.tabs as unknown as {
  sendMessage: (tabId: number, message: unknown, options?: unknown) => Promise<unknown>
}
tabsApi.sendMessage = async (_tabId: number, message: unknown) => {
  const action = (message as { action?: string }).action
  if (action === "macro.record.init") return recorderInitOk ? { ok: true } : { ok: false, error: "không arm được" }
  if (action === "macro.record.stop") return { flushed: 0, pending: 0 }
  return undefined
}

await import("../../src/background/index")
const { MacroActivity } = await import("../../src/background/macro/activity")

async function waitForRecovery() {
  for (let attempt = 0; attempt < 200 && MacroActivity.isRecoveryPending(); attempt++) await settle()
  expect(MacroActivity.isRecoveryPending()).toBe(false)
}

type Reply = { error?: string } & Record<string, unknown>

/** The extension page sender the worker accepts (the Side Panel's chrome.runtime.sendMessage). */
const pageSender = { id: runtimeId, url: `chrome-extension://${runtimeId}/sidepanel.html` } as chrome.runtime.MessageSender

/** Sends one macro.ui request the way the panel does and resolves the worker's answer. */
function ui(method: string, params: Record<string, unknown> = {}): Promise<Reply> {
  return new Promise((resolve) => {
    const listeners = ((stub.chrome.runtime as unknown as { onMessage: StubEvent }).onMessage).listeners
    let answered = false
    for (const listener of [...listeners]) {
      const keepOpen = listener({ action: "macro.ui", method, params }, pageSender, (response: unknown) => {
        answered = true
        resolve((response ?? {}) as Reply)
      })
      void keepOpen
    }
    setTimeout(() => {
      if (!answered) resolve({ error: "no answer" })
    }, 2_000)
  })
}

/** Delivers a content-recorder message from the target tab. */
function recorderMessage(message: Record<string, unknown>, tabId: number) {
  const listeners = ((stub.chrome.runtime as unknown as { onMessage: StubEvent }).onMessage).listeners
  for (const listener of [...listeners]) listener(message, { id: runtimeId, tab: { id: tabId }, frameId: 0 } as chrome.runtime.MessageSender, () => undefined)
}

const draftOf = async () =>
  ((await stub.chrome.storage.local.get("macroRecordingDraft")) as Record<string, unknown>).macroRecordingDraft as
    | { state: string; steps: { kind: string }[]; name: string }
    | undefined

let windowId: number
let tabId: number

async function setup(url = "https://example.com/form") {
  await waitForRecovery()
  const win = await stub.chrome.windows.create({ url })
  windowId = win.id
  tabId = [...stub.state.tabs.values()].at(-1)!.id
}

/** Start through the panel bridge, then deliver the main-frame Ready handshake. */
async function startAndReady() {
  const start = await ui("record.start", { windowId })
  expect(start.error).toBeUndefined()
  expect((start.direct as { phase: string }).phase).toBe("starting")
  recorderMessage({ action: "macro.record", sessionId: (await currentSessionId()), type: "ready", href: "https://example.com/form", title: "Form" }, tabId)
  await settle()
  const status = await ui("status")
  expect((status.direct as { phase: string }).phase).toBe("recording")
  return status
}

async function currentSessionId() {
  const marker = ((await stub.chrome.storage.session.get("macroRecordingSession")) as Record<string, unknown>).macroRecordingSession as { sessionId: string }
  return marker.sessionId
}

const clickStep = (value: string) => ({ kind: "click", selectorCandidates: [{ type: "css", value }], frame: "main" })

async function captureEvent(step: unknown, seq: number, eventId: string) {
  recorderMessage({ action: "macro.record", sessionId: await currentSessionId(), type: "event", eventId, seq, step }, tabId)
  await settle()
}

beforeEach(async () => {
  // End the previous session BEFORE wiping its storage: stop needs the recording draft to drain and release.
  await ui("record.stop").catch(() => undefined)
  await ui("record.discard").catch(() => undefined)
  await stub.chrome.storage.local.remove(["macroStore", "macroRecordingDraft"])
  await stub.chrome.storage.session.remove(["macroRecordingSession"])
  badgeCalls.length = 0
})

describe("Side Panel direct recording via the macro.ui bridge", () => {
  test("idle status reads Rảnh-adjacent: an idle direct phase with no draft, with the relay offline", async () => {
    await setup()
    const status = await ui("status")
    expect((status.direct as { phase: string }).phase).toBe("idle")
    // The relay is a dead socket here: its recording status is unknown, and that is NOT a direct error.
    expect(status.recording).toBeDefined()
    // Polling again (the panel polls ~1/s) returns the same restored state — reopen-safe.
    const again = await ui("status")
    expect((again.direct as { phase: string }).phase).toBe("idle")
  })

  test("Ghi → Starting → Ready handshake → Recording; the target tab wears the REC badge", async () => {
    await setup()
    const status = await startAndReady()
    const direct = status.direct as { phase: string; stepCount: number; target?: { tabId: number } }
    expect(direct.phase).toBe("recording")
    expect(direct.target?.tabId).toBe(tabId)
    expect(badgeCalls.some((call) => call.tabId === tabId && call.text === "REC")).toBe(true)
  })

  test("events land in the draft; Stop turns it into a Save/Bỏ draft; the raw value never reaches the shared store", async () => {
    await setup()
    await startAndReady()
    await captureEvent(clickStep("#save"), 1, "e1")
    await captureEvent({ kind: "fill", selectorCandidates: [{ type: "css", value: "#user" }], value: "minh@example.com", frame: "main" }, 2, "e2")
    const stopped = await ui("record.stop")
    const draft = stopped.direct as { phase: string; target?: { title: string; host: string }; draft?: { state: string; stepCount: number; hasPlainValues: boolean } }
    expect(draft.draft?.state).toBe("stopped")
    expect(draft.draft?.stepCount).toBe(2)
    expect(draft.target?.title).toBe("example.com")
    expect(draft.target?.host).toBe("example.com")
    expect(draft.draft?.hasPlainValues).toBe(true)
    // Unsaved drafts are invisible to the MCP surface: the list reads only the shared store.
    const list = await ui("list")
    expect((list.macros as unknown[]).length).toBe(0)
  })

  test("a zero-step draft cannot Save; Ghi lại replaces it after Start succeeds and keeps it when Start fails", async () => {
    await setup()
    await startAndReady()
    await ui("record.stop")
    const save = await ui("record.save", { name: "Trống" })
    expect(save.error).toContain("Chưa ghi được bước nào")
    expect(await draftOf()).toBeDefined()
    // Start fails (the recorder refuses to arm): the zero-step draft survives and the error explains.
    recorderInitOk = false
    const failed = await ui("record.restart", { windowId })
    expect(failed.error).toContain("Bản ghi cũ vẫn còn")
    expect((await draftOf())?.steps.length).toBe(0)
    // Start succeeds: the fresh session replaces the draft.
    recorderInitOk = true
    const restart = await ui("record.restart", { windowId })
    expect(restart.error).toBeUndefined()
    expect(((restart.direct as { phase: string }).phase)).toBe("starting")
  })

  test("rename keeps the edited name; Save writes the macro into the shared store and MCP list sees it", async () => {
    await setup()
    await startAndReady()
    await captureEvent(clickStep("#submit"), 1, "e1")
    const renamed = await ui("record.rename", { name: "Gửi form đăng ký" })
    expect(renamed.error).toBeUndefined()
    expect((await draftOf())?.name).toBe("Gửi form đăng ký")
    await ui("record.stop")
    const saved = await ui("record.save", { name: "Gửi form đăng ký" })
    expect(saved.error).toBeUndefined()
    const list = await ui("list")
    const macros = list.macros as { name: string; steps: { kind: string }[] }[]
    expect(macros.some((macro) => macro.name === "Gửi form đăng ký")).toBe(true)
    // After Save the direct state is idle again and the draft is gone.
    const status = await ui("status")
    expect((status.direct as { phase: string }).phase).toBe("idle")
    expect(await draftOf()).toBeUndefined()
  })

  test("an internal page refuses Start with the pick-a-web-tab advice", async () => {
    await setup("chrome://settings/")
    const start = await ui("record.start", { windowId })
    expect(start.error).toContain("không phải trang web thường")
  })

  test("a partial Save is labelled in data and Run is refused before any tab opens", async () => {
    await setup()
    await startAndReady()
    await captureEvent(clickStep("#one"), 1, "e1")
    // The target closes mid-recording: the worker interrupts, keeping the durable partial.
    ;(stub.chrome.tabs as unknown as { onRemoved: StubEvent }).onRemoved.emit(tabId, { windowId, isWindowClosing: false })
    await settle()
    const status = await ui("status")
    const draft = status.direct as { draft?: { state: string; stepCount: number; incomplete?: { reasons: string[] } } }
    expect(draft.draft?.state).toBe("interrupted")
    // The durable partial counts its captured step and the boundary sentinel the interruption added.
    expect(draft.draft?.stepCount).toBe(2)
    const saved = await ui("record.save", { name: "Bản thiếu bước" })
    expect(saved.error).toBeUndefined()
    const macro = (saved.macro ?? (await (await ui("list")).macros as unknown[])[0]) as { incomplete?: { reasons: string[] }; id: string }
    expect(macro.incomplete?.reasons.length).toBeGreaterThan(0)
    // The Run path (the panel's Chạy button) is refused by the engine before it can do anything.
    const run = await ui("run", { action: "start", macroId: macro.id })
    expect(run.error).toContain("chưa được ghi đủ")
  })

  test("an unresolved draft blocks a new Ghi, with the resolve-it-first advice", async () => {
    await setup()
    await startAndReady()
    await ui("record.stop")
    const start = await ui("record.start", { windowId })
    expect(start.error).toContain("Còn bản ghi macro")
    await ui("record.discard")
    const retry = await ui("record.start", { windowId })
    expect(retry.error).toBeUndefined()
    await ui("record.discard")
  })
})
