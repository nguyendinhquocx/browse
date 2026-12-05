export * as MacroRecording from "./recording"
import { isJsonObject, macroStepFromJson, type MacroStep } from "../../agent-relay/protocol"
import { MacroStore } from "./store"
import { MacroActivity } from "./activity"

// [browse-direct-recording] The background half of direct user recording (SPEC-2026-12-04, T1). The Side Panel's
// Ghi button lands here: this module picks the target tab, injects the content recorder (dynamic injection only —
// never a static content_scripts entry), validates and appends every trusted event the recorder reports behind a
// durable draft write in chrome.storage.local (`macroRecordingDraft`), and turns Stop into a draft the user must
// explicitly Save or Discard.
//
// Persistence story: the session marker lives in chrome.storage.session (`macroRecordingSession`) and is written
// BEFORE the initial draft, so recovery can tell a worker restart (marker alive, recording must interrupt — the
// capture may have lost events) from a browser restart (marker gone). Every append is ACKed to the recorder only
// after its durable write, so an un-ACKed event is known-lost and the navigation barrier covers it with an
// unsupported sentinel instead of pretending the macro is complete.

const DRAFT_KEY = "macroRecordingDraft"
const SESSION_KEY = "macroRecordingSession"

/** Draft caps (spec OQ2): capture stops at 500 steps or a 1 MiB serialized draft, keeping the durable prefix. */
export const MAX_STEPS = 500
export const MAX_DRAFT_BYTES = 1_048_576
/** Reserve enough serialized space for the required final unsupported sentinel + incomplete reason at the cap. */
const CAP_SENTINEL_RESERVE_BYTES = 512
/** Bounded waits: the main frame must answer Ready before Đang ghi, and a re-arm after navigation must too. */
const READY_TIMEOUT_MS = 12_000
const RECONNECT_TIMEOUT_MS = 15_000
/** Only a navigation shortly after a durable ACK can be attributed to that action. */
const NAVIGATION_TRIGGER_WINDOW_MS = 5_000

export type RecordingDraftState = "recording" | "stopped" | "interrupted"

/** The unsaved recording. `macroId`/`createdAt` stay stable from Start, so a Save retry after a crash replaces
 * the same macro (idempotent) instead of duplicating it. */
export type RecordingDraft = {
  readonly version: 1
  readonly macroId: string
  readonly createdAt: number
  name: string
  readonly startUrl: string
  state: RecordingDraftState
  readonly tabId?: number
  readonly targetTitle: string
  readonly targetHost: string
  steps: MacroStep[]
  eventIds: string[]
  /** Accepted-event sequence per content document/frame; a new document/frame has its own sequence stream. */
  lastSequences: Record<string, number>
  /** Total durable event count (including ordinary and synthetic steps), useful for status/debugging. */
  seq: number
  incomplete?: { reasons: string[] }
}

type SessionMarker = { sessionId: string; tabId: number; startedAt: number }

/** The in-memory half of a live session: everything the recorder messages are judged against. */
type TriggerKind = "click" | "fill" | "check" | "select"
type PendingNavigationTrigger = { readonly eventId: string; readonly kind: TriggerKind; readonly documentId?: string; readonly at: number }
type LiveSession = {
  id: string
  tabId: number
  revoked: boolean
  /** Document identities armed in this session, keyed by Chrome frame id. */
  frameDocuments: Map<number, string | undefined>
  /** The latest durable action that may explain a near-immediate navigation. */
  pendingTrigger?: PendingNavigationTrigger
  readyTimer?: ReturnType<typeof setTimeout>
  landing: boolean
  landingFromDocumentId?: string
  transitionType?: string
}

/** What the Side Panel renders; `phase` covers the live session, `draft` the saved-but-unsaved recording. */
export type DirectState = {
  phase: "idle" | "starting" | "recording" | "reconnecting"
  stepCount: number
  target?: { tabId: number; title: string; host: string }
  draft?: {
    macroId: string
    name: string
    state: "stopped" | "interrupted"
    stepCount: number
    incomplete?: { reasons: string[] }
    hasRedacted: boolean
    hasPlainValues: boolean
  }
  reason?: string
}

let deps: { isLent: (tabId: number) => boolean; badgesChanged?: () => void } = { isLent: () => false }
export function setDeps(next: Partial<typeof deps>) {
  deps = { ...deps, ...next }
}

/** The REC badge must appear/disappear with the session itself, not on the next unrelated tabs event. */
function noteBadgeChange(): void {
  deps.badgesChanged?.()
}

let session: LiveSession | undefined
let phase: DirectState["phase"] = "idle"

// --- storage helpers ---

async function readDraft(): Promise<RecordingDraft | undefined> {
  const stored = (await chrome.storage.local.get(DRAFT_KEY))[DRAFT_KEY]
  return isDraft(stored) ? stored : undefined
}

function isDraft(value: unknown): value is RecordingDraft {
  if (typeof value !== "object" || value === null) return false
  const draft = value as RecordingDraft
  return draft.version === 1 &&
    typeof draft.macroId === "string" &&
    typeof draft.createdAt === "number" &&
    typeof draft.name === "string" &&
    typeof draft.startUrl === "string" &&
    (draft.state === "recording" || draft.state === "stopped" || draft.state === "interrupted") &&
    Array.isArray(draft.steps) &&
    Array.isArray(draft.eventIds) &&
    typeof draft.lastSequences === "object" && draft.lastSequences !== null && !Array.isArray(draft.lastSequences)
}

async function writeDraft(draft: RecordingDraft): Promise<void> {
  await chrome.storage.local.set({ [DRAFT_KEY]: draft })
}

async function removeDraft(): Promise<void> {
  await chrome.storage.local.remove(DRAFT_KEY)
}

async function writeMarker(marker: SessionMarker): Promise<void> {
  await chrome.storage.session.set({ [SESSION_KEY]: marker })
}

async function readMarker(): Promise<SessionMarker | undefined> {
  const stored = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY]
  if (typeof stored !== "object" || stored === null) return undefined
  const marker = stored as Partial<SessionMarker>
  return typeof marker.sessionId === "string" && typeof marker.tabId === "number" ? (marker as SessionMarker) : undefined
}

async function removeMarker(): Promise<void> {
  await chrome.storage.session.remove(SESSION_KEY)
}

function draftBytes(draft: RecordingDraft): number {
  return new TextEncoder().encode(JSON.stringify(draft)).byteLength
}

// --- one mutation queue for appends and the lifecycle (start/stop/save/discard/rename/recovery interrupts) ---

let mutations: Promise<unknown> = Promise.resolve()
function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const run = mutations.then(work, work)
  mutations = run.catch(() => undefined)
  return run
}

function ensureIncomplete(draft: RecordingDraft, reason: string): void {
  draft.incomplete ??= { reasons: [] }
  if (!draft.incomplete.reasons.includes(reason)) draft.incomplete.reasons.push(reason)
}

/** The boundary sentinel: a known missing action becomes an unsupported step, so replay fails loudly. */
function appendSentinel(draft: RecordingDraft, reason: string): void {
  draft.steps.push({ kind: "unsupported", reason, frame: "main" })
  draft.eventIds.push(`sentinel-${draft.eventIds.length}-${reason.length}`)
  ensureIncomplete(draft, reason)
}

function navigationTriggerFor(session: LiveSession, transitionType: string | undefined, sourceDocumentId?: string): PendingNavigationTrigger | undefined {
  const trigger = session.pendingTrigger
  if (!trigger || !trigger.eventId) return undefined
  const age = Date.now() - trigger.at
  if (age < 0 || age > NAVIGATION_TRIGGER_WINDOW_MS) return undefined
  if (trigger.documentId && sourceDocumentId && trigger.documentId !== sourceDocumentId) return undefined
  const type = transitionType ?? ""
  // Browser chrome/address-bar navigation is never caused by a recorded page action. Form submission requires a
  // trusted click on the submit control; a fill ACK must not hide an unrecorded Enter/shortcut submit.
  if (["typed", "auto_bookmark", "keyword", "keyword_generated"].includes(type)) return undefined
  if (type === "link" || type === "form_submit") return trigger.kind === "click" ? trigger : undefined
  return type === "generated" || type === "client_redirect" ? trigger : undefined
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

// --- status for the Side Panel ---

export async function status(): Promise<DirectState> {
  const draft = await readDraft()
  const state: DirectState = { phase, stepCount: draft?.steps.length ?? 0 }
  if (session && !session.revoked && (phase === "starting" || phase === "recording" || phase === "reconnecting")) {
    const current = await chrome.tabs.get(session.tabId).catch(() => undefined)
    state.target = {
      tabId: session.tabId,
      title: current?.title ?? hostOf(current?.url ?? ""),
      host: hostOf(current?.url ?? ""),
    }
  }
  if (draft && draft.state !== "recording") {
    state.draft = {
      macroId: draft.macroId,
      name: draft.name,
      state: draft.state,
      stepCount: draft.steps.length,
      ...(draft.incomplete ? { incomplete: draft.incomplete } : {}),
      hasRedacted: draft.steps.some((step) => step.kind === "fill" && step.redacted === true),
      hasPlainValues: draft.steps.some((step) => (step.kind === "fill" && step.redacted !== true) || step.kind === "select"),
    }
    state.stepCount = draft.steps.length
    state.target ??= { tabId: draft.tabId ?? -1, title: draft.targetTitle, host: draft.targetHost }
    if (phase === "idle" && draft.state === "interrupted") state.reason = draft.incomplete?.reasons[0]
  }
  return state
}

// --- Start ---

/** The recorder files injected into the target tab; a separate bundle from the replay runner. */
const RECORDER_FILE = "content-recorder.js"

export async function start(input: { windowId?: number }): Promise<DirectState> {
  // Synchronous reservation, before any await: a racing replay start (or another direct start) loses here with
  // a precise reason instead of both racing through storage reads.
  MacroActivity.reserveGlobal("direct-recording")
  try {
    return await enqueue(() => startWithinQueue(input))
  } catch (error) {
    MacroActivity.releaseGlobal("direct-recording")
    throw error
  }
}

/** Start body shared by normal Ghi and zero-step Ghi lại. The caller owns the global reservation and mutation queue.
 * `replaceDraft` is only accepted when it still matches the zero-step draft observed by the same queued operation. */
async function startWithinQueue(input: { windowId?: number }, replaceDraft?: RecordingDraft, keepLeaseOnError = false): Promise<DirectState> {
  const existing = await readDraft()
  if (replaceDraft) {
    if (!existing || existing.macroId !== replaceDraft.macroId || existing.state === "recording" || existing.steps.length !== 0)
      throw new Error("Bản ghi rỗng đã thay đổi; tải lại panel rồi thử lại.")
  } else if (existing) {
    throw new Error(
      existing.state === "recording"
        ? "Đang có phiên ghi trên tab khác. Dừng nó trong Side Panel trước."
        : "Còn bản ghi macro chưa lưu hoặc bỏ. Xử lý bản ghi đang có trước đã.",
    )
  }
  const tab = await activeTab(input.windowId)
  if (!tab?.id) throw new Error("Không tìm thấy tab nào. Hãy mở tab web cần ghi rồi bấm Ghi lại.")
  const url = tab.url ?? ""
  if (!/^https?:/i.test(url)) throw new Error("Trang hiện tại không phải trang web thường. Hãy chọn một tab web (http/https) để ghi.")
  if (deps.isLent(tab.id) || MacroActivity.tabHolderOf(tab.id))
    throw new Error("Tab này đang cho agent dùng. Chờ agent trả tab, hoặc chọn tab khác để ghi.")

  const marker: SessionMarker = { sessionId: newId(), tabId: tab.id, startedAt: Date.now() }
  // Take the per-tab owner lock immediately after the async active-tab lookup, before the first storage/injection
  // await. A racing lend/agent command either already owns the tab (and Start refuses without writing anything)
  // or sees our lock and refuses. The global reservation covers the brief target-lookup interval.
  MacroActivity.reserveTab(tab.id, "direct-recording")
  MacroActivity.setDirectTarget(tab.id, marker.sessionId)
  try {
    // Marker before draft: an orphan marker (worker died before the draft write) is cleaned at recovery.
    await writeMarker(marker)
    const draft: RecordingDraft = {
      version: 1,
      macroId: `direct-${marker.startedAt}-${marker.sessionId.slice(0, 8)}`,
      createdAt: marker.startedAt,
      name: tab.title?.trim() || hostOf(url),
      startUrl: url,
      state: "recording",
      tabId: tab.id,
      targetTitle: tab.title ?? hostOf(url),
      targetHost: hostOf(url),
      steps: [],
      eventIds: [],
      lastSequences: {},
      seq: 0,
    }
    await writeDraft(draft)
    session = { id: marker.sessionId, tabId: tab.id, revoked: false, frameDocuments: new Map([[0, undefined]]), pendingTrigger: undefined, landing: false }
    phase = "starting"
    noteBadgeChange()
    armReadyTimeout(READY_TIMEOUT_MS, "Trang chưa sẵn sàng để ghi (recorder không phản hồi)")
    await injectRecorder(tab.id, marker.sessionId, "main", 0)
    await injectSubFrames(tab.id, marker.sessionId, draft)
    return await status()
  } catch (error) {
    await rollbackStart(marker.sessionId, tab.id, !keepLeaseOnError)
    throw new Error(`Không cài được recorder lên tab này: ${text(error)}`)
  }
}

async function activeTab(windowId?: number): Promise<chrome.tabs.Tab | undefined> {
  if (windowId !== undefined) {
    const tabs = await chrome.tabs.query({ windowId, active: true }).catch(() => [])
    if (tabs[0]) return tabs[0]!
  }
  const focused = await chrome.windows.getLastFocused({}).catch(() => undefined)
  if (focused?.id !== undefined) {
    const tabs = await chrome.tabs.query({ windowId: focused.id, active: true }).catch(() => [])
    if (tabs[0]) return tabs[0]!
  }
  const anywhere = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => [])
  return anywhere[0]
}

/** Storage.local stops answering content scripts once this is set; only extension contexts read the draft.
 * This is a security precondition, not a best-effort preference: never inject the recorder if Chrome cannot enforce it. */
async function restrictStorageToTrustedContexts(): Promise<void> {
  const area = chrome.storage.local as unknown as { setAccessLevel?: (options: { accessLevel: string }) => Promise<void> }
  if (typeof area.setAccessLevel !== "function")
    throw new Error("Trình duyệt không hỗ trợ giới hạn quyền đọc storage cho extension context")
  try {
    await area.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })
  } catch (error) {
    throw new Error(`Không khóa được storage cho extension context: ${text(error)}`)
  }
}

async function injectRecorder(tabId: number, sessionId: string, mode: "main" | "sub", frameId: number): Promise<void> {
  await restrictStorageToTrustedContexts()
  const frame = (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => []))?.find((entry) => entry.frameId === frameId)
  const documentId = typeof frame?.documentId === "string" ? frame.documentId : undefined
  const draft = await readDraft()
  const streamId = documentId ? `document:${documentId}` : `frame:${frameId}`
  const sequenceBase = draft?.lastSequences[streamId] ?? 0
  await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: [RECORDER_FILE], injectImmediately: true })
  const answer: unknown = await chrome.tabs.sendMessage(tabId, { action: "macro.record.init", sessionId, mode, documentId, sequenceBase }, { frameId })
  if (session?.id === sessionId) session.frameDocuments.set(frameId, documentId)
  if (!answer || typeof answer !== "object" || (answer as { ok?: unknown }).ok !== true)
    throw new Error(text((answer as { error?: unknown } | undefined)?.error ?? "recorder không xác nhận"))
}

/** Frame con inject lần lượt sau main; một khung không inject được (bị chặn, trang nội bộ) là coverage incomplete. */
async function injectSubFrames(tabId: number, sessionId: string, draft: RecordingDraft): Promise<void> {
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => [])
  for (const frame of frames ?? []) {
    if (frame.frameId === 0) continue
    if (!/^https?:/i.test(frame.url ?? "")) {
      await appendGeneratedStep(
        draft,
        { kind: "unsupported", reason: "Một khung phụ của trang không ghi được", frame: "main" },
        `frame-unavailable-${frame.frameId}-${draft.eventIds.length}`,
      )
      continue
    }
    try {
      await injectRecorder(tabId, sessionId, "sub", frame.frameId)
    } catch {
      await appendGeneratedStep(
        draft,
        { kind: "unsupported", reason: "Một khung phụ của trang không ghi được", frame: "main" },
        `frame-unavailable-${frame.frameId}-${draft.eventIds.length}`,
      )
    }
  }
}

async function rollbackStart(sessionId: string, tabId?: number, releaseGlobal = true): Promise<void> {
  if (session?.id === sessionId) {
    const failedSession = session
    clearTimeout(failedSession.readyTimer)
    failedSession.revoked = true
    await stopContentFrames(failedSession)
    MacroActivity.releaseTab(failedSession.tabId, "direct-recording")
    session = undefined
  } else if (tabId !== undefined) {
    MacroActivity.releaseTab(tabId, "direct-recording")
  }
  phase = "idle"
  MacroActivity.clearDirectTarget(sessionId)
  if (releaseGlobal) MacroActivity.releaseGlobal("direct-recording")
  noteBadgeChange()
  await removeMarker().catch(() => undefined)
  await removeDraft().catch(() => undefined)
}

function armReadyTimeout(timeoutMs: number, reason: string): void {
  if (!session || session.revoked) return
  clearTimeout(session.readyTimer)
  session.readyTimer = setTimeout(() => {
    void enqueue(async () => {
      if (!session || session.revoked) return
      await interrupt(`Ghi bị gián đoạn: ${reason}`)
    })
  }, timeoutMs)
}

// --- recorder messages ---

/**
 * Content-recorder messages. Returns true when the message was a recorder message (handled, answered or
 * deliberately dropped), so the caller knows not to route it anywhere else. Every envelope field is validated:
 * the extension sender, the session's tab, the frame, the session id, and the step shape itself.
 */
export function onRecorderMessage(message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (response: unknown) => void): boolean {
  if (!isJsonObject(message) || message.action !== "macro.record") return false
  const senderTabId = sender.tab?.id
  if (sender.id !== chrome.runtime.id || senderTabId === undefined) {
    sendResponse({ ok: false, error: "Nguồn tin nhắn không hợp lệ" })
    return true
  }
  const type = message.type
  const frameId = typeof sender.frameId === "number" ? sender.frameId : -1
  if (type === "ready") {
    void enqueue(async () => {
      if (!session || session.revoked || session.id !== message.sessionId || senderTabId !== session.tabId || frameId !== 0)
        throw new Error("Ready từ phiên/tab/frame không khớp")
      const expectedDocumentId = session.frameDocuments.get(0)
      if (expectedDocumentId && (sender.documentId !== expectedDocumentId || message.documentId !== expectedDocumentId))
        throw new Error("Ready từ document cũ")
      const href = typeof message.href === "string" ? message.href : ""
      clearTimeout(session.readyTimer)
      if (!/^https?:/i.test(href)) {
        await interrupt(`Ghi bị gián đoạn: trang đích không phải trang web thường (${href.split(":")[0]}://)`)
        throw new Error("Trang đích không phải http/https")
      }
      if (session.landing) {
        const draft = await readDraft()
        if (draft && draft.state === "recording") {
          const trigger = navigationTriggerFor(session, session.transitionType, session.landingFromDocumentId)
          const navigationStep: MacroStep = trigger
            ? { kind: "navigation", mode: "assert", url: href, frame: "main" }
            : { kind: "unsupported", reason: "Một thao tác gây điều hướng bị mất khi ghi", frame: "main" }
          const appended = await appendGeneratedStep(draft, navigationStep, trigger ? `nav-${trigger.eventId}` : `nav-unmatched-${draft.eventIds.length}`)
          if (!appended) return // cap handling interrupted and revoked this session
          session.pendingTrigger = undefined
          session.landing = false
          session.landingFromDocumentId = undefined
          session.transitionType = undefined
        }
      }
      phase = "recording"
    }).then(
      () => sendResponse({ ok: true }),
      (error: unknown) => sendResponse({ ok: false, error: text(error) }),
    )
    return true
  }
  if (type !== "event") {
    sendResponse({ ok: false, error: "Loại tin nhắn ghi không rõ" })
    return true
  }
  const sessionId = message.sessionId
  const eventId = message.eventId
  const seq = message.seq
  if (typeof sessionId !== "string" || typeof eventId !== "string" || eventId.length > 128 ||
    typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
    sendResponse({ ok: false, error: "Thiếu hoặc sai định danh sự kiện" })
    return true
  }
  void enqueue(async () => {
    // Revocation happens before every drain; stale events after Stop are dropped, not appended.
    if (!session || session.revoked || session.id !== sessionId) return sendResponse({ ok: false, error: "Phiên ghi đã kết thúc" })
    if (senderTabId !== session.tabId) return sendResponse({ ok: false, error: "Sự kiện từ tab khác" })
    if (!session.frameDocuments.has(frameId)) return sendResponse({ ok: false, error: "Sự kiện từ frame chưa được recorder arm" })
    const expectedDocumentId = session.frameDocuments.get(frameId)
    if (expectedDocumentId && (sender.documentId !== expectedDocumentId || message.documentId !== expectedDocumentId))
      return sendResponse({ ok: false, error: "Sự kiện từ document cũ" })
    let draft = await readDraft()
    if (!draft || draft.state !== "recording") return sendResponse({ ok: false, error: "Không có phiên ghi đang chạy" })
    if (draft.eventIds.includes(eventId)) return sendResponse({ ok: true }) // outbox retry: already durable
    const streamId = typeof message.documentId === "string" ? `document:${message.documentId}` : `frame:${frameId}`
    const lastSequence = draft.lastSequences[streamId] ?? 0
    if (seq <= lastSequence) return sendResponse({ ok: false, error: "Sự kiện trễ" })
    // Sequences are scoped to the content document/frame. A gap means this stream lost events before the worker
    // received them; the boundary becomes a sentinel rather than a silent hole.
    let addedLossSentinel = false
    if (seq > lastSequence + 1) {
      appendSentinel(draft, "Một thao tác bị mất khi gửi tới nền")
      addedLossSentinel = true
    }
    let step: MacroStep
    try {
      step = macroStepFromJson(message.step)
    } catch (error) {
      ensureIncomplete(draft, "Một thao tác không hợp chuẩn nên không được ghi")
      if (addedLossSentinel) await writeDraft(draft)
      return sendResponse({ ok: false, error: text(error) })
    }
    const projected: RecordingDraft = {
      ...draft,
      steps: [...draft.steps, step],
      eventIds: [...draft.eventIds, eventId],
      lastSequences: { ...draft.lastSequences, [streamId]: seq },
      seq: draft.seq + 1,
    }
    if (projected.steps.length > MAX_STEPS || draftBytes(projected) + CAP_SENTINEL_RESERVE_BYTES > MAX_DRAFT_BYTES) {
      // Cap reached: stop capture keeping the durable prefix, with reserved bytes for the required loss sentinel.
      await stopInternal(draft, "Đã đạt giới hạn độ dài bản ghi nên phần sau không được ghi")
      return sendResponse({ ok: false, error: "Bản ghi đã đạt giới hạn" })
    }
    appendStep(draft, step, eventId)
    draft.lastSequences[streamId] = seq
    // An unsupported step the recorder itself reported is an incomplete boundary by definition.
    if (step.kind === "unsupported") ensureIncomplete(draft, step.reason)
    await writeDraft(draft)
    // Durable ACK: only now may the recorder drop the event from its outbox. Keep exactly the latest action
    // provenance; an unsupported boundary or non-action supersedes any older trigger rather than leaving a stale
    // click available to explain a later unrelated navigation.
    if (step.kind === "click" || step.kind === "fill" || step.kind === "check" || step.kind === "select")
      session.pendingTrigger = { eventId, kind: step.kind, documentId: typeof message.documentId === "string" ? message.documentId : undefined, at: Date.now() }
    else session.pendingTrigger = undefined
    return sendResponse({ ok: true })
  }).catch(() => sendResponse({ ok: false, error: "Nền chưa xử lý được sự kiện" }))
  return true
}

function appendStep(draft: RecordingDraft, step: MacroStep, eventId: string): void {
  draft.steps.push(step)
  draft.eventIds.push(eventId)
  draft.seq += 1
}

/** Appends a worker-generated navigation/unsupported step through the same step/byte caps as content events. */
async function appendGeneratedStep(draft: RecordingDraft, step: MacroStep, eventId: string): Promise<boolean> {
  const projected: RecordingDraft = {
    ...draft,
    steps: [...draft.steps, step],
    eventIds: [...draft.eventIds, eventId],
    seq: draft.seq + 1,
  }
  if (projected.steps.length > MAX_STEPS || draftBytes(projected) + CAP_SENTINEL_RESERVE_BYTES > MAX_DRAFT_BYTES) {
    await stopInternal(draft, "Đã đạt giới hạn độ dài bản ghi nên phần sau không được ghi")
    return false
  }
  appendStep(draft, step, eventId)
  if (step.kind === "unsupported") ensureIncomplete(draft, step.reason)
  await writeDraft(draft)
  return true
}

// --- navigation / new-tab boundaries ---

export function watchTargets(): void {
  // webNavigation is the ordering barrier: a main-frame commit is a new document, so the previous one's pending
  // events are whatever made it through; the next Ready settles whether the landing was ACKed or lost.
  chrome.webNavigation.onCommitted.addListener((details) => {
    if (!session || session.revoked || details.tabId !== session.tabId) return
    if (details.frameId !== 0) {
      // A new frame inside the session: arm observe-only capture; a failure is coverage incomplete.
      if (typeof details.documentId === "string") session.frameDocuments.set(details.frameId, details.documentId)
      void enqueue(async () => {
        if (!session || session.revoked || details.tabId !== session.tabId) return
        const current = await readDraft()
        if (!current || current.state !== "recording") return
        if (!/^https?:/i.test(details.url ?? "")) {
          await appendGeneratedStep(
            current,
            { kind: "unsupported", reason: "Một khung phụ của trang không ghi được", frame: "main" },
            `frame-unavailable-${details.frameId}-${current.eventIds.length}`,
          )
          return
        }
        try {
          await injectRecorder(details.tabId, session.id, "sub", details.frameId)
        } catch {
          await appendGeneratedStep(
            current,
            { kind: "unsupported", reason: "Một khung phụ của trang không ghi được", frame: "main" },
            `frame-unavailable-${details.frameId}-${current.eventIds.length}`,
          )
        }
      }).catch(() => undefined)
      return
    }
    void enqueue(async () => {
      if (!session || session.revoked || details.tabId !== session.tabId) return
      session.landing = true
      session.transitionType = details.transitionType
      session.landingFromDocumentId = session.frameDocuments.get(0)
      if (typeof details.documentId === "string") session.frameDocuments.set(0, details.documentId)
      phase = "reconnecting"
      armReadyTimeout(RECONNECT_TIMEOUT_MS, "Trang không tải lại được recorder sau điều hướng")
      // Re-arm the new main document right away (the old recorder died with its document).
      if (/^https?:/i.test(details.url ?? "")) {
        const current = await readDraft()
        if (current && current.state === "recording") {
          try {
            await injectRecorder(details.tabId, session.id, "main", 0)
          } catch {
            // The Ready timeout turns this into an Interrupted partial if the document never arms.
          }
        }
      }
    }).catch(() => undefined)
  })
  // SPA router transitions and hash navigations stay in the same document. They are still top-level URL
  // boundaries, but don't need a recorder re-injection/reconnect.
  const noteSameDocumentNavigation = (details: { tabId: number; frameId: number; url: string; transitionType?: string; documentId?: string }) => {
    if (!session || session.revoked || details.tabId !== session.tabId || details.frameId !== 0) return
    void enqueue(async () => {
      if (!session || session.revoked || details.tabId !== session.tabId) return
      const draft = await readDraft()
      if (!draft || draft.state !== "recording") return
      const trigger = navigationTriggerFor(session, details.transitionType, details.documentId)
      const navigationStep: MacroStep = trigger
        ? { kind: "navigation", mode: "assert", url: details.url, frame: "main" }
        : { kind: "unsupported", reason: "Một thao tác gây điều hướng bị mất khi ghi", frame: "main" }
      if (!await appendGeneratedStep(draft, navigationStep, trigger ? `nav-${trigger.eventId}` : `nav-unmatched-${draft.eventIds.length}`)) return
      session.pendingTrigger = undefined
    }).catch(() => undefined)
  }
  chrome.webNavigation.onHistoryStateUpdated.addListener(noteSameDocumentNavigation)
  chrome.webNavigation.onReferenceFragmentUpdated.addListener(noteSameDocumentNavigation)
  // A click that opened a new tab cannot be replayed inside this macro: sentinel at the boundary, capture keeps
  // running on the original target.
  chrome.tabs.onCreated.addListener((tab) => {
    if (!session || session.revoked || tab.openerTabId !== session.tabId) return
    void enqueue(async () => {
      if (!session || session.revoked) return
      const draft = await readDraft()
      if (!draft || draft.state !== "recording") return
      await appendGeneratedStep(
        draft,
        { kind: "unsupported", reason: "Thao tác mở tab/cửa sổ mới không chạy lại được", frame: "main" },
        `new-tab-${draft.eventIds.length}`,
      )
    }).catch(() => undefined)
  })
  // Target closed mid-recording: Interrupted with the durable partial, never a retarget.
  chrome.tabs.onRemoved.addListener((tabId) => {
    if (!session || session.revoked || tabId !== session.tabId) return
    void enqueue(async () => {
      if (!session || session.revoked || tabId !== session.tabId) return
      await interrupt("Ghi bị gián đoạn: tab bị đóng trong lúc ghi")
    }).catch(() => undefined)
  })
}

// --- Stop / Discard / Save / Rename ---

/** Stop: revoke the session first (stale events are dropped), drain what is in flight bounded, mark the draft. */
export async function stop(): Promise<DirectState> {
  return await enqueue(async () => {
    if (!session || session.revoked) throw new Error("Không có phiên ghi nào đang chạy")
    const draft = await readDraft()
    if (!draft || draft.state !== "recording") throw new Error("Không có phiên ghi nào đang chạy")
    return await stopInternal(draft, undefined)
  })
}

/** Stop every armed frame in parallel and aggregate drain results; tabs.sendMessage without frameId returns only
 * one frame's response, which can otherwise hide a different frame's unacknowledged event. Every response is bounded. */
async function stopContentFrames(live: LiveSession): Promise<{ flushed: number; pending: number } | undefined> {
  const frames = [...live.frameDocuments.keys()]
  if (!frames.length) return undefined
  const results = await Promise.all(frames.map(async (frameId) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), 2_500)
    })
    const response = await Promise.race([
      chrome.tabs
        .sendMessage(live.tabId, { action: "macro.record.stop", sessionId: live.id }, { frameId })
        .catch(() => undefined),
      timeout,
    ])
    if (timer) clearTimeout(timer)
    return response
  }))
  let flushed = 0
  let pending = 0
  for (const response of results) {
    if (!isJsonObject(response) || typeof response.pending !== "number" || !Number.isFinite(response.pending)) {
      pending += 1 // a frame didn't confirm: we cannot claim the recording complete
      continue
    }
    flushed += typeof response.flushed === "number" && Number.isFinite(response.flushed) ? response.flushed : 0
    pending += Math.max(0, response.pending)
  }
  return { flushed, pending }
}

async function stopInternal(draft: RecordingDraft, lossReason: string | undefined): Promise<DirectState> {
  const live = session
  // Revoke BEFORE the drain: anything that arrives from here on is stale and must not append.
  if (live) {
    live.revoked = true
    clearTimeout(live.readyTimer)
  }
  const drained = live ? await stopContentFrames(live) : undefined
  const kept: RecordingDraft = { ...draft, state: "stopped", steps: [...draft.steps], eventIds: [...draft.eventIds] }
  const lost = lossReason ?? (drained && drained.pending > 0 ? "Có thao tác chưa được xác nhận khi dừng ghi" : undefined)
  if (lost) appendSentinel(kept, lost)
  if (!drained) appendSentinel(kept, "Không xác nhận được trạng thái ghi cuối")
  await writeDraft(kept)
  await removeMarker().catch(() => undefined)
  session = undefined
  phase = "idle"
  MacroActivity.clearDirectTarget(live?.id ?? "")
  if (draft.tabId !== undefined) MacroActivity.releaseTab(draft.tabId, "direct-recording")
  MacroActivity.releaseGlobal("direct-recording")
  noteBadgeChange()
  return await status()
}

/** Interrupted: target closed / navigation never re-armed / worker recovered a live-looking draft. */
async function interrupt(reason: string): Promise<DirectState> {
  const draft = await readDraft()
  if (!draft || draft.state !== "recording") {
    // Nothing durable to keep: clear the session cleanly (no draft ever means no partial).
    const stray = session
    if (stray) {
      stray.revoked = true
      clearTimeout(stray.readyTimer)
      MacroActivity.releaseTab(stray.tabId, "direct-recording")
      MacroActivity.clearDirectTarget(stray.id)
    }
    session = undefined
    phase = "idle"
    MacroActivity.releaseGlobal("direct-recording")
    return await status()
  }
  const live = session
  if (live) {
    live.revoked = true
    clearTimeout(live.readyTimer)
    await stopContentFrames(live)
  }
  const kept: RecordingDraft = { ...draft, state: "interrupted", steps: [...draft.steps], eventIds: [...draft.eventIds] }
  appendSentinel(kept, reason)
  await writeDraft(kept)
  await removeMarker().catch(() => undefined)
  session = undefined
  phase = "idle"
  MacroActivity.clearDirectTarget(live?.id ?? "")
  if (draft.tabId !== undefined) MacroActivity.releaseTab(draft.tabId, "direct-recording")
  MacroActivity.releaseGlobal("direct-recording")
  noteBadgeChange()
  return await status()
}

export async function discard(): Promise<DirectState> {
  return await enqueue(async () => {
    const draft = await readDraft()
    if (!draft) throw new Error("Không có bản ghi nào để bỏ")
    const live = session
    if (live && !live.revoked && draft.state === "recording") {
      // Revoke before cleanup; the page's listeners go with the teardown message (best effort).
      live.revoked = true
      clearTimeout(live.readyTimer)
      await stopContentFrames(live)
    }
    session = undefined
    phase = "idle"
    MacroActivity.clearDirectTarget(live?.id ?? "")
    if (draft.tabId !== undefined) MacroActivity.releaseTab(draft.tabId, "direct-recording")
    MacroActivity.releaseGlobal("direct-recording")
    noteBadgeChange()
    await removeMarker().catch(() => undefined)
    await removeDraft()
    return await status()
  })
}

/** Saves the draft as a MacroRecord in the shared store. Stable id/createdAt make a retry idempotent; a failed
 * save (cap, quota) keeps the draft so the user can retry or discard. */
export async function save(input: { name?: string }): Promise<{ macro: unknown; state: DirectState }> {
  return await enqueue(async () => {
    const draft = await readDraft()
    if (!draft || draft.state === "recording") throw new Error("Chưa có bản ghi nào có thể lưu. Bấm Dừng trước đã.")
    const name = (input.name ?? draft.name).trim()
    if (!name) throw new Error("Đặt tên cho macro trước khi lưu.")
    if (draft.steps.length === 0) throw new Error("Chưa ghi được bước nào nên không thể lưu.")
    const partial = draft.state === "interrupted" || (draft.incomplete?.reasons.length ?? 0) > 0
    const steps = [...draft.steps]
    if (partial && !steps.some((step) => step.kind === "unsupported")) {
      // Invariant: every direct partial carries an unsupported sentinel at the boundary, so replay refuses loudly.
      steps.push({ kind: "unsupported", reason: "Bản ghi bị gián đoạn nên còn thiếu bước", frame: "main" })
    }
    const hasSentinel = steps.some((step) => step.kind === "unsupported")
    const reasons = draft.incomplete?.reasons.length ? draft.incomplete.reasons : ["Bản ghi bị gián đoạn nên còn thiếu bước"]
    const macro = await MacroStore.save({
      schemaVersion: 1,
      id: draft.macroId,
      name,
      createdAt: draft.createdAt,
      startUrl: draft.startUrl,
      steps,
      ...(hasSentinel || partial ? { incomplete: { reasons } } : {}),
    })
    await removeDraft()
    return { macro, state: await status() }
  })
}

/** Persists the edited draft name (the default comes from the starting page's title). */
export async function rename(input: { name: string }): Promise<DirectState> {
  return await enqueue(async () => {
    const draft = await readDraft()
    if (!draft) throw new Error("Không có bản ghi nào đang mở")
    const name = input.name.trim()
    if (!name) throw new Error("Tên macro không được để trống.")
    await writeDraft({ ...draft, name })
    return await status()
  })
}

/** Atomically replaces a zero-step draft. The global lease and one mutation-queue slot cover validation,
 * replacement, dynamic injection and rollback, so a concurrent Start cannot win between discard and new Start. */
export async function restart(input: { windowId?: number }): Promise<DirectState> {
  MacroActivity.reserveGlobal("direct-recording")
  try {
    return await enqueue(async () => {
      const draft = await readDraft()
      if (!draft || draft.steps.length !== 0 || draft.state === "recording")
        throw new Error("Chỉ bản ghi chưa có bước nào mới ghi lại được từ đầu.")
      const backup: RecordingDraft = { ...draft, steps: [...draft.steps], eventIds: [...draft.eventIds], lastSequences: { ...draft.lastSequences } }
      try {
        return await startWithinQueue(input, backup, true)
      } catch (error) {
        // The queue + global lease are still ours here. After rollback there is no live direct target, so an
        // absent/new residual draft is ours to replace; never restore over a session that still owns a target.
        if (MacroActivity.globalHolderOf() === "direct-recording" && !MacroActivity.directRecordingTarget())
          await writeDraft(backup)
        throw new Error(`Chưa ghi lại được: ${text(error)} Bản ghi cũ vẫn còn, bạn có thể Bỏ bản ghi.`)
      }
    })
  } catch (error) {
    MacroActivity.releaseGlobal("direct-recording")
    throw error
  }
}

// --- recovery (worker startup) ---

/**
 * Runs once when the worker loads: hydrate the draft/session marker and relay ownership before opening the
 * recovery gate. A worker restart keeps chrome.storage.session and the content document alive, so a matching marker
 * plus a live content-recorder status handshake restores the session (no second injection, no duplicate capture).
 * A lost/mismatched marker — browser/extension restart — or a missing content listener becomes Interrupted; it is
 * never silently re-armed. Finished drafts just wait for Save/Discard.
 */
export async function recover(): Promise<{ markerLive: boolean }> {
  const [marker, draft] = await Promise.all([readMarker(), readDraft()])
  if (marker && (!draft || draft.state !== "recording")) await removeMarker().catch(() => undefined)
  if (!draft || draft.state !== "recording") return { markerLive: false }

  const markerMatchesDraft = marker && marker.tabId === draft.tabId && marker.startedAt === draft.createdAt
  if (markerMatchesDraft && MacroActivity.globalHolderOf() === "macro-replay") {
    // Conflicting durable markers: replay recovered first and owns the global automation lease. Revoke this direct
    // recorder (all frames) and preserve it as an Interrupted partial rather than racing two automations.
    const frames = await chrome.webNavigation.getAllFrames({ tabId: marker.tabId }).catch(() => [])
    await Promise.all((frames?.length ? frames : [{ frameId: 0 }]).map((frame) =>
      chrome.tabs.sendMessage(marker.tabId, { action: "macro.record.stop", sessionId: marker.sessionId }, { frameId: frame.frameId }).catch(() => undefined),
    ))
    const kept: RecordingDraft = { ...draft, state: "interrupted", steps: [...draft.steps], eventIds: [...draft.eventIds] }
    appendSentinel(kept, "Ghi bị gián đoạn vì đang phục hồi một macro replay khác")
    await writeDraft(kept)
    await removeMarker().catch(() => undefined)
    return { markerLive: true }
  }

  if (markerMatchesDraft) {
    // Restore the target/global locks immediately after draft+marker hydration, before the first browser API await.
    // Probe EVERY live HTTP frame; one missing recorder interrupts the draft and Stop is sent to every frame found.
    if (session?.id !== marker.sessionId) {
      MacroActivity.reserveGlobal("direct-recording", { duringRecovery: true })
      MacroActivity.reserveTab(marker.tabId, "direct-recording")
      MacroActivity.setDirectTarget(marker.tabId, marker.sessionId)
      session = {
        id: marker.sessionId,
        tabId: marker.tabId,
        revoked: false,
        frameDocuments: new Map([[0, undefined]]),
        pendingTrigger: undefined,
        landing: false,
      }
    }
    const live = session!
    phase = "starting"
    noteBadgeChange()
    const tab = await chrome.tabs.get(marker.tabId).catch(() => undefined)
    if (!tab?.id || !/^https?:/i.test(tab.url ?? "")) {
      await interrupt("Ghi bị gián đoạn khi nền khởi động lại; tab đích không còn khả dụng")
      return { markerLive: false }
    }
    const frames = await chrome.webNavigation.getAllFrames({ tabId: marker.tabId }).catch(() => undefined)
    if (!frames) {
      await interrupt("Ghi bị gián đoạn khi nền khởi động lại; không thể xác minh các frame đang ghi")
      return { markerLive: false }
    }
    if (!frames.some((frame) => frame.frameId === 0)) {
      live.frameDocuments = new Map([[0, undefined]])
      await interrupt("Ghi bị gián đoạn khi nền khởi động lại; không thể liệt kê frame chính")
      return { markerLive: false }
    }
    const liveFrames = frames.filter((frame) => frame.frameId === 0 || /^https?:/i.test(frame.url ?? ""))
    live.frameDocuments = new Map(liveFrames.map((frame) => [frame.frameId, typeof frame.documentId === "string" ? frame.documentId : undefined]))

    for (const frame of frames) {
      if (frame.frameId === 0 || /^https?:/i.test(frame.url ?? "")) continue
      await appendGeneratedStep(
        (await readDraft()) ?? draft,
        { kind: "unsupported", reason: "Một khung phụ của trang không ghi được", frame: "main" },
        `recovery-frame-${frame.frameId}-${draft.eventIds.length}`,
      )
    }
    if (session !== live || live.revoked) return { markerLive: false }

    const probes = await Promise.all(liveFrames.map(async (frame) => {
      const answer: unknown = await chrome.tabs
        .sendMessage(marker.tabId, { action: "macro.record.status", sessionId: marker.sessionId }, { frameId: frame.frameId })
        .catch(() => undefined)
      const expectedDocumentId = typeof frame.documentId === "string" ? frame.documentId : undefined
      return isJsonObject(answer) && answer.ok === true && answer.sessionId === marker.sessionId &&
        (!expectedDocumentId || answer.documentId === expectedDocumentId)
    }))
    if (probes.some((ok) => !ok)) {
      await interrupt("Ghi bị gián đoạn khi nền khởi động lại; ít nhất một frame recorder không còn phản hồi")
      return { markerLive: false }
    }
    phase = "recording"
    return { markerLive: true }
  }

  // A marker that disappeared, mismatched the draft, lost its content listener, or no longer names a web tab is
  // an uncertain capture. Preserve the durable prefix and add a sentinel before opening Start again.
  const kept: RecordingDraft = { ...draft, state: "interrupted", steps: [...draft.steps], eventIds: [...draft.eventIds] }
  appendSentinel(kept, "Ghi bị gián đoạn khi nền khởi động lại; phần sau đó có thể bị mất")
  await writeDraft(kept)
  await removeMarker().catch(() => undefined)
  return { markerLive: !!marker }
}

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`
}

function text(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
