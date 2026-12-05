export * as MacroReplay from "./replay"
import { isJsonObject, macroUrlMatches, type JsonObject, type MacroRecord, type MacroStep } from "../../agent-relay/protocol"
import { MacroStore } from "./store"
import { MacroActivity } from "./activity"
import { sleep, text, TIMED_OUT, withTimeout } from "../agent-relay/wire"

// [browse-macro] The replay engine (SPEC-2026-12-02, Task 4). Runs a saved macro in a fresh tab, one step at a
// time, with a durable write-ahead marker in chrome.storage.local (`macroRunState`): before any effect may be
// dispatched the marker says `dispatch-uncertain`, and only after the step answers does it say `completed`.
//
// The promise this makes is NOT exactly-once. It is that replay never blindly re-runs a step whose outcome is
// unknown. When the MV3 worker dies mid-run, waking up reads the marker: `before-dispatch` — the step never ran,
// so re-run it; `dispatch-uncertain` — it may have, so the run stops as Interrupted until the user confirms;
// `completed` — go on with the next step. A marker write that fails means nothing is dispatched: a run whose
// state can't be persisted must not run at all.

const RUN_STATE_KEY = "macroRunState"

/** How far a step got, as recovery reads it. `before-dispatch` is the only phase that may re-dispatch. */
type RunPhase = "before-dispatch" | "dispatch-uncertain" | "completed"

/** A step's dispatch error can't be told apart from "the effect happened but the answer was lost", so an
 * uncertain outcome stops as Interrupted (the user confirms); `failed` is only for outcomes known not to have
 * happened (element never appeared, restricted page, a marker write refused before the dispatch). */
type RunStatus = "running" | "waiting-input" | "interrupted" | "complete" | "failed"

/** The durable marker plus the bookkeeping around it (`status`/`reason`/`tabId`/`total`). `phase` is the
 * write-ahead field recovery judges; the rest only describe the run to the panel and to `macros.run progress`. */
export type RunState = {
  readonly runId: string
  readonly macroId: string
  readonly stepIndex: number
  readonly phase: RunPhase
  readonly startedAt: number
  readonly status: RunStatus
  readonly total: number
  readonly tabId?: number
  readonly reason?: string
}

const RUN_PHASES: readonly RunPhase[] = ["before-dispatch", "dispatch-uncertain", "completed"]
const RUN_STATUSES: readonly RunStatus[] = ["running", "waiting-input", "interrupted", "complete", "failed"]
/** States a new Run must not start over; the user's Stop clears them. */
const ACTIVE_STATUSES: readonly RunStatus[] = ["running", "waiting-input", "interrupted"]

/** The content runner may spend its whole element deadline (10 s) waiting; give it room on top. */
const STEP_TIMEOUT_MS = 15_000
/** How long a `goto`'s page load may take before the run stops for the user to look at it. */
const NAVIGATION_LOAD_TIMEOUT_MS = 20_000
/** The same wait for the macro's start page, before any step has run. */
const START_LOAD_TIMEOUT_MS = 15_000
const LOAD_POLL_MS = 100
/** Wait steps are observational, so a missing content listener after navigation may be retried briefly. */
const WAIT_RECEIVER_GRACE_MS = 3_000

async function readState(): Promise<RunState | undefined> {
  const stored = (await chrome.storage.local.get(RUN_STATE_KEY))[RUN_STATE_KEY]
  if (!isJsonObject(stored)) return undefined
  if (
    typeof stored.runId !== "string" ||
    typeof stored.macroId !== "string" ||
    typeof stored.stepIndex !== "number" ||
    typeof stored.startedAt !== "number" ||
    typeof stored.total !== "number" ||
    !RUN_PHASES.includes(stored.phase as RunPhase) ||
    !RUN_STATUSES.includes(stored.status as RunStatus)
  )
    return undefined
  return {
    runId: stored.runId,
    macroId: stored.macroId,
    stepIndex: stored.stepIndex,
    phase: stored.phase as RunPhase,
    startedAt: stored.startedAt,
    status: stored.status as RunStatus,
    total: stored.total,
    ...(typeof stored.tabId === "number" ? { tabId: stored.tabId } : {}),
    ...(typeof stored.reason === "string" ? { reason: stored.reason } : {}),
  }
}

/**
 * One replay drives at a time in this worker: the in-memory session makes `start`/`continue`/recovery refuse a
 * second driver synchronously (storage alone can't — two racing starts both read "no run" before either writes).
 * `aborted` stops a run in flight: after `macros.run stop` no further marker is written and no further step is
 * dispatched, even for the step already under way.
 */
type Session = { aborted: boolean; driving: boolean; tabId?: number }
let active: { runId: string; session: Session } | undefined

/**
 * Takes this run's identity AND the global macro lease synchronously, before any await: a direct recording (or a
 * racing second Run) that picks the same moment loses here with a reason, never as a half-started replay. The
 * lease is released when the session ends (`endOwnSession`) — an interrupted run keeps nothing running, so it no
 * longer blocks a direct Start; `waiting-input` does keep it (the replay is still the active automation).
 */
function beginSession(runId: string, options: { duringRecovery?: boolean; lease?: boolean; tabId?: number } = {}): Session {
  if (active) throw new Error(`Đang có replay macro chạy ở đây rồi (${active.runId})`)
  if (options.lease !== false) MacroActivity.reserveGlobal("macro-replay", { duringRecovery: options.duringRecovery })
  try {
    // A replay target is also a per-tab owner lock: no toolbar lend or agent command may drive it concurrently.
    if (options.tabId !== undefined) MacroActivity.reserveTab(options.tabId, "macro-replay")
  } catch (error) {
    if (options.lease !== false) MacroActivity.releaseGlobal("macro-replay")
    throw error
  }
  // Set synchronously, before any await: two racing callers must not both pass this line.
  const session: Session = { aborted: false, driving: false, ...(options.tabId !== undefined ? { tabId: options.tabId } : {}) }
  active = { runId, session }
  return session
}

/** Ends this caller's own session only — a racing caller that lost `beginSession` must not end the winner's. */
function endOwnSession(session: Session) {
  if (active?.session === session) {
    active = undefined
    if (session.tabId !== undefined) MacroActivity.releaseTab(session.tabId, "macro-replay")
    MacroActivity.releaseGlobal("macro-replay")
  }
}

function sessionOf(runId: string): Session | undefined {
  return active?.runId === runId ? active.session : undefined
}

let lastStorageError = ""
/** Writes the run state, or reports why it failed — callers decide whether a failed write may precede a dispatch. */
async function persist(session: Session, state: RunState): Promise<boolean | "aborted"> {
  if (session.aborted) return "aborted"
  try {
    await chrome.storage.local.set({ [RUN_STATE_KEY]: state })
    return true
  } catch (error) {
    lastStorageError = text(error)
    return false
  }
}

async function clearState() {
  try {
    await chrome.storage.local.remove(RUN_STATE_KEY)
  } catch {
    // A marker that can't be cleared leaves the old run behind; `stop` can be tried again, and recovery judges
    // a leftover marker exactly as it would have before.
  }
}

async function getTab(tabId: number): Promise<chrome.tabs.Tab | undefined> {
  return await chrome.tabs.get(tabId).catch(() => undefined)
}

/** Why the tab's page must not be driven, or undefined when replay may dispatch here. */
async function restrictedReason(url: string): Promise<string | undefined> {
  const vendor = /^(chrome|edge|brave|opera|vivaldi|devtools|view-source):/i.exec(url)
  if (vendor) return `replay không điều khiển được trang nội bộ của trình duyệt (${vendor[1]}://) — hãy ghi và chạy lại trên trang web thường`
  if (url.startsWith("file://")) {
    const allowed = await chrome.extension?.isAllowedFileSchemeAccess?.().catch(() => false)
    if (allowed !== true) return `replay không điều khiển được trang file:// trước khi bật "Allow access to file URLs" cho extension này`
  }
  const scheme = (() => {
    try {
      return new URL(url).protocol
    } catch {
      return ""
    }
  })()
  if (scheme && scheme !== "http:" && scheme !== "https:" && url !== "about:blank")
    return `replay can't drive ${scheme.replace(":", "")} pages — only http(s) pages are supported`
  return undefined
}

/** Which steps change the page when dispatched; the rest (wait, assert) only look at it. */
function hasSideEffect(step: MacroStep): boolean {
  if (step.kind === "wait" || step.kind === "unsupported") return false
  if (step.kind === "navigation") return step.mode === "goto"
  return true
}

function isMissingContentListener(error: unknown): boolean {
  const message = text(error).toLowerCase()
  return message.includes("receiving end does not exist") ||
    message.includes("could not establish connection") ||
    message.includes("message channel is closed") ||
    message.includes("message port closed before a response")
}

/** Dispatches a step once, except an observational wait may retry while a newly navigated document installs its
 * listener. Side-effecting actions are never retried after a lost response. */
async function sendStepMessage(tabId: number, step: MacroStep): Promise<unknown | typeof TIMED_OUT> {
  const retryUntil = Date.now() + WAIT_RECEIVER_GRACE_MS
  for (;;) {
    try {
      return await withTimeout(chrome.tabs.sendMessage(tabId, { action: "macro.step", step }), STEP_TIMEOUT_MS)
    } catch (error) {
      if (step.kind !== "wait" || !isMissingContentListener(error) || Date.now() >= retryUntil) throw error
      await sleep(LOAD_POLL_MS)
    }
  }
}

/** Steps after which a URL change is the page reacting, not a recorded step: a following `assert` is the
 * recorded expectation, and a following wait can verify the destination without replaying the side effect. */
const OBSERVES_NAVIGATION: readonly MacroStep["kind"][] = ["click", "fill", "check", "select", "press"]

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin
  } catch {
    return undefined
  }
}

function waitForTabLoad(tabId: number, timeoutMs: number): Promise<"loaded" | "timeout" | "closed"> {
  return (async () => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const tab = await getTab(tabId)
      if (!tab) return "closed"
      if (tab.status !== "loading") return "loaded"
      await sleep(LOAD_POLL_MS)
    }
    return "timeout"
  })()
}

/** Marks a run terminal (best effort — a failed terminal write leaves the marker recovery already judges). */
async function finishWith(session: Session, state: RunState, status: RunStatus, reason: string): Promise<RunState> {
  const next: RunState = { ...state, status, reason }
  await persist(session, next)
  return next
}

/** A terminal verdict reached outside the driving loop (`continue`, recovery): the session ends with it, so the
 * next Run isn't locked out by a driver that isn't coming back. */
async function conclude(session: Session, state: RunState, status: RunStatus, reason: string): Promise<RunState> {
  const next = await finishWith(session, state, status, reason)
  endOwnSession(session)
  return next
}

/**
 * Drives one step: the write-ahead markers, the dispatch through the content runner, the outcome markers, and
 * the recorded-redirect check. Returns the next step's index, or "stopped" when the run paused (waiting for
 * input, terminal, or aborted by `stop`).
 */
async function driveStep(entry: RunState, macro: MacroRecord, index: number, session: Session): Promise<number | "stopped"> {
  const step = macro.steps[index]!
  // The shape of this step's marker: this step's index, this run's identity, and the caller's phase patch.
  const mark = (patch: Partial<RunState>): RunState => ({ ...entry, reason: undefined, stepIndex: index, ...patch })
  const stopAt = async (state: RunState, status: RunStatus, reason: string): Promise<"stopped"> => {
    await finishWith(session, state, status, reason)
    return "stopped"
  }

  // Guard for macros stored before start's own refusal (older builds): fail loudly, never skip silently.
  if (step.kind === "unsupported")
    return await stopAt(mark({}), "failed", `Bước ${index + 1} không chạy lại được: ${step.reason}. Hãy ghi lại macro.`)

  // A redacted fill has no recorded value — the user types it on the replay tab; Continue confirms and goes on.
  if (step.kind === "fill" && step.redacted === true) {
    await persist(session, mark({ phase: "before-dispatch", status: "waiting-input", reason: `Bước ${index + 1}: nhập giá trị trên tab replay, rồi bấm Tiếp tục trong panel` }))
    return "stopped"
  }

  const tabId = entry.tabId
  if (tabId === undefined) return await stopAt(mark({}), "interrupted", `Bước ${index + 1}: không xác định được tab replay`)
  const tab = await getTab(tabId)
  if (!tab) return await stopAt(mark({}), "interrupted", `Bước ${index + 1}: tab replay đã bị đóng`)
  const restricted = await restrictedReason(tab.url ?? "")
  if (restricted) return await stopAt(mark({}), "failed", `Step ${index + 1}: ${restricted}`)
  const urlBefore = tab.url ?? ""

  const navigating = step.kind === "navigation" && step.mode === "goto"
  const sideEffect = hasSideEffect(step)

  // Marker first: a run whose marker write fails dispatches nothing at all.
  const entered = mark({ phase: "before-dispatch", status: "running" })
  const enteredWrite = await persist(session, entered)
  if (enteredWrite === "aborted") return "stopped"
  if (enteredWrite !== true)
    return await stopAt(entry, "failed", `Bước ${index + 1}: không lưu được marker replay (${lastStorageError}); chưa dispatch gì`)
  if (sideEffect) {
    const uncertainWrite = await persist(session, mark({ phase: "dispatch-uncertain", status: "running" }))
    if (uncertainWrite === "aborted") return "stopped"
    if (uncertainWrite !== true)
      return await stopAt(entered, "failed", `Bước ${index + 1}: không lưu được marker replay (${lastStorageError}); chưa dispatch gì`)
    // stop() may have landed while the marker was being written: no dispatch may follow it.
    if (session.aborted) return "stopped"
  }

  let response: unknown | typeof TIMED_OUT
  try {
    response = await sendStepMessage(tabId, step)
  } catch (error) {
    if (navigating) {
      // The goto very likely navigated the page away mid-message (killing the runner). Confirm from the tab:
      // loading, or a changed URL, counts as gone-through; anything else is an outcome we can't know.
      const after = await getTab(tabId)
      if (!after) return await stopAt(mark({ phase: "dispatch-uncertain" }), "interrupted", `Bước ${index + 1}: tab replay bị đóng giữa lúc điều hướng`)
      if (after.status === "loading" || (after.url ?? "") !== urlBefore)
        return await finishNavigation(entry, macro, index, tabId, session, urlBefore)
      return await stopAt(mark({ phase: "dispatch-uncertain" }), "interrupted", `Bước ${index + 1}: tab replay không xác nhận việc điều hướng (${text(error)})`)
    }
    if (sideEffect) {
      // A click/submit may have navigated the tab and destroyed its old content-script response channel. Do not
      // redispatch: only accept the observed navigation when the next recorded step explicitly acknowledges it.
      const after = await getTab(tabId)
      const navigationObserved = after !== undefined && (after.status === "loading" || (after.url ?? "") !== urlBefore)
      const next = macro.steps[index + 1]
      // The final step needs no acknowledgement: nothing follows it, so an observed navigation can only be the
      // action's own landing (the demonstration ended there). Mid-run, only an explicit wait/assert acknowledges.
      const acknowledged = next === undefined || next?.kind === "wait" || (next?.kind === "navigation" && next.mode === "assert")
      if (navigationObserved && acknowledged && OBSERVES_NAVIGATION.includes(step.kind)) {
        const arrived = await finishNavigation(entry, macro, index, tabId, session, urlBefore)
        if (arrived === "stopped") return "stopped"
        const settled = await getTab(tabId)
        if (next?.kind === "navigation" && next.mode === "assert" && (!settled || !macroUrlMatches(settled.url ?? "", next.url)))
          return await stopAt(mark({ phase: "completed" }), "interrupted", `Bước ${index + 1}: điều hướng không tới được URL mong đợi ${next.url}`)
        return arrived
      }
      // The marker is uncertain and there is no explicit next-step acknowledgement: fail safe, never replay it.
      return await stopAt(mark({ phase: "dispatch-uncertain" }), "interrupted", `Bước ${index + 1}: tab replay không còn phản hồi (${text(error)}); bước có thể đã chạy`)
    }
    return await stopAt(entered, "failed", `Bước ${index + 1} lỗi: ${text(error)}`)
  }
  if (response === TIMED_OUT)
    return await stopAt(mark(sideEffect ? { phase: "dispatch-uncertain" } : { phase: "before-dispatch" }), "interrupted", `Bước ${index + 1}: tab replay không trả lời trong ${STEP_TIMEOUT_MS / 1000}s`)
  if (!isJsonObject(response) || response.ok !== true) {
    const why = isJsonObject(response) && typeof response.error === "string" ? response.error : "trang trả lời không rõ nội dung"
    // ok:false is the runner's own verdict after finishing its attempt — known not to have worked; anything
    // else (a garbled answer) leaves the outcome unknown and stops as Interrupted.
    if (sideEffect && !(isJsonObject(response) && response.ok === false))
      return await stopAt(mark({ phase: "dispatch-uncertain" }), "interrupted", `Bước ${index + 1}: ${why}`)
    return await stopAt(entered, "failed", `Step ${index + 1} failed: ${why}`)
  }

  // The step is known done — say so durably. If this write fails, the marker stays `dispatch-uncertain` and
  // recovery Interrupts rather than re-running a step whose effect already happened.
  const completedWrite = await persist(session, mark({ phase: "completed", status: "running" }))
  if (completedWrite === "aborted") return "stopped"
  if (completedWrite !== true)
    return await stopAt(mark({ phase: "dispatch-uncertain" }), "interrupted", `Bước ${index + 1} đã chạy, nhưng không lưu được marker replay (${lastStorageError})`)
  if (session.aborted) return "stopped"

  if (navigating) return await finishNavigation(entry, macro, index, tabId, session, urlBefore)

  // A press can land before a freshly opened replay tab finishes hydrating its framework: the click answers,
  // the page stays put, and the recorded macro says this press navigates. While the recorded landing hasn't
  // appeared, redeliver the same press a bounded number of times. The step's completed marker already covers
  // this: recovery never re-runs a completed step, and the recorded assert still validates the final URL, so a
  // crash mid-redelivery degrades to the assert's own fail-safe verdict.
  const next = macro.steps[index + 1]
  if (sideEffect && !session.aborted && next?.kind === "navigation" && next.mode === "assert") {
    for (let redelivery = 0; redelivery < 2; redelivery++) {
      const current = await getTab(tabId)
      if (macroUrlMatches(current?.url ?? "", next.url)) break
      if (session.aborted) return "stopped"
      await sleep(1_200)
      const retry = await sendStepMessage(tabId, step)
      if (!isJsonObject(retry) || retry.ok !== true) break
      const moved = await getTab(tabId)
      if (macroUrlMatches(moved?.url ?? "", next.url))
        return await finishNavigation(entry, macro, index, tabId, session, urlBefore)
    }
  }

  if (OBSERVES_NAVIGATION.includes(step.kind)) return await checkUnexpectedNavigation(entry, macro, index, tabId, session, urlBefore)
  return index + 1
}

/** After a navigation is confirmed (goto, or an observed navigation from a side-effect step): mark it done, wait for
 * the page to settle, then let the next recorded assert/wait validate the destination. */
async function finishNavigation(entry: RunState, macro: MacroRecord, index: number, tabId: number, session: Session, urlBefore: string): Promise<number | "stopped"> {
  const mark = (patch: Partial<RunState>): RunState => ({ ...entry, reason: undefined, stepIndex: index, ...patch })
  const write = await persist(session, mark({ phase: "completed", status: "running" }))
  if (write === "aborted") return "stopped"
  if (write !== true) {
    await finishWith(session, mark({ phase: "dispatch-uncertain" }), "interrupted", `Bước ${index + 1} đã điều hướng, nhưng không lưu được marker replay (${lastStorageError})`)
    return "stopped"
  }
  const loaded = await waitForTabLoad(tabId, NAVIGATION_LOAD_TIMEOUT_MS)
  if (loaded === "closed") {
    await finishWith(session, mark({ phase: "completed" }), "interrupted", `Bước ${index + 1}: tab replay bị đóng giữa lúc điều hướng`)
    return "stopped"
  }
  if (loaded === "timeout") {
    await finishWith(session, mark({ phase: "completed" }), "interrupted", `Bước ${index + 1}: trang không tải xong sau khi điều hướng`)
    return "stopped"
  }
  if (session.aborted) return "stopped"
  return index + 1
}

/** After a step that can move the page: on the final step a URL change is the recorded flow's own landing
 * (nothing follows it, and the original demonstration ended there too); otherwise a following recorded `assert`
 * that matches consumes itself, and any other URL change means the run no longer knows where the page is. */
async function checkUnexpectedNavigation(entry: RunState, macro: MacroRecord, index: number, tabId: number, session: Session, urlBefore: string): Promise<number | "stopped"> {
  const mark = (stepIndex: number, patch: Partial<RunState>): RunState => ({ ...entry, reason: undefined, stepIndex, ...patch })
  const tab = await getTab(tabId)
  if (!tab) {
    // The step itself completed; the tab going away afterwards is what stops the run.
    await finishWith(session, mark(index, { phase: "completed" }), "interrupted", `Bước ${index + 1}: tab replay đã bị đóng`)
    return "stopped"
  }
  const urlAfter = tab.url ?? ""
  if (urlAfter === urlBefore) return index + 1
  const next = macro.steps[index + 1]
  if (!next)
    // Last recorded step: the demonstration ended right after this action, so its navigation is the expected
    // landing, not drift. There are no later steps a surprise URL could misdirect; settle the load and finish.
    return await finishNavigation(entry, macro, index, tabId, session, urlBefore)
  // A recorded redirect assert consumes itself; a wait remains a real next step and runs only after load settles.
  if (next?.kind === "wait") {
    const loaded = await waitForTabLoad(tabId, NAVIGATION_LOAD_TIMEOUT_MS)
    if (loaded !== "loaded") {
      await finishWith(session, mark(index, { phase: "completed" }), "interrupted", loaded === "closed" ? `Step ${index + 1}: the replay tab was closed after navigation` : `Step ${index + 1}: the page didn't finish loading after navigation`)
      return "stopped"
    }
    return index + 1
  }
  // The recorded redirect: the assert is observational, so even a crash here re-runs it safely.
  if (next && next.kind === "navigation" && next.mode === "assert" && macroUrlMatches(urlAfter, next.url)) {
    const beforeWrite = await persist(session, mark(index + 1, { phase: "before-dispatch", status: "running" }))
    if (beforeWrite === "aborted") return "stopped"
    if (beforeWrite !== true) {
      await finishWith(session, mark(index, { phase: "completed" }), "interrupted", `Không lưu được marker replay (${lastStorageError})`)
      return "stopped"
    }
    const doneWrite = await persist(session, mark(index + 1, { phase: "completed", status: "running" }))
    if (doneWrite === "aborted") return "stopped"
    if (doneWrite !== true) {
      await finishWith(session, mark(index + 1, { phase: "before-dispatch" }), "interrupted", `Không lưu được marker replay (${lastStorageError})`)
      return "stopped"
    }
    return index + 2
  }
  await finishWith(session, mark(index, { phase: "dispatch-uncertain" }), "interrupted", `Bước ${index + 1}: trang nhảy sang trang khác bất thường: ${urlAfter}`)
  return "stopped"
}

async function drive(entry: RunState, macro: MacroRecord, session: Session): Promise<void> {
  session.driving = true
  let keepForInput = false
  try {
    // A `completed` marker means this step is done; anything else starts (or re-starts) at the marked step.
    let index = entry.phase === "completed" ? entry.stepIndex + 1 : entry.stepIndex
    while (index < macro.steps.length) {
      if (session.aborted) return
      const arrived = await driveStep(entry, macro, index, session)
      if (arrived === "stopped") {
        const current = await readState()
        keepForInput = current !== undefined && current.runId === active?.runId && current.status === "waiting-input"
        return
      }
      index = arrived
    }
    // Every step consumed: the run is complete. A crash before this write re-enters at the last `completed`
    // step, finds no steps left, and completes again.
    const final: RunState = { ...entry, stepIndex: Math.max(0, macro.steps.length - 1), phase: "completed", status: "complete", reason: undefined }
    await persist(session, final)
  } catch (error) {
    // A bug or an unexpected failure: leave a terminal marker, never a `running` one recovery would re-drive.
    await persist(session, { ...entry, status: "failed", reason: `Replay dừng bất thường: ${text(error)}` })
  } finally {
    session.driving = false
    // waiting-input is active automation, not terminal: retain both global and tab leases for Continue/Stop.
    if (!keepForInput) endOwnSession(session)
  }
}

/** Starts a replay of a saved macro in a fresh background tab. Throws (with the reason) when a run is already
 * active, the macro is missing or not replayable, or the start page refuses to load. */
export async function start(macroId: string): Promise<RunState> {
  const existing = await readState()
  if (existing && ACTIVE_STATUSES.includes(existing.status))
    throw new Error(
      `Đang có replay ${existing.status === "running" ? "đang chạy" : existing.status === "waiting-input" ? "đang chờ bạn nhập" : "bị gián đoạn"} (bước ${existing.stepIndex + 1}/${existing.total}). Dừng nó trước.`,
    )
  const macro = await MacroStore.get(macroId)
  if (!macro) throw new Error(`Không tìm thấy macro: ${macroId}`)
  if (macro.steps.length === 0) throw new Error(`Macro “${macro.name}” không có bước nào để chạy lại`)
  const stuck = macro.steps.findIndex((step) => step.kind === "unsupported")
  if (stuck !== -1)
    throw new Error(
      `Macro “${macro.name}” không chạy lại được: bước ${stuck + 1} chưa được ghi đủ (${(macro.steps[stuck] as { reason: string }).reason}). Hãy ghi lại.`,
    )
  // Defensive check before writing a run marker or opening a tab: older agent-recording paths can carry
  // incomplete.reasons without an unsupported step, and the manager's disabled button is not a security boundary.
  if (macro.incomplete?.reasons.length)
    throw new Error(`Macro “${macro.name}” chưa hoàn chỉnh (${macro.incomplete.reasons.join("; ")}). Hãy ghi lại macro.`)

  const runId = crypto.randomUUID()
  const session = beginSession(runId)
  let createdTabId: number | undefined
  try {
    const initial: RunState = { runId, macroId, stepIndex: 0, phase: "before-dispatch", startedAt: Date.now(), status: "running", total: macro.steps.length }
    if ((await persist(session, initial)) !== true)
      throw new Error(`Không lưu được marker replay (${lastStorageError}); chưa chạy gì`)
    // The replay tab opens in the background, so Run doesn't steal the user's place; waiting-input tells them
    // where to type.
    const tab = await chrome.tabs.create({ url: macro.startUrl, active: false }).catch((error: unknown) => {
      throw new Error(`Không mở được tab replay: ${text(error)}`)
    })
    if (tab.id === undefined) throw new Error("Tab replay vừa mở không có id")
    createdTabId = tab.id
    // Lock the replay tab synchronously as soon as Chrome gives us its id; agent commands/lend may use other tabs,
    // but cannot attach to or drive this replay target.
    MacroActivity.reserveTab(tab.id, "macro-replay")
    session.tabId = tab.id
    const opened: RunState = { ...initial, tabId: tab.id }
    if ((await persist(session, opened)) !== true)
      throw new Error(`Không lưu được marker replay (${lastStorageError}); chưa chạy gì`)
    const loaded = await waitForTabLoad(tab.id, START_LOAD_TIMEOUT_MS)
    if (loaded === "closed") throw new Error("Tab replay bị đóng trước khi trang khởi đầu tải xong")
    if (loaded === "timeout") throw new Error(`Trang khởi đầu không tải xong trong ${START_LOAD_TIMEOUT_MS / 1000}s`)
    void drive(opened, macro, session)
    return opened
  } catch (error) {
    if (createdTabId !== undefined) await chrome.tabs.remove(createdTabId).catch(() => undefined)
    endOwnSession(session)
    await clearState()
    throw error
  }
}

/** Continues a run paused at a redacted fill: the user typed the value on the replay tab, and this checks the
 * tab is still the replay's (same origin as the macro's start page) before going on. The fill itself is not
 * dispatched — the user just did it. */
export async function continueRun(): Promise<RunState> {
  if (MacroActivity.isRecoveryPending()) throw new Error(MacroActivity.recoveryPendingReason())
  const state = await readState()
  if (!state || state.status !== "waiting-input") throw new Error("Không có replay macro nào đang chờ nhập")
  const session = active?.runId === state.runId
    ? active.session
    : beginSession(state.runId, { tabId: state.tabId })
  try {
    const macro = await MacroStore.get(state.macroId)
    if (!macro) return await conclude(session, state, "interrupted", "Macro bị xoá trong lúc replay chờ bạn nhập")
    const tab = state.tabId !== undefined ? await getTab(state.tabId) : undefined
    if (!tab) return await conclude(session, state, "interrupted", "Tab replay bị đóng trong lúc chờ bạn nhập")
    const expected = originOf(macro.startUrl)
    const actual = originOf(tab.url ?? "")
    if (!expected || actual !== expected)
      return await conclude(session, state, "interrupted", `Tab replay giờ đang ở ${actual ?? "một trang không rõ"}; mong đợi ${expected}`)
    // The fill was done by hand: the step is done, and the run goes on from the step after it.
    const resumed: RunState = { ...state, phase: "completed", status: "running", reason: undefined }
    if ((await persist(session, resumed)) !== true)
      return await conclude(session, state, "interrupted", `Không lưu được marker replay (${lastStorageError})`)
    void drive(resumed, macro, session)
    return resumed
  } catch (error) {
    endOwnSession(session)
    throw error
  }
}

/** Stops a run — the deliberate interrupted end: the session aborts (no further dispatch or marker write) and
 * the marker is cleared, so nothing auto-resumes and a new Run may start. */
export async function stop(): Promise<JsonObject> {
  const state = await readState()
  if (!state) throw new Error("Không có replay macro nào đang chạy")
  const session = sessionOf(state.runId)
  if (session) session.aborted = true
  await clearState()
  // A waiting-input session has no drive loop left to release its lease; a running loop releases in its finally.
  if (session && !session.driving) endOwnSession(session)
  return { stopped: true, runId: state.runId, macroId: state.macroId, stepIndex: state.stepIndex, phase: state.phase, total: state.total }
}

/** Dismiss a finished panel result without closing its replay tab; active or interrupted runs stay fail-safe. */
export async function dismiss(runId: string): Promise<JsonObject> {
  const state = await readState()
  if (!state || state.runId !== runId || (state.status !== "complete" && state.status !== "failed"))
    throw new Error("Chỉ có thể đóng kết quả replay đã kết thúc")
  const session = beginSession(state.runId, { lease: false })
  try {
    const current = await readState()
    if (!current || current.runId !== runId || (current.status !== "complete" && current.status !== "failed"))
      throw new Error("Kết quả replay đã thay đổi; hãy tải lại panel")
    await clearState()
    if (await readState()) throw new Error("Không xoá được kết quả replay")
    return { dismissed: true, runId }
  } finally {
    endOwnSession(session)
  }
}

/** The run's current shape for `macros.run progress`; `{ idle: true }` when nothing is running. */
export async function progress(): Promise<JsonObject> {
  const state = await readState()
  if (!state) return { idle: true }
  return {
    runId: state.runId,
    macroId: state.macroId,
    stepIndex: state.stepIndex,
    phase: state.phase,
    total: state.total,
    status: state.status,
    ...(state.tabId !== undefined ? { tabId: state.tabId } : {}),
    ...(state.reason !== undefined ? { reason: state.reason } : {}),
  }
}

/**
 * What the worker does when it wakes up and finds a marker: `before-dispatch` continues at that step (safe — it
 * never ran), `completed` continues at the next, `dispatch-uncertain` Interrupts (the step may have run), and
 * `waiting-input` keeps waiting for the panel's Continue. Terminal states are left for the user's Stop.
 */
export async function recover(): Promise<void> {
  const state = await readState()
  if (!state || (state.status !== "running" && state.status !== "waiting-input") || active) return
  // A redacted-input pause is still an active replay: hold both global and target-tab leases across worker restart.
  const session = beginSession(state.runId, { duringRecovery: true, tabId: state.tabId })
  if (state.status === "waiting-input") return
  try {
    const macro = await MacroStore.get(state.macroId)
    if (!macro) {
      await conclude(session, state, "interrupted", "Macro bị xoá trước khi replay hoàn tất")
      return
    }
    if (state.phase === "dispatch-uncertain") {
      await conclude(session, state, "interrupted", `Bước ${state.stepIndex + 1} đang thực hiện khi worker khởi động lại; bước có thể đã chạy`)
      return
    }

    let resumable = state
    if (state.phase === "before-dispatch" && state.stepIndex === 0) {
      // At step 0 no recorded step has run, so reopening startUrl cannot repeat an earlier side effect. A missing tab
      // later in the macro is deliberately NOT reconstructed: its DOM/page state may depend on already-completed steps.
      let tab = state.tabId === undefined ? undefined : await getTab(state.tabId)
      if (!tab) {
        try {
          tab = await chrome.tabs.create({ url: macro.startUrl, active: false })
        } catch (error) {
          await conclude(session, state, "interrupted", `Mất tab replay trước bước 1 và không mở lại được (${text(error)})`)
          return
        }
        if (tab.id === undefined) {
          await conclude(session, state, "interrupted", "The replay tab was lost before step 1 and the replacement tab has no id")
          return
        }
        const oldTabId = session.tabId
        if (oldTabId !== undefined) MacroActivity.releaseTab(oldTabId, "macro-replay")
        session.tabId = undefined // global replay lease blocks agent/lend while the replacement target is claimed
        try {
          MacroActivity.reserveTab(tab.id, "macro-replay")
        } catch (error) {
          await chrome.tabs.remove(tab.id).catch(() => undefined)
          throw error
        }
        session.tabId = tab.id
        resumable = { ...state, tabId: tab.id }
        if ((await persist(session, resumable)) !== true) {
          await conclude(session, state, "interrupted", `Không lưu được id tab thay thế (${lastStorageError}); chưa dispatch gì`)
          return
        }
      }
      const loaded = await waitForTabLoad(tab.id!, START_LOAD_TIMEOUT_MS)
      if (loaded !== "loaded") {
        await conclude(session, resumable, "interrupted", loaded === "closed" ? "The replacement replay tab was closed before step 1" : `The replacement replay tab did not load within ${START_LOAD_TIMEOUT_MS / 1000}s`)
        return
      }
    }
    void drive(resumable, macro, session)
  } catch (error) {
    endOwnSession(session)
    await persist(session, { ...state, status: "failed", reason: `Khôi phục thất bại: ${text(error)}` }).catch(() => undefined)
  }
}

// The worker entry point runs recover() explicitly inside its shared recovery sequence, before opening the
// MacroActivity gate. Keeping boot orchestration out of this module prevents replay and direct-recording markers
// from racing to claim the one global macro lease during ES-module import.
