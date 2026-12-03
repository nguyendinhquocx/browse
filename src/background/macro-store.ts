export * as MacroStore from "./macro-store"
import { macroFromJson, macroRecordStatusFromJson, type MacroRecord, type MacroRecordStatus } from "../agent-relay/protocol"
import { text } from "./agent-relay/wire"

// [browse-macro] The macro record store (SPEC-2026-12-02, Task 1a). Every macro lives in one chrome.storage.local
// value under `macroStore`, so a save is one atomic write. All mutations run through a single queue: two RPCs
// arriving together (a save and a delete, or two saves) apply one after another instead of racing
// read-modify-write and losing one of them. Caps from the spec: 100 macros, 1 MB serialized — exceeding either
// fails that one mutation with a plain message and leaves the store as it was.

const MACRO_STORE_KEY = "macroStore"
/** The record-session identity this extension last heard about, kept to tell a reconnect "active" from "lost". */
const MACRO_RECORD_STATUS_KEY = "macroRecordStatus"

export const MAX_MACROS = 100
export const MAX_STORE_BYTES = 1_048_576

type Stored = { readonly version: 1; readonly macros: readonly MacroRecord[] }

function isStored(value: unknown): value is Stored {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { version?: unknown }).version === 1 &&
    Array.isArray((value as { macros?: unknown }).macros)
  )
}

const emptyStore = (): Stored => ({ version: 1, macros: [] })

async function readStore(): Promise<Stored> {
  const stored = (await chrome.storage.local.get(MACRO_STORE_KEY))[MACRO_STORE_KEY]
  // A value from an older or broken build reads as empty rather than failing every macro call.
  return isStored(stored) ? stored : emptyStore()
}

function bytesOf(store: Stored) {
  return new TextEncoder().encode(JSON.stringify(store)).byteLength
}

/** Newest first (createdAt desc, ties broken by id) — the order the manager and `macros.list` show. */
const sorted = (macros: readonly MacroRecord[]): MacroRecord[] =>
  [...macros].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

/** Refuses a mutation that would break a cap; the caller then writes nothing, so the store stays as it was. */
function checked(next: Stored): Stored {
  if (next.macros.length > MAX_MACROS) throw new Error(`Macro store is full (${MAX_MACROS} macros); delete one first`)
  const bytes = bytesOf(next)
  if (bytes > MAX_STORE_BYTES)
    throw new Error(
      `Macro store would exceed its 1 MB budget (${Math.ceil(bytes / 1024)} KB); shorten the macro or delete others`,
    )
  return next
}

async function writeStore(next: Stored) {
  try {
    await chrome.storage.local.set({ [MACRO_STORE_KEY]: next })
  } catch (error) {
    // Chrome's own quota (or a corrupted write) says why it failed, in one place callers can recognize.
    throw new Error(`Failed to write the macro store: ${text(error)}`)
  }
}

/** Every mutation waits for the previous one, settled or failed, before it reads and writes. */
let mutations: Promise<unknown> = Promise.resolve()
function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const run = mutations.then(work, work)
  mutations = run.catch(() => undefined)
  return run
}

/** Adds the macro (replacing one with the same id), or rejects when a cap or the shape refuses it. */
export async function save(macro: unknown): Promise<MacroRecord> {
  const record = macroFromJson(macro)
  return enqueue(async () => {
    const store = await readStore()
    const rest = store.macros.filter((existing) => existing.id !== record.id)
    const next = checked({ version: 1, macros: sorted([...rest, record]) })
    await writeStore(next)
    return record
  })
}

/** Imports every macro or none: ids are checked against the batch and the live store, and the caps against the
 * merged store, all inside one mutation — a mid-import failure writes nothing, so a retry can't hit duplicates. */
export async function saveAll(macros: unknown[]): Promise<number> {
  const records = macros.map((macro) => macroFromJson(macro))
  return enqueue(async () => {
    const store = await readStore()
    const batchIds = new Set<string>()
    for (const record of records) {
      if (batchIds.has(record.id)) throw new Error(`Duplicate macro id in the import batch: ${record.id}`)
      batchIds.add(record.id)
    }
    const liveIds = new Set(store.macros.map((existing) => existing.id))
    for (const id of batchIds)
      if (liveIds.has(id)) throw new Error(`Duplicate macro id: ${id}. Delete or rename the existing macro before importing.`)
    const kept = store.macros.filter((existing) => !batchIds.has(existing.id))
    const next = checked({ version: 1, macros: sorted([...kept, ...records]) })
    await writeStore(next)
    return records.length
  })
}

/** Replaces one step against the latest record, inside the queue — a draft saved while the macro was deleted or
 * edited elsewhere refuses instead of restoring a stale snapshot over newer data. */
export async function updateStep(macroId: string, stepIndex: number, step: unknown): Promise<MacroRecord> {
  return enqueue(async () => {
    const store = await readStore()
    const current = store.macros.find((existing) => existing.id === macroId)
    if (!current) throw new Error("This macro was deleted while you were editing. Reload the manager page.")
    if (stepIndex < 0 || stepIndex >= current.steps.length) throw new Error(`Step ${stepIndex + 1} no longer exists in this macro`)
    const steps = current.steps.slice()
    steps[stepIndex] = step as (typeof current.steps)[number]
    const record = macroFromJson({ ...current, steps })
    const next = checked({ version: 1, macros: sorted(store.macros.map((existing) => (existing.id === macroId ? record : existing))) })
    await writeStore(next)
    return record
  })
}

/** Every macro, newest first. */
export async function list(): Promise<MacroRecord[]> {
  return [...(await readStore()).macros].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export async function get(id: string): Promise<MacroRecord | undefined> {
  return (await readStore()).macros.find((macro) => macro.id === id)
}

export function remove(id: string): Promise<void> {
  return enqueue(async () => {
    const store = await readStore()
    if (!store.macros.some((macro) => macro.id === id)) throw new Error(`Macro not found: ${id}`)
    await writeStore({ version: 1, macros: store.macros.filter((macro) => macro.id !== id) })
  })
}

/** Remembers what a record session was doing, so a reconnect can be compared against it (`macros.status`). */
export async function noteRecordStatus(status: MacroRecordStatus) {
  await chrome.storage.local.set({ [MACRO_RECORD_STATUS_KEY]: status })
}

/** The last remembered record status; before the relay reports one (T3), unknown and empty. */
export async function readRecordStatus(): Promise<MacroRecordStatus> {
  const stored = (await chrome.storage.local.get(MACRO_RECORD_STATUS_KEY))[MACRO_RECORD_STATUS_KEY]
  return macroRecordStatusFromJson(stored) ?? { state: "unknown", stepCount: 0 }
}

/**
 * Reconnect protocol skeleton (the live query over the WebSocket link is wired in T3): a status from the relay
 * instance and session this extension recorded with is still "active"; any other identity — a restarted relay —
 * means the recording is "lost". Without a remembered identity there is nothing to compare, so "unknown".
 */
export function recordState(expected: MacroRecordStatus, current: MacroRecordStatus): MacroRecordStatus["state"] {
  if (current.state === "unknown") return "unknown"
  if (current.state === "active" || current.state === "stopped" || current.state === "disconnected") return current.state
  // The relay reports `lost` both when it has never recorded and when it restarted after a known recording.
  // Only the latter is user-visible as lost; a previously stopped session stays stopped across a relay restart.
  if (expected.state === "lost") return "lost"
  if (expected.state === "stopped") return "stopped"
  if (expected.state !== "active" && expected.state !== "disconnected") return "unknown"
  if (!expected.relayInstanceId || !expected.sessionId) return "unknown"
  const sameSession = expected.relayInstanceId === current.relayInstanceId && expected.sessionId === current.sessionId
  return sameSession ? "unknown" : "lost"
}
