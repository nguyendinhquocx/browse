export * as MacroRecording from "./macro-recording"
import { isJsonObject, macroStepFromJson, type MacroStep } from "../agent-relay/protocol"
import { MacroStore } from "./macro-store"
import { MacroActivity } from "./macro-activity"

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
/** Bounded waits: the main frame must answer Ready before Đang ghi, and a re-arm after navigation must too. */
const READY_TIMEOUT_MS = 12_000
const RECONNECT_TIMEOUT_MS = 15_000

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
  seq: number
  incomplete?: { reasons: string[] }
}

type SessionMarker = { sessionId: string; tabId: number; startedAt: number }

/** The in-memory half of a live session: everything the recorder messages are judged against. */
type LiveSession = {
  id: string
  tabId: number
  revoked: boolean
  /** Set when a recorded side-effect step was durably ACKed and may be the cause of the next navigation. */
  pendingTrigger: boolean
  readyTimer?: ReturnType<typeof setTimeout>
  landing: boolean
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
    Array.isArray(draft.eventIds)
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
  // Synchronous reservation, before any await: a racing replay start (or a second direct start) loses here with
  // a precise reason instead of both racing through storage reads.
  MacroActivity.reserveGlobal("direct-recording")
  try {
    return await enqueue(async () => {
      const existing = await readDraft()
      if (existing)
        throw new Error(
          existing.state === "recording"
            ? "Đang có phiên ghi trên tab khác. Dừng nó trong Side Panel trước."
            : "Còn bản ghi macro chưa lưu hoặc bỏ. Xử lý bản ghi đang có trước đã.",
        )
      const tab = await activeTab(input.windowId)
      if (!tab?.id) throw new Error("Không tìm thấy tab nào. Hãy mở tab web cần ghi rồi bấm Ghi lại.")
      const url = tab.url ?? ""
      if (!/^https?:/i.test(url)) throw new Error("Trang hiện tại không phải trang web thường. Hãy chọn một tab web (http/https) để ghi.")
      if (deps.isLent(tab.id) || MacroActivity.tabHolderOf(tab.id))
        throw new Error("Tab này đang cho agent dùng. Chờ agent trả tab, hoặc chọn tab khác để ghi.")

      const marker: SessionMarker = { sessionId: newId(), tabId: tab.id, startedAt: Date.now() }
      // Marker before draft: an orphan marker (worker died before the draft write) is cleaned at recovery, while
      // a draft without a marker is a finished recording that only awaits Save/Discard.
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
        seq: 0,
      }
      await writeDraft(draft)
      MacroActivity.reserveTab(tab.id, "direct-recording")
      MacroActivity.setDirectTarget(tab.id, marker.sessionId)
      session = { id: marker.sessionId, tabId: tab.id, revoked: false, pendingTrigger: false, landing: false }
      phase = "starting"
      noteBadgeChange()
      armReadyTimeout(READY_TIMEOUT_MS, "Trang chưa sẵn sàng để ghi (recorder không phản hồi)")

      try {
        await injectRecorder(tab.id, marker.sessionId, "main", 0)
        await injectSubFrames(tab.id, marker.sessionId, draft)
      } catch (error) {
        await rollbackStart(marker.sessionId)
        throw new Error(`Không cài được recorder lên tab này: ${text(error)}`)
      }
      return await status()
    })
  } catch (error) {
    MacroActivity.releaseGlobal("direct-recording")
    throw error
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
 * Idempotent and cheap, so it runs on every Start (no stale-flag state to keep across worker restarts). */
async function restrictStorageToTrustedContexts(): Promise<void> {
  const area = chrome.storage.local as unknown as { setAccessLevel?: (options: { accessLevel: string }) => Promise<void> }
  await area.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => undefined)
}

async function injectRecorder(tabId: number, sessionId: string, mode: "main" | "sub", frameId: number): Promise<void> {
  await restrictStorageToTrustedContexts()
  await chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: [RECORDER_FILE], injectImmediately: true })
  const answer: unknown = await chrome.tabs.sendMessage(tabId, { action: "macro.record.init", sessionId, mode }, { frameId })
  if (!answer || typeof answer !== "object" || (answer as { ok?: unknown }).ok !== true)
    throw new Error(text((answer as { error?: unknown } | undefined)?.error ?? "recorder không xác nhận"))
}

/** Frame con inject lần lượt sau main; một khung không inject được (bị chặn, trang nội bộ) là coverage incomplete. */
async function injectSubFrames(tabId: number, sessionId: string, draft: RecordingDraft): Promise<void> {
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => [])
  for (const frame of frames ?? []) {
    if (frame.frameId === 0) continue
    if (!/^https?:/i.test(frame.url ?? "")) {
      if (!draft.incomplete?.reasons.includes("Một khung phụ của trang không ghi được"))
        ensureIncomplete(draft, "Một khung phụ của trang không ghi được")
      await writeDraft(draft)
      continue
    }
    try {
      await injectRecorder(tabId, sessionId, "sub", frame.frameId)
    } catch {
      ensureIncomplete(draft, "Một khung phụ của trang không ghi được")
      await writeDraft(draft)
    }
  }
}

async function rollbackStart(sessionId: string): Promise<void> {
  if (session?.id === sessionId) {
    clearTimeout(session.readyTimer)
    session.revoked = true
    MacroActivity.releaseTab(session.tabId, "direct-recording")
    session = undefined
  }
  phase = "idle"
  MacroActivity.clearDirectTarget(sessionId)
  MacroActivity.releaseGlobal("direct-recording")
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
  if (type === "ready") {
    void enqueue(async () => {
      if (!session || session.revoked || session.id !== message.sessionId || senderTabId !== session.tabId) return
      const href = typeof message.href === "string" ? message.href : ""
      clearTimeout(session.readyTimer)
      if (!/^https?:/i.test(href)) {
        await interrupt(`Ghi bị gián đoạn: trang đích không phải trang web thường (${href.split(":")[0]}://)`)
        return
      }
      if (session.landing) {
        const draft = await readDraft()
        if (draft && draft.state === "recording") {
          if (session.pendingTrigger) {
            // The landing of an ACKed side-effect step: keep trigger-before-navigation with an assert.
            appendStep(draft, { kind: "navigation", mode: "assert", url: href, frame: "main" }, `nav-${draft.eventIds.length}`)
          } else {
            appendSentinel(draft, "Một thao tác gây điều hướng bị mất khi ghi")
          }
          session.pendingTrigger = false
          session.landing = false
          await writeDraft(draft)
        }
      }
      phase = "recording"
    }).catch(() => undefined)
    return true
  }
  if (type !== "event") {
    sendResponse({ ok: false, error: "Loại tin nhắn ghi không rõ" })
    return true
  }
  const sessionId = message.sessionId
  const eventId = message.eventId
  const seq = message.seq
  if (typeof sessionId !== "string" || typeof eventId !== "string" || typeof seq !== "number") {
    sendResponse({ ok: false, error: "Thiếu định danh sự kiện" })
    return true
  }
  void enqueue(async () => {
    // Revocation happens before every drain; stale events after Stop are dropped, not appended.
    if (!session || session.revoked || session.id !== sessionId) return sendResponse({ ok: false, error: "Phiên ghi đã kết thúc" })
    if (senderTabId !== session.tabId) return sendResponse({ ok: false, error: "Sự kiện từ tab khác" })
    let draft = await readDraft()
    if (!draft || draft.state !== "recording") return sendResponse({ ok: false, error: "Không có phiên ghi đang chạy" })
    if (draft.eventIds.includes(eventId)) return sendResponse({ ok: true }) // outbox retry: already durable
    if (seq <= draft.seq) return sendResponse({ ok: false, error: "Sự kiện trễ" })
    // A sequence gap means events were lost before the worker received them: the boundary becomes a sentinel
    // rather than a silent hole.
    let addedLossSentinel = false
    if (seq > draft.seq + 1) {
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
    if (draft.steps.length + 1 > MAX_STEPS || draftBytes({ ...draft, steps: [...draft.steps, step] }) > MAX_DRAFT_BYTES) {
      // Cap reached: stop capture keeping the durable prefix, with a sentinel for everything after it.
      await stopInternal(draft, "Đã đạt giới hạn độ dài bản ghi nên phần sau không được ghi")
      return sendResponse({ ok: false, error: "Bản ghi đã đạt giới hạn" })
    }
    appendStep(draft, step, eventId)
    // An unsupported step the recorder itself reported is an incomplete boundary by definition.
    if (step.kind === "unsupported") ensureIncomplete(draft, step.reason)
    await writeDraft(draft)
    // Durable ACK: only now may the recorder drop the event from its outbox.
    if (step.kind === "click" || step.kind === "fill" || step.kind === "check" || step.kind === "select") session.pendingTrigger = true
    return sendResponse({ ok: true })
  }).catch(() => sendResponse({ ok: false, error: "Nền chưa xử lý được sự kiện" }))
  return true
}

function appendStep(draft: RecordingDraft, step: MacroStep, eventId: string): void {
  draft.steps.push(step)
  draft.eventIds.push(eventId)
  draft.seq += 1
}

// --- navigation / new-tab boundaries ---

export function watchTargets(): void {
  // webNavigation is the ordering barrier: a main-frame commit is a new document, so the previous one's pending
  // events are whatever made it through; the next Ready settles whether the landing was ACKed or lost.
  chrome.webNavigation.onCommitted.addListener((details) => {
    if (!session || session.revoked || details.tabId !== session.tabId) return
    if (details.frameId !== 0) {
      // A new frame inside the session: arm observe-only capture; a failure is coverage incomplete.
      void enqueue(async () => {
        if (!session || session.revoked || details.tabId !== session.tabId) return
        if (!/^https?:/i.test(details.url ?? "")) return
        const current = await readDraft()
        if (!current || current.state !== "recording") return
        try {
          await injectRecorder(details.tabId, session.id, "sub", details.frameId)
        } catch {
          ensureIncomplete(current, "Một khung phụ của trang không ghi được")
          await writeDraft(current)
        }
      }).catch(() => undefined)
      return
    }
    void enqueue(async () => {
      if (!session || session.revoked || details.tabId !== session.tabId) return
      session.landing = true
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
  // A click that opened a new tab cannot be replayed inside this macro: sentinel at the boundary, capture keeps
  // running on the original target.
  chrome.tabs.onCreated.addListener((tab) => {
    if (!session || session.revoked || tab.openerTabId !== session.tabId) return
    void enqueue(async () => {
      if (!session || session.revoked) return
      const draft = await readDraft()
      if (!draft || draft.state !== "recording") return
      appendSentinel(draft, "Thao tác mở tab/cửa sổ mới không chạy lại được")
      await writeDraft(draft)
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

async function stopInternal(draft: RecordingDraft, lossReason: string | undefined): Promise<DirectState> {
  const live = session
  // Revoke BEFORE the drain: anything that arrives from here on is stale and must not append.
  if (live) {
    live.revoked = true
    clearTimeout(live.readyTimer)
  }
  let drained: { flushed: number; pending: number } | undefined
  if (live) {
    drained = await chrome.tabs
      .sendMessage(live.tabId, { action: "macro.record.stop", sessionId: live.id })
      .then((answer) => (isJsonObject(answer) ? { flushed: Number(answer.flushed ?? 0), pending: Number(answer.pending ?? 0) } : undefined))
      .catch(() => undefined)
  }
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
    await chrome.tabs.sendMessage(live.tabId, { action: "macro.record.stop", sessionId: live.id }).catch(() => undefined)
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
      await chrome.tabs.sendMessage(live.tabId, { action: "macro.record.stop", sessionId: live.id }).catch(() => undefined)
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

/** Starts a replacement session for a zero-step draft: the old draft only goes away once the new Start succeeded;
 * a failed Start keeps it and explains (UX contract: Ghi lại). */
export async function restart(input: { windowId?: number }): Promise<DirectState> {
  const draft = await readDraft()
  if (!draft || draft.steps.length !== 0) throw new Error("Chỉ bản ghi chưa có bước nào mới ghi lại được từ đầu.")
  const backup: RecordingDraft = { ...draft, steps: [...draft.steps], eventIds: [...draft.eventIds] }
  await discard()
  try {
    return await start(input)
  } catch (error) {
    // The failed Start released everything it took; put the zero-step draft back so the user can retry or bỏ.
    await writeDraft(backup)
    throw new Error(`Chưa ghi lại được: ${text(error)} Bản ghi cũ vẫn còn, bạn có thể Bỏ bản ghi.`)
  }
}

// --- recovery (worker startup) ---

/**
 * Runs once when the worker loads: hydrate the draft/session marker and judge a worker restart. A live-looking
 * draft (state `recording`) becomes Interrupted — the capture may have lost events while the worker was gone,
 * and the spec forbids silently re-arming. Finished drafts (stopped/interrupted) just wait for Save/Discard.
 * The caller closes the recovery gate (`MacroActivity.finishRecovery`) after this resolves.
 */
export async function recover(): Promise<{ markerLive: boolean }> {
  const [marker, draft] = await Promise.all([readMarker(), readDraft()])
  if (marker && (!draft || draft.state !== "recording")) await removeMarker().catch(() => undefined)
  if (!draft || draft.state !== "recording") return { markerLive: false }
  // A recording whose marker is gone is a browser restart; with the marker alive it is a worker restart. Either
  // way the capture is not trusted to continue: Interrupted partial, never auto-arm.
  const kept: RecordingDraft = { ...draft, state: "interrupted", steps: [...draft.steps], eventIds: [...draft.eventIds] }
  appendSentinel(kept, "Ghi bị gián đoạn khi nền khởi động lại; phần sau đó có thể bị mất")
  await writeDraft(kept)
  await removeMarker().catch(() => undefined)
  return { markerLive: true }
}

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`
}

function text(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
