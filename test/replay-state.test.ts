import { describe, expect, test } from "bun:test"
import { visibleReplay } from "../src/status/replay-state"

describe("Side Panel replay visibility", () => {
  test("does not expose the truthy idle progress object as a replay card", () => {
    expect(visibleReplay({ idle: true }, "")).toBeUndefined()
  })

  test("keeps active and terminal progress visible until dismissed", () => {
    const running = { runId: "run-1", status: "running" }
    const complete = { runId: "run-2", status: "complete" }
    expect(visibleReplay(running, "")).toBe(running)
    expect(visibleReplay(complete, "")).toBe(complete)
  })

  test("keeps a dismissed result hidden without hiding a later run", () => {
    expect(visibleReplay({ runId: "run-1", status: "complete" }, "run-1")).toBeUndefined()
    const next = { runId: "run-2", status: "running" }
    expect(visibleReplay(next, "run-1")).toBe(next)
  })
})
