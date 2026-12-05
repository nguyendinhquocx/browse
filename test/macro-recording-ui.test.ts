import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { focusConnected, recordingAnnouncement, recordingTargetLabel, type RecordingFocusTarget } from "../src/status/recording-ui"

// The Side Panel's direct-recording flow runs against the real worker (index.ts), which needs a fake WebSocket and
// installs globals — so it runs in its own bun test process, exactly like the other isolated files.
const file = path.join(import.meta.dir, "isolated", "macro-recording-ui.ts")
test("isolated/macro-recording-ui.ts", () => {
  const result = spawnSync(process.execPath, ["test", file], { encoding: "utf8", timeout: 90_000 })
  expect(result.stdout + "\n" + result.stderr).toMatch(/ 0 fail/)
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
}, 100_000)

test("recording UI target identity includes the hostname", () => {
  expect(recordingTargetLabel({ title: "Inbox", host: "mail.example.com" })).toBe("Inbox · mail.example.com")
  expect(recordingTargetLabel({ title: "mail.example.com", host: "mail.example.com" })).toBe("mail.example.com")
})

test("recording live announcement ignores count polling but draft announces the captured count once", () => {
  const live = (stepCount: number) => recordingAnnouncement({ phase: "recording", stepCount, target: { tabId: 1, title: "Inbox", host: "mail.example.com" } })
  expect(live(1)).toBe(live(2))
  expect(live(2)).not.toContain("2 bước")
  expect(recordingAnnouncement({
    phase: "idle",
    stepCount: 2,
    target: { tabId: 1, title: "Inbox", host: "mail.example.com" },
    draft: { macroId: "m1", name: "Inbox", state: "stopped", stepCount: 2, hasRedacted: false, hasPlainValues: true },
  })).toContain("Đã dừng ghi. Đã ghi 2 bước")
})

test("focus helper skips detached name fields and falls back to the live restart control", () => {
  const events: string[] = []
  const target = (name: string, isConnected: boolean): RecordingFocusTarget => ({
    isConnected,
    focus: () => events.push(`${name}:focus`),
    scrollIntoView: () => events.push(`${name}:scroll`),
  })
  const staleName = target("name", false)
  const restart = target("restart", true)
  expect(focusConnected(staleName, restart)).toBe(restart)
  expect(events).toEqual(["restart:focus", "restart:scroll"])
  events.length = 0
  expect(focusConnected(staleName)).toBeUndefined()
  expect(events).toEqual([])
})
