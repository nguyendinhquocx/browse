import { afterAll, describe, expect, test } from "bun:test"
import { installChrome } from "./chrome-stub"
import {
  extensionCapabilityMacros,
  macroFromJson,
  macroRecordStatusFromJson,
  macroRunActionFromJson,
  macroSchemaVersion,
  parseExtensionCommand,
} from "../src/agent-relay/protocol"
import { MacroStore } from "../src/background/macro-store"

// Task 1a (SPEC-2026-12-02): the macro store's CRUD, caps and mutation queue, and the new RPC methods' parse
// skeletons. Storage is the shared chrome-stub's in-memory chrome.storage.local; a test-local patch makes set()
// fail like Chrome's quota does.

const stub = installChrome()

let next = 0
/** A valid macro, unique per call, with one click step (placeholder shape: per-kind fields are T1b). */
const macro = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: macroSchemaVersion,
  id: `macro-${++next}`,
  name: `Macro ${next}`,
  createdAt: 1_700_000_000_000 + next,
  startUrl: "https://example.com/",
  steps: [{ kind: "click", selectorCandidates: [{ type: "css", value: "#submit" }], frame: "main" }],
  ...overrides,
})

/** chrome.storage.local.set with an in-flight count, so tests can see the mutation queue serialize writes. */
let inFlight = 0
let maxInFlight = 0
let failNextSet: Error | undefined
const local = stub.chrome.storage.local as Record<string, unknown>
const realSet = local.set as (items: Record<string, unknown>) => Promise<void>
local.set = async (items: Record<string, unknown>) => {
  if (failNextSet) {
    const error = failNextSet
    failNextSet = undefined
    throw error
  }
  inFlight++
  maxInFlight = Math.max(maxInFlight, inFlight)
  try {
    await realSet(items)
  } finally {
    inFlight--
  }
}
afterAll(() => {
  local.set = realSet
})

const reset = async () => {
  await stub.chrome.storage.local.remove(["macroStore", "macroRecordStatus"])
}

describe("macro store CRUD", () => {
  test("save, list, get round-trip a macro with its incomplete flag", async () => {
    await reset()
    const saved = await MacroStore.save(
      macro({ incomplete: { reasons: ["eval may have side effects"] } }),
    )
    expect(await MacroStore.get(saved.id)).toEqual(saved)
    expect((await MacroStore.list()).map((entry) => entry.id)).toEqual([saved.id])
    expect((await MacroStore.get(saved.id))?.incomplete).toEqual({ reasons: ["eval may have side effects"] })
  })

  test("list is newest first, ties broken by id", async () => {
    await reset()
    const older = macro({ createdAt: 1_000 })
    const newer = macro({ createdAt: 2_000 })
    const tieA = macro({ createdAt: 1_500, id: "aaa" })
    const tieB = macro({ createdAt: 1_500, id: "bbb" })
    await MacroStore.save(newer)
    await MacroStore.save(older)
    await MacroStore.save(tieB)
    await MacroStore.save(tieA)
    expect((await MacroStore.list()).map((entry) => entry.id)).toEqual([newer.id, tieA.id, tieB.id, older.id])
  })

  test("saving the same id replaces the macro instead of duplicating it", async () => {
    await reset()
    const first = await MacroStore.save(macro())
    const updated = await MacroStore.save({ ...first, name: "Renamed" })
    expect(updated.name).toBe("Renamed")
    expect((await MacroStore.list()).length).toBe(1)
    expect((await MacroStore.get(first.id))?.name).toBe("Renamed")
  })

  test("delete removes the macro; deleting or getting a missing one fails plainly", async () => {
    await reset()
    const saved = await MacroStore.save(macro())
    await MacroStore.remove(saved.id)
    expect(await MacroStore.get(saved.id)).toBeUndefined()
    expect((await MacroStore.list()).length).toBe(0)
    expect(MacroStore.remove(saved.id)).rejects.toThrow(`Macro not found: ${saved.id}`)
    expect(MacroStore.get("nope")).resolves.toBeUndefined()
  })

  test("Rust RFC 3339 timestamps normalize to epoch milliseconds; numeric exports stay compatible", async () => {
    await reset()
    const iso = "2026-12-03T04:53:48.898Z"
    const savedIso = await MacroStore.save(macro({ createdAt: iso }))
    expect(savedIso.createdAt).toBe(Date.parse(iso))
    expect(typeof savedIso.createdAt).toBe("number")
    const numeric = 1_700_000_000_123
    expect((await MacroStore.save(macro({ createdAt: numeric }))).createdAt).toBe(numeric)
    await expect(MacroStore.save(macro({ createdAt: "2026-02-30T04:53:48.898Z" }))).rejects.toThrow("createdAt")
    await expect(MacroStore.save(macro({ createdAt: Number.POSITIVE_INFINITY }))).rejects.toThrow("createdAt")
  })

  test("a malformed macro is refused with the reason", async () => {
    await reset()
    expect(MacroStore.save({ ...macro(), schemaVersion: 99 })).rejects.toThrow("schemaVersion")
    expect(MacroStore.save({ ...macro(), steps: [{ kind: "teleport" }] })).rejects.toThrow("steps")
    expect(MacroStore.save({ ...macro(), id: "" })).rejects.toThrow("id")
    expect(MacroStore.save(macro({ incomplete: { reasons: [42] } }))).rejects.toThrow("incomplete")
  })
})

describe("per-kind macro validation", () => {
  const selectorCandidates = [{ type: "role", value: 'role=button[name="Save"]' }, { type: "css", value: "#save" }]
  const frame = "main"
  test("all supported step kinds and incomplete diagnostics survive storage", async () => {
    await reset()
    const steps = [
      { kind: "click", selectorCandidates, frame },
      { kind: "fill", selectorCandidates, value: "", redacted: true, frame },
      { kind: "fill", selectorCandidates, value: "hello", frame },
      { kind: "check", selectorCandidates, checked: false, frame },
      { kind: "select", selectorCandidates, value: "one", frame },
      { kind: "press", key: "Enter", frame },
      { kind: "wait", condition: "url", value: "/done", timeoutMs: 3000, frame },
      { kind: "wait", condition: "selector", value: "#done", timeoutMs: 0, frame },
      { kind: "navigation", mode: "goto", url: "https://example.com/", frame },
      { kind: "navigation", mode: "assert", url: "http://example.com/done", frame },
      { kind: "unsupported", reason: "iframe", frame },
    ]
    const saved = await MacroStore.save(macro({ steps, incomplete: { reasons: ["iframe"] } }))
    expect((await MacroStore.get(saved.id))?.steps as unknown).toEqual(steps)
    expect(saved.incomplete).toEqual({ reasons: ["iframe"] })
  })
  test("rejects invalid field shapes and does not write them", async () => {
    await reset()
    const invalid = [
      [{ kind: "click", selectorCandidates: [{ type: "xpath", value: "//a" }], frame }, "selectorCandidates"],
      [{ kind: "click", selectorCandidates: [...selectorCandidates].reverse(), frame }, "role must precede css"],
      [{ kind: "click", selectorCandidates: [], frame }, "selectorCandidates"],
      [{ kind: "click", selectorCandidates, frame: "iframe" }, "frame"],
      [{ kind: "fill", selectorCandidates, value: "secret", redacted: true, frame }, "redacted value"],
      [{ kind: "fill", selectorCandidates, value: "", redacted: "true", frame }, "redacted"],
      [{ kind: "check", selectorCandidates, checked: "true", frame }, "checked"],
      [{ kind: "select", selectorCandidates, value: ["a", "b"], frame }, "value"],
      [{ kind: "press", key: ["A", "B"], frame }, "key"],
      [{ kind: "press", key: "A", count: 2, frame }, "count"],
      [{ kind: "wait", condition: "time", value: "x", timeoutMs: 1, frame }, "condition"],
      [{ kind: "wait", condition: "url", value: "x", frame }, "timeoutMs"],
      [{ kind: "navigation", mode: "goto", url: "javascript:alert(1)", frame }, "url"],
      [{ kind: "navigation", mode: "jump", url: "https://example.com", frame }, "mode"],
      [{ kind: "unsupported", reason: "iframe", frame }, "incomplete"],
      [{ kind: "teleport", frame }, "kind (teleport)"],
    ] as const
    for (const [step, message] of invalid) {
      await expect(MacroStore.save(macro({ steps: [step] }))).rejects.toThrow(message)
    }
    for (const startUrl of ["", "javascript:alert(1)", "not a url"]) {
      await expect(MacroStore.save(macro({ startUrl }))).rejects.toThrow("startUrl")
    }
    await expect(MacroStore.save(macro({ schemaVersion: 2 }))).rejects.toThrow("schemaVersion")
    expect(await MacroStore.list()).toEqual([])
  })
})

describe("macro store caps", () => {
  test("the 101st macro is refused; deleting one makes room again", async () => {
    await reset()
    for (let i = 0; i < 100; i++) await MacroStore.save(macro())
    expect((await MacroStore.list()).length).toBe(100)
    const extra = macro()
    expect(MacroStore.save(extra)).rejects.toThrow("Macro store is full (100 macros)")
    expect(await MacroStore.get(extra.id)).toBeUndefined()
    const oldest = (await MacroStore.list()).at(-1)!
    await MacroStore.remove(oldest.id)
    await MacroStore.save(extra)
    expect((await MacroStore.list()).length).toBe(100)
    expect(await MacroStore.get(extra.id)).toBeDefined()
  })

  test("a macro pushing the store over 1 MB is refused and the store keeps its old contents", async () => {
    await reset()
    const kept = await MacroStore.save(macro())
    const huge = macro({ steps: [{ kind: "fill", selectorCandidates: [{ type: "css", value: "#f" }], value: "x".repeat(1_100_000), frame: "main" }] })
    expect(MacroStore.save(huge)).rejects.toThrow("1 MB budget")
    expect((await MacroStore.list()).map((entry) => entry.id)).toEqual([kept.id])
  })

  test("a failing storage write names itself and leaves the previous store readable", async () => {
    await reset()
    const kept = await MacroStore.save(macro())
    failNextSet = new Error("QUOTA_BYTES quota exceeded")
    expect(MacroStore.save(macro())).rejects.toThrow("Failed to write the macro store: QUOTA_BYTES quota exceeded")
    expect((await MacroStore.list()).map((entry) => entry.id)).toEqual([kept.id])
  })
})

describe("mutation queue", () => {
  test("concurrent saves all land, one write at a time", async () => {
    await reset()
    maxInFlight = 0
    const saved = await Promise.all([MacroStore.save(macro()), MacroStore.save(macro()), MacroStore.save(macro()), MacroStore.save(macro()), MacroStore.save(macro())])
    expect(maxInFlight).toBe(1)
    expect((await MacroStore.list()).map((entry) => entry.id).sort()).toEqual(saved.map((entry) => entry.id).sort())
  })

  test("a concurrent save and delete both apply, in queue order, ending consistent", async () => {
    await reset()
    const doomed = await MacroStore.save(macro())
    maxInFlight = 0
    // Fired together: the delete must not read the store before the save has written, and both must land.
    await Promise.all([MacroStore.save(macro()), MacroStore.remove(doomed.id)])
    expect(maxInFlight).toBe(1)
    const left = await MacroStore.list()
    expect(left.length).toBe(1)
    expect(left.some((entry) => entry.id === doomed.id)).toBe(false)
  })
})

describe("macros.* parse skeleton", () => {
  test("the new methods parse as extension commands", () => {
    const newMethods = ["macros.save", "macros.list", "macros.get", "macros.delete", "macros.status", "macros.run"] as const
    for (const method of newMethods) {
      expect(parseExtensionCommand({ id: 1, method, params: {} }).method).toBe(method)
    }
    expect(parseExtensionCommand({ id: 2, method: "settings.get" }).method).toBe("settings.get")
    const unknownMethod: unknown = { id: 3, method: "macros.nope" }
    expect(() => parseExtensionCommand(unknownMethod)).toThrow("Invalid extension command")
  })

  test("macroFromJson accepts the placeholder shape and rejects broken envelopes", () => {
    const record = macroFromJson(macro())
    expect(record.id).toBe(`macro-${next}`)
    expect(record.steps[0]).toEqual({ kind: "click", selectorCandidates: [{ type: "css", value: "#submit" }], frame: "main" })
    expect(macroFromJson(macro({ steps: [] })).steps).toEqual([])
    expect(() => macroFromJson("macro")).toThrow("not an object")
    expect(() => macroFromJson(macro({ steps: "three" }))).toThrow("steps")
    expect(() => macroFromJson(macro({ steps: [{ selectorCandidates: [] }] }))).toThrow("steps")
    expect(() => macroFromJson(macro({ schemaVersion: 2 }))).toThrow("schemaVersion must be 1")
  })

  test("macros.run actions parse; anything else is refused", () => {
    expect(macroRunActionFromJson({ action: "start" })).toBe("start")
    expect(macroRunActionFromJson({ action: "continue" })).toBe("continue")
    expect(macroRunActionFromJson({ action: "progress" })).toBe("progress")
    expect(macroRunActionFromJson({ action: "stop" })).toBe("stop")
    expect(() => macroRunActionFromJson({ action: "rewind" })).toThrow("Invalid macros.run action")
    expect(() => macroRunActionFromJson(undefined)).toThrow("Invalid macros.run action")
  })

  test("the handshake advertises the macros capability", () => {
    expect(extensionCapabilityMacros).toBe("macros")
  })
})

describe("record status (macros.status skeleton)", () => {
  test("before any status arrives, the extension answers unknown and empty", async () => {
    await reset()
    expect(await MacroStore.readRecordStatus()).toEqual({ state: "unknown", stepCount: 0 })
  })

  test("a reported status is remembered and parsed back", async () => {
    await reset()
    const status = macroRecordStatusFromJson({ relayInstanceId: "relay-1", sessionId: "ses-1", state: "active", stepCount: 7 })
    if (!status) throw new Error("the sample status did not parse")
    await MacroStore.noteRecordStatus(status)
    expect(await MacroStore.readRecordStatus()).toEqual(status)
    expect(macroRecordStatusFromJson({ state: "lost", stepCount: 0 })).toEqual({ state: "lost", stepCount: 0 })
    expect(macroRecordStatusFromJson({ state: "active", stepCount: 0, relayInstanceId: "r", sessionId: "s" })).toEqual({
      state: "active",
      stepCount: 0,
      relayInstanceId: "r",
      sessionId: "s",
    })
    expect(macroRecordStatusFromJson({ state: "busy", stepCount: 0 })).toBeUndefined()
    expect(macroRecordStatusFromJson({ state: "active" })).toBeUndefined()
    expect(macroRecordStatusFromJson("active")).toBeUndefined()
  })

  test("the reconnect comparison requires a known identity before reporting lost", async () => {
    const expected = { state: "active" as const, relayInstanceId: "relay-1", sessionId: "ses-1", stepCount: 3 }
    expect(MacroStore.recordState(expected, { state: "active", relayInstanceId: "relay-1", sessionId: "ses-1", stepCount: 9 })).toBe("active")
    expect(MacroStore.recordState({ state: "unknown", stepCount: 0 }, { state: "active", relayInstanceId: "relay-1", sessionId: "ses-1", stepCount: 1 })).toBe("active")
    expect(MacroStore.recordState(expected, { state: "lost", relayInstanceId: "relay-2", sessionId: "ses-1", stepCount: 0 })).toBe("lost")
    expect(MacroStore.recordState({ state: "unknown", stepCount: 0 }, { state: "lost", relayInstanceId: "relay-2", stepCount: 0 })).toBe("unknown")
    expect(MacroStore.recordState({ state: "stopped", relayInstanceId: "relay-1", sessionId: "ses-1", stepCount: 3 }, { state: "lost", relayInstanceId: "relay-2", stepCount: 0 })).toBe("stopped")
    expect(MacroStore.recordState({ ...expected, state: "disconnected" }, { state: "disconnected", relayInstanceId: "relay-1", sessionId: "ses-1", stepCount: 4 })).toBe("disconnected")
  })

  test("the wire envelope's `result` member parses, and the relay's extended states do too", () => {
    // What the Rust relay actually answers on the socket: `{id, result: {state, ...}}` (extension.rs macros.status).
    const envelope = { id: 7, result: { relayInstanceId: "r1", sessionId: "s1", state: "active", stepCount: 4 } }
    expect(macroRecordStatusFromJson((envelope as { result: unknown }).result)).toEqual({
      state: "active",
      stepCount: 4,
      relayInstanceId: "r1",
      sessionId: "s1",
    })
    // The envelope itself is NOT a status (no top-level state/stepCount) — parsing it must fail, not silently pass.
    expect(macroRecordStatusFromJson(envelope)).toBeUndefined()
    // Relay-side states the panel understands: after record-off and while the target browser is offline.
    expect(macroRecordStatusFromJson({ state: "stopped", stepCount: 2 })).toEqual({ state: "stopped", stepCount: 2 })
    expect(macroRecordStatusFromJson({ state: "disconnected", stepCount: 5, relayInstanceId: "r", sessionId: "s" })).toEqual({
      state: "disconnected",
      stepCount: 5,
      relayInstanceId: "r",
      sessionId: "s",
    })
    expect(macroRecordStatusFromJson({ id: 7, error: "boom" })).toBeUndefined()
  })

  test("saveAll imports every macro or none — a bad batch writes nothing", async () => {
    await reset()
    const first = macro()
    const second = macro()
    expect(await MacroStore.saveAll([first, second])).toBe(2)
    expect((await MacroStore.list()).length).toBe(2)
    // A duplicate against the live store refuses before any write: the store keeps exactly the 2 imported macros.
    await expect(MacroStore.saveAll([macro(), { ...first }])).rejects.toThrow(new RegExp(`Duplicate macro id: ${first.id}`))
    expect((await MacroStore.list()).length).toBe(2)
    // A duplicate inside the batch also refuses atomically.
    const shared = macro()
    await expect(MacroStore.saveAll([shared, { ...shared }])).rejects.toThrow(/Duplicate macro id in the import batch/)
    expect((await MacroStore.list()).length).toBe(2)
  })

  test("updateStep writes against the latest record and refuses an absent macro", async () => {
    await reset()
    const saved = await MacroStore.save(macro({ name: "Edit me" }))
    const updated = await MacroStore.updateStep(saved.id, 0, { kind: "click", selectorCandidates: [{ type: "css", value: "#new" }], frame: "main" })
    expect(updated.steps[0]).toMatchObject({ selectorCandidates: [{ type: "css", value: "#new" }] })
    expect((await MacroStore.get(saved.id))?.steps[0]).toMatchObject({ selectorCandidates: [{ type: "css", value: "#new" }] })
    // An out-of-range step refuses while the macro still exists; after a concurrent delete the write refuses too.
    await expect(MacroStore.updateStep(saved.id, 9, { kind: "click", selectorCandidates: [], frame: "main" })).rejects.toThrow(/no longer exists/)
    await MacroStore.remove(saved.id)
    await expect(MacroStore.updateStep(saved.id, 0, { kind: "click", selectorCandidates: [], frame: "main" })).rejects.toThrow(/deleted while you were editing/)
  })
})
