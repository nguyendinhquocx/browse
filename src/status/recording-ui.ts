import type { DirectState } from "../background/macro/recording"

export type RecordingTargetIdentity = { readonly title: string; readonly host: string }

/** Show both parts so identical page titles from different hosts are distinguishable. */
export function recordingTargetLabel(target?: RecordingTargetIdentity): string | undefined {
  if (!target) return undefined
  const title = target.title.trim()
  const host = target.host.trim()
  if (!host) return title || undefined
  return !title || title.toLowerCase() === host.toLowerCase() ? host : `${title} · ${host}`
}

/** UX contract for the Ghi status row: live sessions show state + step count + the fixed target identity. */
export function recordingStatusLine(state?: DirectState): string {
  if (!state) return "Rảnh"
  if (state.draft) return "Chờ xử lý bản ghi"
  if (state.phase === "starting") return "Đang bắt đầu"
  if (state.phase === "recording" || state.phase === "reconnecting") {
    const verb = state.phase === "recording" ? "Đang ghi" : "Đang nối lại"
    const target = recordingTargetLabel(state.target)
    return `${verb} · ${state.stepCount} bước${target ? ` · ${target}` : ""}`
  }
  return "Rảnh"
}

/** Live announcement changes only when state/target changes, never when the polled step count increments. */
export function recordingAnnouncement(state?: DirectState): string {
  if (!state) return ""
  if (state.draft) {
    const result = state.draft.state === "interrupted" ? "Ghi bị gián đoạn." : "Đã dừng ghi."
    const next = state.draft.stepCount === 0 ? "Có thể ghi lại hoặc bỏ bản ghi." : "Đặt tên, lưu macro hoặc bỏ bản ghi."
    return `${result} Đã ghi ${state.draft.stepCount} bước. ${next}`
  }
  const target = recordingTargetLabel(state.target)
  if (state.phase === "starting") return `Đang kết nối recorder${target ? ` với tab ${target}` : ""}.`
  if (state.phase === "recording") return `Đang ghi macro${target ? ` trên tab ${target}` : ""}.`
  if (state.phase === "reconnecting") return `Đang nối lại recorder${target ? ` trên tab ${target}` : ""}.`
  return ""
}

export type RecordingFocusTarget = {
  readonly isConnected: boolean
  focus(): void
  scrollIntoView(options?: ScrollIntoViewOptions): void
}

/** Focus the preferred target if still mounted; otherwise use a live fallback (e.g. name field → Ghi lại). */
export function focusConnected(preferred?: RecordingFocusTarget, fallback?: RecordingFocusTarget): RecordingFocusTarget | undefined {
  const target = preferred?.isConnected ? preferred : fallback?.isConnected ? fallback : undefined
  target?.focus()
  target?.scrollIntoView({ block: "nearest" })
  return target
}
