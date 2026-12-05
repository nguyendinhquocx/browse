import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test"
import { installChrome, StubEvent, settle } from "./chrome-stub"
import { macroSchemaVersion } from "../src/agent-relay/protocol"
import { MacroStore } from "../src/background/macro/store"
import { MacroActivity } from "../src/background/macro/activity"

// T1 (SPEC-2026-12-04): the direct-recording engine. The recorder content script is stubbed at the message
// boundary (init/stop answered, capture events driven by the test), storage is the shared chrome-stub, and
// "navigation" is the stub's webNavigation.onCommitted event — the same ordering barrier the worker uses.

const stub = installChrome()

const { MacroRecording } = await import("../src/background/macro/recording")
const { MacroReplay } = await import("../src/background/macro/replay")
// The navigation/new-tab/tab-closed boundaries are registered by index.ts in the real worker.
MacroRecording.watchTargets()

type Answer = { ok?: boolean; error?: string }
let answers: (Answer | undefined)[] = []
const respond = (response: unknown) => {
  answers.push(response as Answer)
}

const runtimeId = (stub.chrome.runtime as unknown as { id: string }).id

// The recorder content script: init/stop answered like the real one; capture events are driven by the tests.
const tabs = stub.chrome.tabs as unknown as {
  sendMessage: (tabId: number, message: unknown, options?: { frameId?: number }) => Promise<unknown>
}
const originalSendMessage = tabs.sendMessage
let stopReply: { flushed: number; pending: number } = { flushed: 0, pending: 0 }
let frameStopReplies = new Map<number, { flushed: number; pending: number }>()
let frameStatusReplies = new Map<number, { ok: boolean; sessionId: string; documentId?: string }>()
let initFails = false
tabs.sendMessage = async (tabId: number, message: unknown, options?: { frameId?: number }) => {
  const action = (message as { action?: string }).action
  if (action === "macro.record.init") return initFails ? { ok: false, error: "không arm được" } : { ok: true }
  if (action === "macro.record.status") return frameStatusReplies.get(options?.frameId ?? 0)
  if (action === "macro.record.stop") return frameStopReplies.get(options?.frameId ?? 0) ?? stopReply
  return await originalSendMessage(tabId, message)
}
afterAll(() => {
  tabs.sendMessage = originalSendMessage
})

// chrome.scripting.executeScript resolves like a real injection (the stub's lenient no-op already does).

/** Captures the storage access-level restriction the worker must set before it talks to content scripts. */
const storageLocal = stub.chrome.storage.local as unknown as Record<string, unknown>
let accessLevelCalls: string[] = []
let rejectAccessLevel = false
const originalSetAccessLevel = storageLocal.setAccessLevel
storageLocal.setAccessLevel = async (options: { accessLevel: string }) => {
  accessLevelCalls.push(options.accessLevel)
  if (rejectAccessLevel) throw new Error("permission denied")
}
const scripting = (stub.chrome as unknown as { scripting: { executeScript: (...args: any[]) => Promise<unknown> } }).scripting
const originalExecuteScript = scripting.executeScript
let scriptInjectionCalls = 0
scripting.executeScript = async (...args) => {
  scriptInjectionCalls++
  return await originalExecuteScript(...args)
}
afterAll(() => {
  if (originalSetAccessLevel) storageLocal.setAccessLevel = originalSetAccessLevel
  scripting.executeScript = originalExecuteScript
  setSystemTime()
})

const draftOf = async () =>
  ((await stub.chrome.storage.local.get("macroRecordingDraft")) as Record<string, unknown>).macroRecordingDraft as
    | { state: string; steps: { kind: string }[]; eventIds: string[]; seq: number; macroId: string; name: string; incomplete?: { reasons: string[] }; createdAt: number; startUrl: string }
    | undefined
const markerOf = async () =>
  ((await stub.chrome.storage.session.get("macroRecordingSession")) as Record<string, unknown>).macroRecordingSession as
    | { sessionId: string; tabId: number }
    | undefined

let sessionId = ""
let targetTabId = -1

/** The sender envelope a content script in the target tab produces. */
const sender = (tabId = targetTabId, id = runtimeId) => ({ id, tab: { id: tabId }, frameId: 0 }) as chrome.runtime.MessageSender

/** Drives one capture event through the worker's validation + durable append. */
function event(step: unknown, seq: number, eventId: string, session = sessionId, from = sender(), reply = respond) {
  return MacroRecording.onRecorderMessage({ action: "macro.record", sessionId: session, type: "event", eventId, seq, step }, from, reply)
}
function ready(href: string, from = sender(), session = sessionId) {
  return MacroRecording.onRecorderMessage({ action: "macro.record", sessionId: session, type: "ready", href, title: "New" }, from, respond)
}

const commit = (details: { tabId?: number; frameId?: number; url?: string; transitionType?: string } = {}) =>
  ((stub.chrome as unknown as { webNavigation: { onCommitted: StubEvent } }).webNavigation.onCommitted).emit({
    tabId: targetTabId,
    frameId: 0,
    url: "https://example.com/next",
    ...details,
  })

const click = (value: string) => ({ kind: "click", selectorCandidates: [{ type: "css", value }], frame: "main" })

/** A focused window with one active web tab — the Start target. */
async function setup(overrides: { url?: string; lent?: boolean } = {}) {
  accessLevelCalls = []
  initFails = false
  stopReply = { flushed: 0, pending: 0 }
  frameStopReplies = new Map()
  frameStatusReplies = new Map()
  const win = await stub.chrome.windows.create({ url: overrides.url ?? "https://example.com/form" })
  const tab = [...stub.state.tabs.values()].at(-1)!
  targetTabId = tab.id
  MacroRecording.setDeps({ isLent: () => overrides.lent === true, badgesChanged: () => undefined })
  return { win, tab }
}

/** Start + main-frame Ready handshake, so the session is capturing. */
async function started(url?: string) {
  await setup({ url })
  const before = MacroActivity.directRecordingTarget()
  expect(before).toBeUndefined()
  await MacroRecording.start({ windowId: (await lastWindow()).id })
  const marker = await markerOf()
  expect(marker).toBeDefined()
  sessionId = marker!.sessionId
  ready("https://example.com/form")
  await settle()
  const status = await MacroRecording.status()
  expect(status.phase).toBe("recording")
  expect(MacroActivity.directRecordingTarget()?.tabId).toBe(targetTabId)
}

async function lastWindow() {
  const windows = await stub.chrome.windows.getAll()
  return windows.at(-1)!
}

const reset = async () => {
  rejectAccessLevel = false
  scriptInjectionCalls = 0
  if (originalSetAccessLevel) storageLocal.setAccessLevel = originalSetAccessLevel
  // End any session the previous test left, so the module's in-memory session/leases reset with the storage.
  try {
    await MacroRecording.stop()
  } catch {
    /* nothing recording */
  }
  try {
    await MacroRecording.discard()
  } catch {
    /* nothing to discard */
  }
  await stub.chrome.storage.local.remove(["macroStore", "macroRecordingDraft", "macroRecordStatus", "macroRunState"])
  await stub.chrome.storage.session.remove(["macroRecordingSession"])
  // The worker opens recovery-pending; these tests run after startup hydration, like index.ts opens the gate.
  MacroActivity.finishRecovery()
  MacroActivity.releaseGlobal("direct-recording")
  MacroActivity.releaseGlobal("macro-replay")
  answers = []
}

beforeEach(reset)

describe("direct recording: Start", () => {
  test("starts on the active tab of the given window without any relay, injects dynamically after Start only", async () => {
    const { win } = await setup()
    // A second window with its own active tab: the given window wins, not "anywhere".
    await stub.chrome.windows.create({ url: "https://other.example/" })
    const direct = await MacroRecording.start({ windowId: win.id })
    expect(direct.phase).toBe("starting")
    expect(MacroActivity.directRecordingTarget()?.tabId).toBe(targetTabId)
    const marker = await markerOf()
    expect(marker?.tabId).toBe(targetTabId)
    const draft = await draftOf()
    expect(draft?.state).toBe("recording")
    expect(draft?.startUrl).toBe("https://example.com/form")
    expect(accessLevelCalls).toEqual(["TRUSTED_CONTEXTS"])
    // Draft exists only in the local store; the shared macro store is untouched before Save.
    expect((await stub.chrome.storage.local.get("macroStore")).macroStore).toBeUndefined()
  })

  test("a browser/internal page refuses with the pick-a-web-tab advice; a lent tab refuses with the return-the-tab advice", async () => {
    await setup({ url: "chrome://settings/" })
    await expect(MacroRecording.start({})).rejects.toThrow("không phải trang web thường")
    await setup({ lent: true })
    await expect(MacroRecording.start({})).rejects.toThrow("đang cho agent dùng")
  })

  test("injection failure rolls the whole start back: no draft, no marker, leases free", async () => {
    await setup()
    initFails = true
    await expect(MacroRecording.start({})).rejects.toThrow("Không cài được recorder")
    expect(await draftOf()).toBeUndefined()
    expect(await markerOf()).toBeUndefined()
    expect(MacroActivity.directRecordingTarget()).toBeUndefined()
    // And the gate is open again for a fixed retry.
    initFails = false
    await MacroRecording.start({})
    expect((await MacroRecording.status()).phase).toBe("starting")
    await MacroRecording.discard()
  })

  test("Starting only becomes Recording after the main-frame Ready handshake", async () => {
    await setup()
    await MacroRecording.start({})
    expect((await MacroRecording.status()).phase).toBe("starting")
    const marker = await markerOf()
    sessionId = marker!.sessionId
    ready("https://example.com/form")
    await settle()
    expect((await MacroRecording.status()).phase).toBe("recording")
    await MacroRecording.discard()
  })

  test("an unresolved draft blocks a new direct Start", async () => {
    await started()
    await MacroRecording.stop()
    await expect(MacroRecording.start({})).rejects.toThrow("Còn bản ghi macro chưa lưu hoặc bỏ")
    await MacroRecording.discard()
    await MacroRecording.start({}) // the gate is open again
    await MacroRecording.discard()
  })
})

describe("direct recording: event validation", () => {
  test("extension-sender, tab, session and shape are all validated before an append", async () => {
    await started()
    // A forged sender (another extension id) is rejected without touching the draft.
    event(click("#a"), 1, "e1", sessionId, sender(targetTabId, "not-the-extension"))
    await settle()
    expect((await draftOf())?.steps.length ?? 0).toBe(0)
    // An unarmed frame in the same tab is also rejected (sender.frameId is a Chrome-provided boundary).
    event(click("#a"), 1, "frame-event", sessionId, { ...sender(), frameId: 3 } as chrome.runtime.MessageSender)
    await settle()
    expect((await draftOf())?.steps.length ?? 0).toBe(0)
    // A real-looking event from another tab is rejected.
    const other = await stub.chrome.tabs.create({ url: "https://else.example/", windowId: (await lastWindow()).id })
    event(click("#a"), 1, "e1", sessionId, sender(other.id!))
    await settle()
    expect((await draftOf())?.steps.length ?? 0).toBe(0)
    // A wrong session id is rejected.
    event(click("#a"), 1, "e1", "another-session")
    await settle()
    expect((await draftOf())?.steps.length ?? 0).toBe(0)
    // An invalid step shape is refused (and the loss sentinel from the seq gap is still written).
    event({ kind: "click", selectorCandidates: [], frame: "main" }, 2, "e2")
    await settle()
    const draft = await draftOf()
    expect(draft?.incomplete?.reasons.length).toBeGreaterThan(0)
    await MacroRecording.discard()
  })

  test("storage.local stops answering content scripts: the access level is restricted at capture init", async () => {
    await started()
    expect(accessLevelCalls).toContain("TRUSTED_CONTEXTS")
    await MacroRecording.discard()
  })

  test("Start fails closed before injection when TRUSTED_CONTEXTS is missing or rejected", async () => {
    await setup()
    const original = storageLocal.setAccessLevel
    storageLocal.setAccessLevel = undefined
    const beforeMissing = scriptInjectionCalls
    await expect(MacroRecording.start({})).rejects.toThrow("không hỗ trợ giới hạn quyền đọc storage")
    expect(scriptInjectionCalls).toBe(beforeMissing)
    expect(await draftOf()).toBeUndefined()
    expect(await markerOf()).toBeUndefined()

    storageLocal.setAccessLevel = async () => { throw new Error("permission denied") }
    await expect(MacroRecording.start({})).rejects.toThrow("Không khóa được storage")
    expect(scriptInjectionCalls).toBe(beforeMissing)
    expect(await draftOf()).toBeUndefined()
    expect(await markerOf()).toBeUndefined()
    storageLocal.setAccessLevel = original
  })

  test("trusted click/fill/check/select append in order behind a durable ACK; password fills only pass redacted", async () => {
    await started()
    event(click("#save"), 1, "e1")
    event({ kind: "fill", selectorCandidates: [{ type: "css", value: "#name" }], value: "Ghi chu", frame: "main" }, 2, "e2")
    event({ kind: "check", selectorCandidates: [{ type: "css", value: "#agree" }], checked: true, frame: "main" }, 3, "e3")
    event({ kind: "select", selectorCandidates: [{ type: "css", value: "#plan" }], value: "pro", frame: "main" }, 4, "e4")
    // A redacted fill with a value is invalid by schema: the worker refuses it outright.
    event({ kind: "fill", selectorCandidates: [{ type: "css", value: "#pw" }], value: "hunter2", redacted: true, frame: "main" }, 5, "e5")
    event({ kind: "fill", selectorCandidates: [{ type: "css", value: "#pw" }], value: "", redacted: true, frame: "main" }, 5, "e5")
    await settle()
    const draft = await draftOf()
    expect(draft?.steps.map((step) => step.kind)).toEqual(["click", "fill", "check", "select", "fill"])
    expect(answers.slice(-6).map((answer) => answer?.ok)).toEqual([true, true, true, true, false, true])
    // The raw value lives only in the local draft — never in the shared store before an explicit Save.
    expect((await stub.chrome.storage.local.get("macroStore")).macroStore).toBeUndefined()
    await MacroRecording.discard()
  })

  test("an event is ACKed only after its durable write; a refused write means no ACK and no append", async () => {
    await started()
    const local = stub.chrome.storage.local as unknown as { set: (items: Record<string, unknown>) => Promise<void> }
    const originalSet = local.set
    local.set = async (items) => {
      if ("macroRecordingDraft" in items) throw new Error("QUOTA_BYTES quota exceeded")
      return await originalSet(items)
    }
    afterAll(() => {
      local.set = originalSet
    })
    event(click("#save"), 1, "e1")
    await settle()
    expect(answers.at(-1)?.ok).toBe(false)
    expect((await draftOf())?.steps.length ?? 0).toBe(0)
    local.set = originalSet
    await MacroRecording.discard()
  })

  test("events lost before the worker received them become a boundary sentinel, not a silent hole", async () => {
    await started()
    event(click("#first"), 1, "e1")
    event(click("#third"), 3, "e3") // seq 2 never arrived
    await settle()
    const draft = await draftOf()
    // The loss sentinel sits at the hole; the event that did arrive is still captured after it.
    expect(draft?.steps.map((step) => step.kind)).toEqual(["click", "unsupported", "click"])
    expect(draft?.incomplete?.reasons).toContain("Một thao tác bị mất khi gửi tới nền")
    event(click("#fourth"), 4, "e4")
    await settle()
    const afterGap = await draftOf()
    expect(afterGap?.steps.map((step) => step.kind)).toEqual(["click", "unsupported", "click", "click"])
    await MacroRecording.discard()
  })

  test("outbox retries dedupe by event id: the same event is ACKed again but never appended twice", async () => {
    await started()
    event(click("#save"), 1, "e1")
    await settle()
    event(click("#save"), 1, "e1") // the retry the real outbox would send after a lost ACK
    await settle()
    expect((await draftOf())?.steps.length).toBe(1)
    expect(answers.at(-1)?.ok).toBe(true)
    // A different event reusing an old sequence is stale, not a duplicate: refused.
    event(click("#save"), 1, "e9")
    await settle()
    expect((await draftOf())?.steps.length).toBe(1)
    expect(answers.at(-1)?.ok).toBe(false)
    await MacroRecording.discard()
  })

  test("sub-frame capture (iframes), new tabs, file inputs and multi-selects land as unsupported sentinels", async () => {
    const webNavigation = (stub.chrome as unknown as { webNavigation: { getAllFrames: (options: { tabId: number }) => Promise<unknown[]> } }).webNavigation
    const originalFrames = webNavigation.getAllFrames
    webNavigation.getAllFrames = async () => [
      { frameId: 0, url: "https://example.com/form" },
      { frameId: 3, url: "https://embed.example/frame" },
    ]
    try {
      await started()
      // Main and subframe use independent sequences; the frame-3 sentinel is covered only after that frame was armed.
      event(click("#main"), 1, "main-1")
      const onSubFrame = sender(targetTabId) as chrome.runtime.MessageSender & { frameId: number }
      Object.defineProperty(onSubFrame, "frameId", { value: 3 })
      event({ kind: "unsupported", reason: "Thao tác bên trong iframe không chạy lại được", frame: "main" }, 1, "sub-1", sessionId, onSubFrame, respond)
      event({ kind: "unsupported", reason: "Chọn file không chạy lại được", frame: "main" }, 2, "main-2")
      event({ kind: "unsupported", reason: "Chọn nhiều lựa chọn cùng lúc không chạy lại được", frame: "main" }, 3, "main-3")
      await settle()
      let draft = await draftOf()
      expect(draft?.steps.filter((step) => step.kind === "unsupported").length).toBe(3)
      expect(draft?.incomplete?.reasons.length).toBeGreaterThanOrEqual(1)
      // A click that opened a new tab is caught by the worker itself, from the opener relationship.
      const win = await lastWindow()
      const created = stub.chrome.tabs as unknown as { onCreated: StubEvent }
      const opener = await stub.chrome.tabs.create({ windowId: win.id, url: "https://popup.example/" })
      Object.defineProperty(opener, "openerTabId", { value: targetTabId })
      created.onCreated.emit(opener)
      await settle()
      draft = await draftOf()
      expect(draft?.steps.some((step) => step.kind === "unsupported")).toBe(true)
      expect(draft?.incomplete?.reasons).toContain("Thao tác mở tab/cửa sổ mới không chạy lại được")
      await MacroRecording.discard()
    } finally {
      webNavigation.getAllFrames = originalFrames
    }
  })
})

describe("direct recording: navigation ordering", () => {
  test("click then full navigation keeps trigger-before-navigation as an assert; the new document re-arms", async () => {
    await started()
    event(click("#go"), 1, "e1")
    await settle()
    // The click navigates: the main frame commits, the worker goes Reconnecting and re-injects.
    commit({ url: "https://example.com/next", transitionType: "link" })
    await settle()
    expect((await MacroRecording.status()).phase).toBe("reconnecting")
    ready("https://example.com/next")
    await settle()
    const status = await MacroRecording.status()
    expect(status.phase).toBe("recording")
    const draft = await draftOf()
    expect(draft?.steps.map((step) => step.kind)).toEqual(["click", "navigation"])
    expect((draft?.steps[1] as { mode?: string }).mode).toBe("assert")
    await MacroRecording.discard()
  })

  test("SPA history navigation after a durable click is recorded as an assert without reconnecting", async () => {
    await started()
    event(click("#route"), 1, "e1")
    await settle()
    ;((stub.chrome as unknown as { webNavigation: { onHistoryStateUpdated: StubEvent } }).webNavigation.onHistoryStateUpdated).emit({
      tabId: targetTabId,
      frameId: 0,
      url: "https://example.com/app/settings",
      transitionType: "link",
    })
    await settle()
    const draft = await draftOf()
    expect(draft?.steps.map((step) => step.kind)).toEqual(["click", "navigation"])
    expect((draft?.steps[1] as { mode?: string }).mode).toBe("assert")
    expect((await MacroRecording.status()).phase).toBe("recording")
    await MacroRecording.discard()
  })

  test("a fill ACK cannot stand in for an unrecorded Enter/form-submit trigger", async () => {
    await started()
    event({ kind: "fill", selectorCandidates: [{ type: "css", value: "#email" }], value: "a@example.com", frame: "main" }, 1, "fill-1")
    await settle()
    commit({ url: "https://example.com/submitted", transitionType: "form_submit" })
    await settle()
    ready("https://example.com/submitted")
    await settle()
    const draft = await draftOf()
    expect(draft?.steps.map((step) => step.kind)).toEqual(["fill", "unsupported"])
    expect(draft?.incomplete?.reasons).toContain("Một thao tác gây điều hướng bị mất khi ghi")
    await MacroRecording.discard()
  })

  test("SPA submit and delayed SPA redirects are not falsely attributed to a prior fill or click", async () => {
    const history = (transitionType: string, url: string) =>
      ((stub.chrome as unknown as { webNavigation: { onHistoryStateUpdated: StubEvent } }).webNavigation.onHistoryStateUpdated).emit({
        tabId: targetTabId,
        frameId: 0,
        url,
        transitionType,
      })
    await started()
    event({ kind: "fill", selectorCandidates: [{ type: "css", value: "#email" }], value: "a@example.com", frame: "main" }, 1, "fill-1")
    await settle()
    history("form_submit", "https://example.com/spa-submit")
    await settle()
    let draft = await draftOf()
    expect(draft?.steps.map((step) => step.kind)).toEqual(["fill", "unsupported"])
    await MacroRecording.discard()

    await started()
    event(click("#old-route"), 1, "click-1")
    await settle()
    setSystemTime(Date.now() + 6_000)
    history("generated", "https://example.com/unrelated-spa-route")
    await settle()
    draft = await draftOf()
    expect(draft?.steps.map((step) => step.kind)).toEqual(["click", "unsupported"])
    expect(draft?.incomplete?.reasons).toContain("Một thao tác gây điều hướng bị mất khi ghi")
    await MacroRecording.discard()
    setSystemTime()
  })

  test("an unrelated typed/address-bar navigation after an older click is not falsely attributed to that click", async () => {
    await started()
    event(click("#no-navigation"), 1, "e1")
    await settle()
    commit({ url: "https://example.com/typed-target", transitionType: "typed" })
    await settle()
    ready("https://example.com/typed-target")
    await settle()
    const draft = await draftOf()
    expect(draft?.steps.map((step) => step.kind)).toEqual(["click", "unsupported"])
    expect(draft?.incomplete?.reasons).toContain("Một thao tác gây điều hướng bị mất khi ghi")
    await MacroRecording.discard()
  })

  test("a delayed navigation cannot reuse an old durable click trigger", async () => {
    await started()
    event(click("#old-click"), 1, "e1")
    await settle()
    setSystemTime(Date.now() + 6_000)
    commit({ url: "https://example.com/later", transitionType: "generated" })
    await settle()
    ready("https://example.com/later")
    await settle()
    const draft = await draftOf()
    expect(draft?.steps.map((step) => step.kind)).toEqual(["click", "unsupported"])
    expect(draft?.incomplete?.reasons).toContain("Một thao tác gây điều hướng bị mất khi ghi")
    await MacroRecording.discard()
    setSystemTime()
  })

  test("a navigation whose trigger was lost before the worker received it becomes a sentinel at the boundary", async () => {
    await started()
    // No ACKed trigger: the landing is a loss, made loud before anything else is captured there.
    commit({ url: "https://example.com/mystery", transitionType: "typed" })
    await settle()
    ready("https://example.com/mystery")
    await settle()
    const draft = await draftOf()
    expect(draft?.steps.map((step) => step.kind)).toEqual(["unsupported"])
    expect(draft?.incomplete?.reasons).toContain("Một thao tác gây điều hướng bị mất khi ghi")
    await MacroRecording.discard()
  })
})

describe("direct recording: Stop / Discard / Save", () => {
  test("Stop revokes the session before draining: stale events are dropped, the draft awaits Save", async () => {
    await started()
    event(click("#one"), 1, "e1")
    await settle()
    const state = await MacroRecording.stop()
    expect(state.draft?.state).toBe("stopped")
    expect(state.draft?.stepCount).toBe(1)
    // After the revocation the recorder's late event is refused, not appended.
    event(click("#late"), 2, "e2")
    await settle()
    expect((await draftOf())?.steps.length).toBe(1)
    expect(answers.at(-1)?.ok).toBe(false)
    expect(MacroActivity.directRecordingTarget()).toBeUndefined()
  })

  test("Stop aggregates every armed frame; a hidden iframe queue loss cannot look complete", async () => {
    const webNavigation = (stub.chrome as unknown as { webNavigation: { getAllFrames: (options: { tabId: number }) => Promise<unknown[]> } }).webNavigation
    const originalFrames = webNavigation.getAllFrames
    webNavigation.getAllFrames = async () => [
      { frameId: 0, url: "https://example.com/form" },
      { frameId: 3, url: "https://embed.example/frame" },
    ]
    try {
      await started()
      event(click("#one"), 1, "e1")
      await settle()
      frameStopReplies.set(0, { flushed: 1, pending: 0 })
      frameStopReplies.set(3, { flushed: 0, pending: 1 })
      await MacroRecording.stop()
      const draft = await draftOf()
      expect(draft?.incomplete?.reasons).toContain("Có thao tác chưa được xác nhận khi dừng ghi")
      expect(draft?.steps.some((step) => step.kind === "unsupported")).toBe(true)
    } finally {
      webNavigation.getAllFrames = originalFrames
    }
  })

  test("an unconfirmed stop drain becomes a loss sentinel instead of a clean macro", async () => {
    await started()
    stopReply = { flushed: 0, pending: 2 } // the content script could not ACK its whole outbox
    await MacroRecording.stop()
    const draft = await draftOf()
    expect(draft?.steps.some((step) => step.kind === "unsupported")).toBe(true)
    expect(draft?.incomplete?.reasons).toContain("Có thao tác chưa được xác nhận khi dừng ghi")
  })

  test("zero steps cannot Save; Ghi lại replaces only a zero-step draft, and keeps it when Start fails", async () => {
    await started()
    await MacroRecording.stop()
    expect((await MacroRecording.status()).draft?.stepCount).toBe(0)
    await expect(MacroRecording.save({ name: "Không bước" })).rejects.toThrow("Chưa ghi được bước nào")
    // Ghi lại with a failing Start keeps the zero-step draft and explains.
    initFails = true
    await expect(MacroRecording.restart({})).rejects.toThrow("Bản ghi cũ vẫn còn")
    expect((await draftOf())?.steps.length).toBe(0)
    // Ghi lại with a working Start replaces it with the new session.
    initFails = false
    await MacroRecording.restart({})
    const marker = await markerOf()
    expect(marker).toBeDefined()
    sessionId = marker!.sessionId
    ready("https://example.com/form")
    await settle()
    expect((await MacroRecording.status()).phase).toBe("recording")
    await MacroRecording.discard()
  })

  test("concurrent Ghi lại and Ghi cannot let an old zero-step backup overwrite the new live session", async () => {
    await started()
    await MacroRecording.stop()
    const oldDraft = await draftOf()
    const [restart, competingStart] = await Promise.allSettled([
      MacroRecording.restart({}),
      MacroRecording.start({}),
    ])
    expect(restart.status).toBe("fulfilled")
    expect(competingStart.status).toBe("rejected")
    const current = await draftOf()
    expect(current?.state).toBe("recording")
    expect(current?.macroId).not.toBe(oldDraft?.macroId)
    expect((await markerOf())?.tabId).toBe(targetTabId)
    await MacroRecording.discard()
  })

  test("Save writes a valid MacroRecord into the shared store; retry with the same draft is idempotent", async () => {
    await started()
    event(click("#save"), 1, "e1")
    await settle()
    await MacroRecording.stop()
    const { macro } = await MacroRecording.save({ name: "Đăng nhập form" })
    const record = macro as { id: string; name: string; steps: unknown[]; createdAt: number }
    expect(record.name).toBe("Đăng nhập form")
    expect(await draftOf()).toBeUndefined()
    expect((await MacroStore.list()).length).toBe(1)
    const second = MacroRecording.save({ name: "Đăng nhập form" })
    await expect(second).rejects.toThrow("Chưa có bản ghi nào") // the draft is gone; a retry cannot duplicate it
    expect((await MacroStore.list()).filter((entry) => entry.name === "Đăng nhập form").length).toBe(1)
  })

  test("a Save that hits the store caps keeps the draft and the retry can succeed (quota failure is not a lie)", async () => {
    await started()
    event(click("#save"), 1, "e1")
    await settle()
    await MacroRecording.stop()
    // Fill the shared store to its cap: 100 minimal macros.
    for (let i = 0; i < 100; i++) {
      await MacroStore.save({ schemaVersion: macroSchemaVersion, id: `filler-${i}`, name: `F${i}`, createdAt: i, startUrl: "https://example.com/", steps: [click("#x")] })
    }
    await expect(MacroRecording.save({ name: "Vượt số lượng" })).rejects.toThrow("đầy")
    expect(await draftOf()).toBeDefined() // the draft survives a failed save
    // Free room, then retry: same draft, no duplicate.
    await MacroStore.remove("filler-0")
    await MacroRecording.save({ name: "Vượt số lượng" })
    const list = await MacroStore.list()
    expect(list.filter((entry) => entry.name === "Vượt số lượng").length).toBe(1)
  })

  test("Discard clears draft, marker and listeners; the tab is untouched and a new Start works", async () => {
    await started()
    const tabsBefore = [...stub.state.tabs.values()].length
    await MacroRecording.discard()
    expect(await draftOf()).toBeUndefined()
    expect(await markerOf()).toBeUndefined()
    expect([...stub.state.tabs.values()].length).toBe(tabsBefore)
    await MacroRecording.start({})
    expect((await MacroRecording.status()).phase).toBe("starting")
    await MacroRecording.discard()
  })

  test("a partial Save carries incomplete.reasons and an unsupported sentinel, and the replay engine refuses to Run it", async () => {
    await started()
    event(click("#one"), 1, "e1")
    await settle()
    // The target closes mid-recording: Interrupted with the durable partial.
    ;(stub.chrome.tabs as unknown as { onRemoved: StubEvent }).onRemoved.emit(targetTabId, { windowId: 1, isWindowClosing: false })
    await settle()
    const status = await MacroRecording.status()
    expect(status.draft?.state).toBe("interrupted")
    await MacroRecording.save({ name: "Bản thiếu bước" })
    const [saved] = await MacroStore.list()
    expect(saved?.steps.some((step) => step.kind === "unsupported")).toBe(true)
    expect(saved?.incomplete?.reasons.length).toBeGreaterThan(0)
    // The existing engine refuses before it opens any tab.
    const createdBefore = stub.state.created.length
    await expect(MacroReplay.start(saved!.id)).rejects.toThrow("chưa được ghi đủ")
    expect(stub.state.created.length).toBe(createdBefore)
  })

  test("the draft name defaults from the starting page title and can be renamed before Save", async () => {
    await started("https://example.com/very-long-page")
    event(click("#one"), 1, "e1")
    await settle()
    await MacroRecording.stop()
    expect((await draftOf())?.name).not.toBe("")
    await MacroRecording.rename({ name: "Tên riêng tôi đặt" })
    expect((await draftOf())?.name).toBe("Tên riêng tôi đặt")
    await MacroRecording.save({ name: "Tên riêng tôi đặt" })
    expect((await MacroStore.list())[0]?.name).toBe("Tên riêng tôi đặt")
  })
})

describe("direct recording: caps and recovery", () => {
  test("the 500-step cap stops capture keeping the durable prefix, with a sentinel", async () => {
    await started()
    for (let seq = 1; seq <= 500; seq++) {
      event(click(`#step-${seq}`), seq, `e${seq}`)
    }
    await settle()
    expect((await draftOf())?.steps.length).toBe(500)
    // Step 501: the worker refuses and stops the capture instead of growing the draft.
    event(click("#step-501"), 501, "e501")
    await settle()
    const draft = await draftOf()
    expect(draft?.state).toBe("stopped")
    expect(draft?.steps.length).toBe(501) // 500 durable + the cap sentinel
    expect(draft?.incomplete?.reasons).toContain("Đã đạt giới hạn độ dài bản ghi nên phần sau không được ghi")
    expect(MacroActivity.directRecordingTarget()).toBeUndefined()
  })

  test("the 1 MiB serialized draft cap does the same for one huge value", async () => {
    await started()
    const huge = "x".repeat(1_100_000)
    event({ kind: "fill", selectorCandidates: [{ type: "css", value: "#blob" }], value: huge, frame: "main" }, 1, "e1")
    await settle()
    const draft = await draftOf()
    expect(draft?.state).toBe("stopped")
    expect(draft?.incomplete?.reasons).toContain("Đã đạt giới hạn độ dài bản ghi nên phần sau không được ghi")
  })

  test("worker startup is recovery-pending: no direct Start, no replay Start, until hydration finishes", async () => {
    await setup()
    MacroActivity.beginRecovery()
    await expect(MacroRecording.start({})).rejects.toThrow("Đang phục hồi phiên macro trước đó")
    await MacroStore.save({ schemaVersion: macroSchemaVersion, id: "m1", name: "M1", createdAt: 1, startUrl: "https://example.com/", steps: [click("#x")] })
    await expect(MacroReplay.start("m1")).rejects.toThrow("Đang phục hồi phiên macro trước đó")
    MacroActivity.finishRecovery()
    await MacroRecording.start({})
    expect((await MacroRecording.status()).phase).toBe("starting")
    await MacroRecording.discard()
  })

  test("a live-looking draft at worker wake becomes Interrupted with a sentinel, and never re-arms itself", async () => {
    await started()
    event(click("#one"), 1, "e1")
    await settle()
    // The worker dies and wakes: the marker says a session existed, so the capture may have lost events.
    const { markerLive } = await MacroRecording.recover()
    expect(markerLive).toBe(false) // the session marker existed, but the content status handshake was not live in this stub
    const draft = await draftOf()
    expect(draft?.state).toBe("interrupted")
    expect(draft?.steps.some((step) => step.kind === "unsupported")).toBe(true)
    expect(await markerOf()).toBeUndefined()
    // A live worker would have died with the session: the leases it held are gone with it.
    MacroActivity.releaseGlobal("direct-recording")
    // No recording is running anymore, yet the draft must be resolved before another Start.
    await expect(MacroRecording.start({})).rejects.toThrow("Còn bản ghi macro")
    await MacroRecording.discard()
  })

  test("worker recovery verifies armed iframe recorders and Stop still drains every restored frame", async () => {
    const webNavigation = (stub.chrome as unknown as { webNavigation: { getAllFrames: (options: { tabId: number }) => Promise<unknown[]> } }).webNavigation
    const originalFrames = webNavigation.getAllFrames
    webNavigation.getAllFrames = async () => [
      { frameId: 0, url: "https://example.com/form" },
      { frameId: 3, url: "https://embed.example/frame" },
    ]
    try {
      await started()
      frameStatusReplies.set(0, { ok: true, sessionId })
      frameStatusReplies.set(3, { ok: true, sessionId })
      const recovered = await MacroRecording.recover()
      expect(recovered.markerLive).toBe(true)
      const subSender = { ...sender(), frameId: 3 } as chrome.runtime.MessageSender
      event({ kind: "unsupported", reason: "Thao tác bên trong iframe không chạy lại được", frame: "main" }, 1, "iframe-1", sessionId, subSender)
      await settle()
      frameStopReplies.set(0, { flushed: 0, pending: 0 })
      frameStopReplies.set(3, { flushed: 0, pending: 1 })
      await MacroRecording.stop()
      const draft = await draftOf()
      expect(draft?.steps.some((step) => step.kind === "unsupported")).toBe(true)
      expect(draft?.incomplete?.reasons).toContain("Có thao tác chưa được xác nhận khi dừng ghi")
    } finally {
      webNavigation.getAllFrames = originalFrames
    }
  })

  test("a finished draft (stopped) at wake keeps waiting for Save/Discard; its orphan marker is cleaned", async () => {
    await started()
    await MacroRecording.stop()
    await stub.chrome.storage.session.set({ macroRecordingSession: { sessionId: "orphan", tabId: targetTabId, startedAt: 1 } })
    const { markerLive } = await MacroRecording.recover()
    expect(markerLive).toBe(false)
    expect((await draftOf())?.state).toBe("stopped")
    expect(await markerOf()).toBeUndefined()
    await MacroRecording.discard()
  })
})

describe("direct recording: atomicity against replay, lend and agent commands", () => {
  test("simultaneous direct Start and replay Start have one global winner before either awaits tab work", async () => {
    await MacroStore.save({ schemaVersion: macroSchemaVersion, id: "race-run", name: "Race", createdAt: 1, startUrl: "https://example.com/", steps: [click("#x")] })
    await setup()
    const [direct, replay] = await Promise.allSettled([MacroRecording.start({}), MacroReplay.start("race-run")])
    expect(direct.status).toBe("fulfilled")
    expect(replay.status).toBe("rejected")
    expect((replay as PromiseRejectedResult).reason.message).toContain("Đang ghi macro trực tiếp")
    await MacroRecording.discard()
  })

  test("an active replay Start blocks a direct Start, and vice versa — one winner, the other gets the reason", async () => {
    await MacroStore.save({ schemaVersion: macroSchemaVersion, id: "run-me", name: "Run me", createdAt: 1, startUrl: "https://example.com/", steps: [click("#x")] })
    await stub.chrome.windows.create({ url: "https://example.com/" })
    await MacroReplay.start("run-me")
    await setup()
    await expect(MacroRecording.start({})).rejects.toThrow("Đang chạy lại một macro")
    // The replay ends; the direct recording wins. The other direction: a replay start is refused while it is live.
    await MacroReplay.stop()
    await settle()
    await MacroRecording.start({})
    await expect(MacroReplay.start("run-me")).rejects.toThrow("Đang ghi macro trực tiếp")
    await MacroRecording.discard()
  })

  test("a tab owned by the direct recorder rejects agent commands and toolbar lends; other tabs stay open to agents", async () => {
    await started()
    expect(MacroActivity.tabBlockedReason(targetTabId)).toContain("ghi macro trực tiếp")
    expect("reason" in MacroActivity.reserveAgentTab(targetTabId)).toBe(true)
    const other = await stub.chrome.tabs.create({ url: "https://else.example/", windowId: (await lastWindow()).id })
    expect(MacroActivity.tabBlockedReason(other.id!)).toBeUndefined()
    await MacroRecording.stop()
    expect(MacroActivity.tabBlockedReason(targetTabId)).toBeUndefined()
    await MacroRecording.discard()
  })
})
