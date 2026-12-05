import { expect, test } from "bun:test"
import { installChrome, settle } from "../chrome-stub"

// Model an actual MV3 worker restart: the new module instance has no in-memory LiveSession; only local draft +
// session marker and the two still-armed document contexts survive. Recovery must rediscover and verify every frame.
const stub = installChrome()

const win = await stub.chrome.windows.create({ url: "https://example.com/form" })
const target = [...stub.state.tabs.values()].at(-1)!
const tabId = target.id
const sessionId = "record-session-restart"
const startedAt = 1_700_000_000_000
const stopFrames: number[] = []

const webNavigation = (stub.chrome as unknown as {
  webNavigation: { getAllFrames: (options: { tabId: number }) => Promise<unknown[]> }
}).webNavigation
webNavigation.getAllFrames = async () => [
  { frameId: 0, url: "https://example.com/form", documentId: "main-doc" },
  { frameId: 3, url: "https://embed.example/widget", documentId: "frame-doc" },
]

const tabs = stub.chrome.tabs as unknown as {
  sendMessage: (tabId: number, message: unknown, options?: { frameId?: number }) => Promise<unknown>
}
tabs.sendMessage = async (_tabId, message, options) => {
  const action = (message as { action?: string }).action
  const frameId = options?.frameId ?? 0
  if (action === "macro.record.status")
    return { ok: true, sessionId, documentId: frameId === 3 ? "frame-doc" : "main-doc" }
  if (action === "macro.record.stop") {
    stopFrames.push(frameId)
    return { flushed: 0, pending: frameId === 3 ? 1 : 0 }
  }
  return undefined
}

await stub.chrome.storage.local.set({
  macroRecordingDraft: {
    version: 1,
    macroId: "direct-recovered",
    createdAt: startedAt,
    name: "Form",
    startUrl: "https://example.com/form",
    state: "recording",
    tabId,
    targetTitle: "Form",
    targetHost: "example.com",
    steps: [],
    eventIds: [],
    lastSequences: {},
    seq: 0,
  },
})
await stub.chrome.storage.session.set({ macroRecordingSession: { sessionId, tabId, startedAt } })

const { MacroActivity } = await import("../../src/background/macro/activity")
const { MacroRecording } = await import("../../src/background/macro/recording")
MacroActivity.beginRecovery()
MacroRecording.setDeps({ isLent: () => false })

const recovered = await MacroRecording.recover()
expect(recovered.markerLive).toBe(true)
expect((await MacroRecording.status()).phase).toBe("recording")
expect(MacroActivity.tabHolderOf(tabId)).toBe("direct-recording")
MacroActivity.finishRecovery()

const answer = await new Promise<unknown>((resolve) => {
  const sender = { id: (stub.chrome.runtime as unknown as { id: string }).id, tab: { id: tabId }, frameId: 3, documentId: "frame-doc" } as chrome.runtime.MessageSender
  const handled = MacroRecording.onRecorderMessage({
    action: "macro.record",
    type: "event",
    sessionId,
    eventId: "iframe-after-restart",
    documentId: "frame-doc",
    seq: 1,
    step: { kind: "unsupported", reason: "Thao tác iframe không chạy lại được", frame: "main" },
  }, sender, resolve)
  expect(handled).toBe(true)
})
expect(answer).toMatchObject({ ok: true })
await settle()

await MacroRecording.stop()
expect([...new Set(stopFrames)].sort()).toEqual([0, 3])
const draft = ((await stub.chrome.storage.local.get("macroRecordingDraft")) as Record<string, any>).macroRecordingDraft
expect(draft.state).toBe("stopped")
expect(draft.incomplete.reasons).toContain("Có thao tác chưa được xác nhận khi dừng ghi")
expect(draft.steps.some((step: { kind: string }) => step.kind === "unsupported")).toBe(true)
expect(MacroActivity.globalHolderOf()).toBeUndefined()
void win
