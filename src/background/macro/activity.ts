export * as MacroActivity from "./activity"

// [browse-direct-recording] Shared macro activity coordinator (SPEC-2026-12-04). One global macro lease — either
// `direct-recording` or `macro-replay` — plus a per-tab owner lock, both judged synchronously: every caller that
// wants a reservation checks and takes it BEFORE its first await, so two racing starts (direct Start vs replay Run
// vs a toolbar lend) have exactly one winner and the loser gets a precise reason instead of a half-applied state.
//
// The worker also opens in `recovery-pending`: until the startup hydration (draft, session marker, replay marker,
// relay ownership) has finished, nothing may take a reservation — a fresh worker must not arm a capture on a stale
// guess. `duringRecovery` claims are only for the recovery paths themselves.

/** The two mutually exclusive global automations; a tab may only be owned by `direct-recording`. */
export type MacroActivityMode = "direct-recording" | "macro-replay"

let globalHolder: MacroActivityMode | undefined
// Pure unit consumers (for example the relay harness) do not represent a worker boot. index.ts opens the
// fail-closed gate synchronously before constructing the relay in the real extension worker.
let recovery = false
type TabOwner = "direct-recording" | "macro-replay" | "agent-command"
type TabLock = { owner: TabOwner; count: number }
const tabLocks = new Map<number, TabLock>()

/** The direct-recording target while a session is live (start accepted until stop/discard/interrupted), so the
 * toolbar badge, the lend guard and the agent-command guard all answer from one place. */
let directTarget: { tabId: number; sessionId: string } | undefined
let replayTargetTabId: number | undefined

export function beginRecovery(): void {
  recovery = true
}

/** Opens the gate once startup hydration (draft, marker, replay marker, relay ownership) has settled. */
export function finishRecovery(): void {
  recovery = false
}

export function isRecoveryPending(): boolean {
  return recovery
}

export function recoveryPendingReason(): string {
  return "Đang phục hồi phiên macro trước đó; đợi một lát rồi thử lại"
}

const GLOBAL_HELD_REASON: Record<MacroActivityMode, string> = {
  "direct-recording": "Đang ghi macro trực tiếp. Bấm Dừng trong Side Panel, hoặc xử lý bản ghi đang có trước.",
  "macro-replay": "Đang chạy lại một macro. Dừng replay trong Side Panel trước khi ghi.",
}

/**
 * Takes the global lease synchronously, before any await: throws with the user-facing reason when the recovery
 * gate is closed, another automation holds the lease, or this mode already holds it. Recovery paths pass
 * `duringRecovery` to skip the gate (they ARE the recovery) but never to override a live holder.
 */
export function reserveGlobal(mode: MacroActivityMode, options: { duringRecovery?: boolean } = {}): void {
  if (!options.duringRecovery && recovery) throw new Error(recoveryPendingReason())
  if (globalHolder && globalHolder !== mode) throw new Error(GLOBAL_HELD_REASON[globalHolder])
  if (globalHolder === mode) throw new Error(GLOBAL_HELD_REASON[mode])
  globalHolder = mode
}

/** Releases the global lease, only for its holder — a racing loser must not free the winner's lease. */
export function releaseGlobal(mode: MacroActivityMode): void {
  if (globalHolder === mode) globalHolder = undefined
}

export function globalHolderOf(): MacroActivityMode | undefined {
  return globalHolder
}

/** The reason a new direct Start is refused right now, or undefined when the gate is open. */
export function globalBlockedReason(): string | undefined {
  if (recovery) return recoveryPendingReason()
  if (globalHolder) return GLOBAL_HELD_REASON[globalHolder]
  return undefined
}

/** Takes the per-tab owner lock synchronously; one owner per tab. */
export function reserveTab(tabId: number, mode: MacroActivityMode): void {
  const owner: TabOwner = mode
  if (tabLocks.has(tabId)) {
    const current = tabLocks.get(tabId)!.owner
    const name = current === "direct-recording" ? "ghi macro" : current === "macro-replay" ? "replay macro" : "lệnh agent"
    throw new Error(`Tab này đang được dùng cho ${name}`)
  }
  tabLocks.set(tabId, { owner, count: 1 })
  if (mode === "macro-replay") replayTargetTabId = tabId
}

export function releaseTab(tabId: number, mode: MacroActivityMode): void {
  const lock = tabLocks.get(tabId)
  if (lock?.owner !== mode) return
  tabLocks.delete(tabId)
  if (mode === "macro-replay" && replayTargetTabId === tabId) replayTargetTabId = undefined
}

export function tabHolderOf(tabId: number): TabOwner | undefined {
  return tabLocks.get(tabId)?.owner
}

/** Reserves a tab for an agent command/lend synchronously before its first await. Concurrent agent commands share
 * the owner count; direct recording is exclusive against all of them. Returns a release callback or a reason. */
export function reserveAgentTab(tabId: number): { release: () => void } | { reason: string } {
  if (recovery) return { reason: recoveryPendingReason() }
  if (globalHolder === "direct-recording" && !directTarget)
    return { reason: "Browse đang chốt tab đích cho một bản ghi mới; thử lại sau một lát" }
  if (globalHolder === "macro-replay" && replayTargetTabId === undefined)
    return { reason: "Browse đang mở tab replay; thử lại sau một lát" }
  const current = tabLocks.get(tabId)
  if (current?.owner === "direct-recording") return { reason: "tab này đang được ghi macro trực tiếp" }
  if (current?.owner === "macro-replay") return { reason: "tab này đang chạy một macro replay" }
  if (current) current.count++
  else tabLocks.set(tabId, { owner: "agent-command", count: 1 })
  let released = false
  return {
    release() {
      if (released) return
      released = true
      const lock = tabLocks.get(tabId)
      if (lock?.owner !== "agent-command") return
      if (lock.count <= 1) tabLocks.delete(tabId)
      else lock.count--
    },
  }
}

/** Why agents (a debugger attach, any command) may not touch this tab right now, or undefined. */
export function tabBlockedReason(tabId: number): string | undefined {
  if (recovery) return recoveryPendingReason()
  if (globalHolder === "direct-recording" && !directTarget)
    return "Browse đang chốt tab đích cho một bản ghi mới; thử lại sau một lát"
  if (globalHolder === "macro-replay" && replayTargetTabId === undefined)
    return "Browse đang mở tab replay; thử lại sau một lát"
  const owner = tabLocks.get(tabId)?.owner
  if (owner === "direct-recording") return "tab này đang được ghi macro trực tiếp"
  if (owner === "macro-replay") return "tab này đang chạy một macro replay"
  return undefined
}

export function setDirectTarget(tabId: number, sessionId: string): void {
  directTarget = { tabId, sessionId }
}

export function clearDirectTarget(sessionId: string): void {
  if (directTarget?.sessionId === sessionId) directTarget = undefined
}

/** The live direct-recording target, if any (the toolbar's REC badge reads this). */
export function directRecordingTarget(): { tabId: number; sessionId: string } | undefined {
  return directTarget
}
