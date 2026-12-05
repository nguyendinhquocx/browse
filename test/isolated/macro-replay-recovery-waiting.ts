import { beforeEach, describe, expect, test } from "bun:test"
import { installChrome, settle } from "../chrome-stub"
import { MacroActivity } from "../../src/background/macro/activity"
import { MacroStore } from "../../src/background/macro/store"
import { MacroReplay } from "../../src/background/macro/replay"

// A worker restart is represented by a persisted waiting-input run marker with no replay module session in this
// process. Recovery must reacquire both the global replay lease and the target tab lock before opening the gate.
const stub = installChrome()
const click = (value: string) => ({ kind: "click", selectorCandidates: [{ type: "css", value }], frame: "main" })
const redacted = { kind: "fill", selectorCandidates: [{ type: "css", value: "#password" }], value: "", redacted: true, frame: "main" }

const setWaitingMarker = async (runId: string, macroId: string, tabId: number) => {
  await stub.chrome.storage.local.set({
    macroRunState: {
      runId,
      macroId,
      stepIndex: 0,
      phase: "before-dispatch",
      startedAt: 1_700_000_000_000,
      status: "waiting-input",
      total: 2,
      tabId,
    },
  })
}

let tabId = -1
let macroId = ""

beforeEach(async () => {
  await stub.chrome.storage.local.remove(["macroStore", "macroRunState"])
  MacroActivity.releaseGlobal("direct-recording")
  MacroActivity.releaseGlobal("macro-replay")
  const win = await stub.chrome.windows.create({ url: "https://example.com/login" })
  tabId = [...stub.state.tabs.values()].at(-1)!.id
  macroId = `waiting-${Date.now()}`
  await MacroStore.save({
    schemaVersion: 1,
    id: macroId,
    name: "Login",
    createdAt: Date.now(),
    startUrl: "https://example.com/login",
    steps: [redacted, click("#submit")],
  })
  void win
})

describe("MacroReplay recovery while waiting for redacted input", () => {
  test("restores global and target locks; Stop releases them without dispatch", async () => {
    await setWaitingMarker("run-wait-stop", macroId, tabId)
    MacroActivity.beginRecovery()
    await MacroReplay.recover()
    expect(MacroActivity.globalHolderOf()).toBe("macro-replay")
    expect(MacroActivity.tabHolderOf(tabId)).toBe("macro-replay")
    MacroActivity.finishRecovery()
    expect(MacroActivity.reserveAgentTab(tabId)).toMatchObject({ reason: expect.stringContaining("macro replay") })
    expect(() => MacroActivity.reserveGlobal("direct-recording")).toThrow("Đang chạy lại một macro")
    await MacroReplay.stop()
    expect(MacroActivity.globalHolderOf()).toBeUndefined()
    expect(MacroActivity.tabHolderOf(tabId)).toBeUndefined()
  })

  test("Continue reuses the recovered session and releases the target only after completion", async () => {
    const tabs = stub.chrome.tabs as unknown as { sendMessage: (tabId: number, message: unknown) => Promise<unknown> }
    tabs.sendMessage = async (_tabId, message) =>
      (message as { action?: string }).action === "macro.step" ? { ok: true } : undefined
    await setWaitingMarker("run-wait-continue", macroId, tabId)
    MacroActivity.beginRecovery()
    await MacroReplay.recover()
    expect(MacroActivity.globalHolderOf()).toBe("macro-replay")
    expect(MacroActivity.tabHolderOf(tabId)).toBe("macro-replay")
    MacroActivity.finishRecovery()

    await MacroReplay.continueRun()
    for (let attempt = 0; attempt < 100 && (await MacroReplay.progress()).status !== "complete"; attempt++) await settle()
    expect((await MacroReplay.progress()).status).toBe("complete")
    expect(MacroActivity.globalHolderOf()).toBeUndefined()
    expect(MacroActivity.tabHolderOf(tabId)).toBeUndefined()
  })
})

