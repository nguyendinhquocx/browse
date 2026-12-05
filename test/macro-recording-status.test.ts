import { expect, test } from "bun:test"
import { recordingStatusLine, recordingTargetLabel } from "../src/status/recording-ui"

// The Ghi status row must satisfy the UX contract: state + step count + fixed target identity, so the owner can
// confirm the recorder stayed on the tab where it started even when other rows (relay/replay) sit beside it.
const live = (stepCount: number, withTarget = true) =>
  recordingStatusLine({
    phase: "recording",
    stepCount,
    ...(withTarget ? { target: { tabId: 1, title: "Inbox", host: "mail.example.com" } } : {}),
  })

test("the Ghi status row names the fixed target while recording", () => {
  expect(live(3)).toBe("Đang ghi · 3 bước · Inbox · mail.example.com")
  expect(live(7)).toBe("Đang ghi · 7 bước · Inbox · mail.example.com")
})

test("count polling changes the row's count but never the target identity", () => {
  const before = live(3)
  const after = live(4)
  expect(after.startsWith("Đang ghi · 4 bước · ")).toBe(true)
  expect(after.slice("Đang ghi · 4 bước · ".length)).toBe(before.slice("Đang ghi · 3 bước · ".length))
})

test("reconnecting keeps naming the same tab, and target-less fallbacks stay plain", () => {
  expect(
    recordingStatusLine({ phase: "reconnecting", stepCount: 2, target: { tabId: 1, title: "mail.example.com", host: "mail.example.com" } }),
  ).toBe("Đang nối lại · 2 bước · mail.example.com")
  expect(recordingStatusLine({ phase: "recording", stepCount: 1 })).toBe("Đang ghi · 1 bước")
})

test("target identity itself is unchanged", () => {
  expect(recordingTargetLabel({ title: "Inbox", host: "mail.example.com" })).toBe("Inbox · mail.example.com")
})
