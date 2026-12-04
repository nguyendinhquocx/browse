// The extension side of the browse relay's protocol (version 3). The Rust relay
// (rust/crates/browse-relay/src/protocol.rs) runs agent sessions for the browse MCP server and CLI, and drives tabs
// through this extension. Checked for parity with Rust by scripts/release-check.ts.

type JsonPrimitive = string | number | boolean | null
type JsonValue = JsonPrimitive | JsonValue[] | { readonly [key: string]: JsonValue }
export type JsonObject = { readonly [key: string]: JsonValue }

/** Used by the extension worker, the relay handshake and the public /version probe. */
export const extensionProtocolVersion = 3
/** The extension can keep a released agent tab open and tracked for idle cleanup (`debugger.detach` release). */
export const extensionCapabilityTabRelease = "tab-release"
/** The extension places a new tab by `newWindow`, `beside` and `follow`, and answers `tabs.windows`. */
export const extensionCapabilityTabWindows = "tab-windows"
/** The extension can hold a tab past its own idle cleanup (`tabs.keepOpen`, `keepOpen` on `tabs.create`). */
export const extensionCapabilityKeepOpen = "keep-open"
/** [browse-macro] The extension stores and replays macros (`macros.save/list/get/delete/status`, `macros.run`).
 * Rust must grow `CAPABILITY_MACROS` and a `PROTOCOL_PARITY` entry when the relay's `macros` tool lands (T3). */
export const extensionCapabilityMacros = "macros"

export const unpackedExtensionId = "afeafocngkodbmaipcngoamamfmekgfo"
export const unpackedReloadAdvice = "Reload browse on your browser's extensions page (↻)."
// A close reason, not an RPC. Older workers just see extension-older; newer workers verify the build locally.
export const checkoutReloadPrefix = "Extension protocol incompatible: extension-older; reload "

/** The relay's default port (rust/crates/browse-relay/src/protocol.rs DEFAULT_PORT). */
export const defaultRelayPort = 19988

/**
 * The ports an unpinned relay falls back to when another program holds 19988, in the order it tries them. Must match
 * rust/crates/browse-relay/src/protocol.rs FALLBACK_PORTS (19989 is Browser Control's, so it is skipped there and here).
 */
export const relayFallbackPorts = [19990, 19991, 19992, 19993, 19994, 19995, 19996, 19997] as const

/** Every port a browse relay can listen on, in the order the extension dials and scans them. */
export const relayPorts: readonly number[] = [defaultRelayPort, ...relayFallbackPorts]

/** A port that can be a browse relay's: the default or a fallback. Anything else is ignored as a pairing hint. */
export const relayPortHint = (value: unknown): number | undefined =>
  typeof value === "number" && relayPorts.includes(value) ? value : undefined

/**
 * Chrome's minimum alarm period. A disconnected extension's MV3 worker sleeps until this alarm fires, so the
 * relay waits at least this long for the extension to reconnect.
 */
export const extensionReconnectAlarmPeriodMs = 30_000

export type PageStatus = {
  readonly state: "attached" | "running" | "waiting"
  readonly owner: "session" | "user"
  readonly sessionId?: string
  readonly readOnly?: boolean
  readonly message?: string
  readonly handoffId?: string
  /** The tab is being recorded: nothing may be drawn in the page, so a handoff notifies instead of showing a card. */
  readonly recording?: boolean
}

const commandMethods = [
  "ping",
  "debugger.attach",
  "debugger.detach",
  "debugger.sendCommand",
  "tabs.create",
  "tabs.remove",
  "tabs.keepOpen",
  "tabs.windows",
  "tabs.group",
  "tabs.ungroup",
  "action.setAttached",
  "action.setBadge",
  "pageStatus.set",
  "pageStatus.clear",
  "runtime.reload",
  "tabs.cleanup",
  "update.notice",
  "relay.settings",
  "settings.get",
  "settings.set",
  // [browse-macro] The relay's macros tool (T3) drives the extension's macro store through these. `macros.run`
  // reports replay progress inside the extension today; the real state machine is Task 4.
  "macros.save",
  "macros.list",
  "macros.get",
  "macros.delete",
  "macros.status",
  "macros.run",
] as const

export type ExtensionCommand = {
  readonly id: number
  readonly method: (typeof commandMethods)[number]
  readonly params?: JsonObject
}

export function parseExtensionCommand(input: string | unknown): ExtensionCommand {
  const parsed: unknown = typeof input === "string" ? JSON.parse(input) : input
  if (
    !isJsonObject(parsed) ||
    typeof parsed.id !== "number" ||
    typeof parsed.method !== "string" ||
    !(commandMethods as readonly string[]).includes(parsed.method) ||
    (parsed.params !== undefined && !isJsonObject(parsed.params))
  )
    throw new Error("Invalid extension command")
  return parsed as ExtensionCommand
}

export function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

// [browse-macro] Macro record & replay (SPEC-2026-12-02). Validate stored steps before accepting them.

/** Bumped when a MacroStep field changes meaning; macros stored under an older version are refused. */
export const macroSchemaVersion = 1

/** A stable way to find the element again at replay. Snapshot refs are resolved to these at record time. */
export type MacroSelector = { readonly type: "css" | "text" | "role"; readonly value: string }

// Arrays are mutable (not `readonly`) so a macro is structurally a JsonObject and can be an RPC result as it is.
export type MacroStep =
  | { readonly kind: "click"; readonly selectorCandidates: MacroSelector[]; readonly frame: "main" }
  | {
      readonly kind: "fill"
      readonly selectorCandidates: MacroSelector[]
      readonly value: string
      readonly redacted?: boolean
      readonly frame: "main"
    }
  | { readonly kind: "check"; readonly selectorCandidates: MacroSelector[]; readonly checked: boolean; readonly frame: "main" }
  | { readonly kind: "select"; readonly selectorCandidates: MacroSelector[]; readonly value: string; readonly frame: "main" }
  | { readonly kind: "press"; readonly key: string; readonly frame: "main" }
  // Mapping T2 (mapping.md) chốt: discriminator `kind:"wait"`, điều kiện nằm ở field `condition` — khớp Rust MacrosTool serialization.
  | { readonly kind: "wait"; readonly condition: "url" | "selector"; readonly value: string; readonly timeoutMs: number; readonly frame: "main" }
  | { readonly kind: "navigation"; readonly mode: "goto" | "assert"; readonly url: string; readonly frame: "main" }
  // A recorded action replay can't represent (an iframe step, an eval with side effects): the macro keeps the
  // step marked and carries `incomplete` so replay fails loudly instead of skipping it silently.
  | { readonly kind: "unsupported"; readonly reason: string; readonly frame: "main" }

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

function validateMacroStep(value: unknown, index: number): asserts value is JsonObject {
  const fail = (field: string): never => { throw new Error(`Invalid macro: steps[${index}].${field}`) }
  if (!isJsonObject(value)) return fail("object")
  if (typeof value.kind !== "string" || !["click", "fill", "check", "select", "press", "wait", "navigation", "unsupported"].includes(value.kind))
    return fail(`kind (${String(value.kind)})`)
  if (value.frame !== "main") return fail("frame (main required)")
  const selectors = () => {
    if (!Array.isArray(value.selectorCandidates) || value.selectorCandidates.length === 0)
      return fail("selectorCandidates")
    let seenCss = false
    for (const candidate of value.selectorCandidates) {
      if (!isJsonObject(candidate) || !["css", "role", "text"].includes(candidate.type as string) || typeof candidate.value !== "string")
        return fail("selectorCandidates")
      if (candidate.type === "role" && seenCss) return fail("selectorCandidates (role must precede css)")
      if (candidate.type === "css") seenCss = true
    }
  }
  switch (value.kind) {
    case "click": selectors(); break
    case "fill":
      selectors()
      if (typeof value.value !== "string") return fail("value")
      if (value.redacted !== undefined && typeof value.redacted !== "boolean") return fail("redacted")
      if (value.redacted === true && value.value !== "") return fail("redacted value must be empty")
      break
    case "check":
      selectors()
      if (typeof value.checked !== "boolean") return fail("checked")
      break
    case "select":
      selectors()
      if (typeof value.value !== "string") return fail("value")
      break
    case "press":
      if (typeof value.key !== "string") return fail("key")
      if (value.count !== undefined && value.count !== 1) return fail("count (only one key press)")
      break
    case "wait":
      if (value.condition !== "url" && value.condition !== "selector") return fail("condition")
      if (typeof value.value !== "string") return fail("value")
      if (typeof value.timeoutMs !== "number" || !Number.isFinite(value.timeoutMs)) return fail("timeoutMs")
      break
    case "navigation":
      if (value.mode !== "goto" && value.mode !== "assert") return fail("mode")
      if (!isHttpUrl(value.url)) return fail("url (http/https required)")
      break
    case "unsupported":
      if (typeof value.reason !== "string") return fail("reason")
      break
    default: return fail(`kind (${String(value.kind)})`)
  }
}

/** Validates one recorded step in isolation (the direct-recording worker checks every capture before appending);
 * throws with the field that failed. */
export function macroStepFromJson(value: unknown): MacroStep {
  if (!isJsonObject(value)) throw new Error("Invalid macro step: not an object")
  validateMacroStep(value, 0)
  return value as unknown as MacroStep
}

export type MacroRecord = {
  readonly schemaVersion: typeof macroSchemaVersion
  readonly id: string
  readonly name: string
  readonly createdAt: number
  readonly startUrl: string
  readonly steps: MacroStep[]
  readonly incomplete?: { readonly reasons: string[] }
}

/** Validate the envelope and every recorded step before accepting a macro for storage. */
export function macroFromJson(value: unknown): MacroRecord {
  if (!isJsonObject(value)) throw new Error("Invalid macro: not an object")
  if (value.schemaVersion !== macroSchemaVersion)
    throw new Error(`Invalid macro: schemaVersion must be ${macroSchemaVersion}`)
  if (typeof value.id !== "string" || !value.id) throw new Error("Invalid macro: id")
  if (typeof value.name !== "string") throw new Error("Invalid macro: name")
  // Rust's macros tool currently sends RFC 3339 UTC (`now_iso`); normalize that wire form to the extension's
  // canonical epoch-millisecond number. Keep accepting numeric exports from the manager and older builds.
  const createdAt = (() => {
    if (typeof value.createdAt === "number") return Number.isFinite(value.createdAt) ? value.createdAt : undefined
    if (typeof value.createdAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.createdAt)) return undefined
    const parsed = Date.parse(value.createdAt)
    return Number.isFinite(parsed) && new Date(parsed).toISOString() === value.createdAt ? parsed : undefined
  })()
  if (createdAt === undefined) throw new Error("Invalid macro: createdAt (expected epoch milliseconds or RFC 3339 UTC)")
  if (!isHttpUrl(value.startUrl)) throw new Error("Invalid macro: startUrl (http/https required)")
  if (!Array.isArray(value.steps)) throw new Error("Invalid macro: steps")
  value.steps.forEach(validateMacroStep)
  let incomplete: MacroRecord["incomplete"]
  if (value.incomplete !== undefined) {
    if (
      !isJsonObject(value.incomplete) ||
      !Array.isArray(value.incomplete.reasons) ||
      value.incomplete.reasons.some((reason) => typeof reason !== "string")
    )
      throw new Error("Invalid macro: incomplete")
    incomplete = { reasons: value.incomplete.reasons as unknown as string[] }
  }
  if (value.steps.some((step) => isJsonObject(step) && step.kind === "unsupported") && !incomplete)
    throw new Error("Invalid macro: unsupported steps require incomplete")
  return {
    schemaVersion: macroSchemaVersion,
    id: value.id,
    name: value.name,
    createdAt,
    startUrl: value.startUrl,
    steps: value.steps as unknown as MacroStep[],
    ...(incomplete ? { incomplete } : {}),
  }
}

/** What a record session is doing right now, as the relay reports it (`macros.status`, macros.rs `status_for_store`):
 * `active` while capturing, `stopped` after record-off, `disconnected` while the target browser is offline, `lost`
 * after a relay restart (or when it has never seen a session — compare identities before showing that), and
 * `unknown` is what the extension answers on its own while no live answer is available. */
export type MacroRecordStatus = {
  readonly state: "active" | "lost" | "stopped" | "disconnected" | "unknown"
  readonly relayInstanceId?: string
  readonly sessionId?: string
  readonly stepCount: number
}

const RECORD_STATES = new Set(["active", "lost", "stopped", "disconnected", "unknown"])

export function macroRecordStatusFromJson(value: unknown): MacroRecordStatus | undefined {
  if (!isJsonObject(value)) return undefined
  const state = value.state
  if (typeof value.stepCount !== "number" || typeof state !== "string" || !RECORD_STATES.has(state)) return undefined
  return {
    state: state as MacroRecordStatus["state"],
    stepCount: value.stepCount,
    ...(typeof value.relayInstanceId === "string" ? { relayInstanceId: value.relayInstanceId } : {}),
    ...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
  }
}

/** Replay lifecycle the extension reports internally (`macros.run`), driven by the run state machine (Task 4):
 * `continue` confirms a waiting-input step — the user typed the redacted value on the replay tab themselves. */
export type MacroRunAction = "start" | "continue" | "progress" | "stop"

export function macroRunActionFromJson(params: JsonObject | undefined): MacroRunAction {
  const action = params?.action
  if (action === "start" || action === "continue" || action === "progress" || action === "stop") return action
  throw new Error("Invalid macros.run action (start, continue, progress or stop)")
}

/** Whether `current` satisfies a recorded navigation: the exact URL, or a page under it (prefix), which is what a
 * redirect recorded as `assert` (or a `wait url` condition) has to land on. */
export function macroUrlMatches(current: string, expected: string): boolean {
  return current === expected || current.startsWith(expected)
}

export function pageStatusFromJson(value: unknown): PageStatus | undefined {
  if (!isJsonObject(value)) return undefined
  const state = value.state
  const owner = value.owner
  if ((state !== "attached" && state !== "running" && state !== "waiting") || (owner !== "session" && owner !== "user"))
    return undefined
  const message = value.message
  const handoffId = value.handoffId
  if (state === "waiting" && (typeof message !== "string" || typeof handoffId !== "string")) return undefined
  return {
    state,
    owner,
    ...(typeof value.sessionId === "string" ? { sessionId: value.sessionId } : {}),
    ...(value.readOnly === true ? { readOnly: true } : {}),
    ...(typeof message === "string" ? { message } : {}),
    ...(typeof handoffId === "string" ? { handoffId } : {}),
    ...(value.recording === true ? { recording: true } : {}),
  }
}
