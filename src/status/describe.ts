// Plain-word lines both pages show: the connection's status (settings) and what a Connect to a relay led to. Text in
// backticks shows as code.
import { cliUpdateCommand, type AgentRelayState, type CliUpdateNotice, type ToStatusPage } from "../shared/protocol"
import { installCommand } from "./install"

/** UI-facing advice for updating an unpacked build. The protocol constant of the same advice stays English: it's
 * parity-pinned with the Rust relay (`UNPACKED_RELOAD_ADVICE`), which composes agent-facing messages from it. */
export const unpackedReloadHint = "Reload browse ở trang tiện ích của trình duyệt (↻)."

export type RelayResult = Extract<ToStatusPage, { type: "relay.result" }>

/** The line both pages show when the relay's CLI is out of date; backticks mark the command. */
export const cliUpdateText = (notice: CliUpdateNotice) =>
  `browse ${notice.current} cũ rồi (mới nhất là ${notice.latest}). Chạy \`${notice.command}\`.`

/** What Connect led to, under the relay form. `codeSent`: the extension now holds the code it was given. */
export function relayResultText(result: RelayResult["status"], address: string, codeSent: boolean) {
  const local = address.startsWith("localhost:")
  const at = local ? `trên máy này (${address})` : `tại ${address}`
  return {
    "invalid-address": "Địa chỉ không hợp lệ. Dùng localhost, hoặc host/IP kèm cổng tuỳ chọn: 100.64.0.2 hoặc devbox.tailnet.ts.net:19988.",
    "invalid-code": "Mã ghép nối chưa đúng. Nhập 8 ký tự mà `browse pair` in ra trên máy chạy relay (XXXX-XXXX).",
    connected: `Đã kết nối relay ${at}.`,
    connecting: `Relay ${at} chưa trả lời. Có gì mới sẽ tự cập nhật khi nó trả lời.`,
    offline: codeSent
      ? `Đã lưu mã. Chưa relay nào trả lời ${at}; sẽ ghép nối ngay khi có relay chạy ở đó (trong 10 phút kể từ \`pair\`).`
      : local
        ? `Chưa relay nào trả lời ${at}. Relay khởi động lần đầu khi một agent dùng công cụ browse.`
        : `Chưa relay nào trả lời ${at}. Kiểm tra lại địa chỉ, xem agent đã khởi động relay ở đó chưa, và đã chạy \`browse set hostname 0.0.0.0\` ở đó chưa.`,
    unpaired: `Relay ${at} đã trả lời, nhưng trình duyệt này chưa ghép nối với nó. Chạy \`browse pair\` ở đó rồi nhập mã được in ra.`,
    untrusted: `Relay ${at} không nhận việc ghép nối này. Chạy \`browse pair\` ở đó rồi nhập mã mới được in ra.`,
    conflict: `Relay ${at} đã trả lời, nhưng browse trong trình duyệt hoặc profile khác đang kết nối tới nó.`,
    incompatible: `Relay ${at} và extension này nói hai giao thức khác nhau. Cập nhật cả hai phía rồi kết nối lại.`,
  }[result]
}

/** Whether a relay result is good news, bad news or just news. */
export const relayResultTone = (result: RelayResult["status"]): "ok" | "warn" | "neutral" =>
  result === "connected" ? "ok" : result === "connecting" || result === "offline" ? "neutral" : "warn"

/** The connection, in a sentence. `unpacked`: this is the unpacked build install copied, which reloads to update. */
export function describeStatus(state: AgentRelayState, unpacked: boolean) {
  const tabs = state.tabs.length
  const remote = state.relay.remote ? state.relay.address : undefined
  if (state.status === "connected") {
    const connected = remote ? `Đã kết nối relay tại ${remote}.` : "Đã kết nối."
    return tabs ? `${connected} Agents đang dùng ${tabs} tab.` : `${connected} Chưa agent nào dùng tab.`
  }
  if (state.status === "connecting") return "Đang kết nối tới relay…"
  if (state.status === "conflict")
    return "browse trong trình duyệt hoặc profile khác đang kết nối. Đóng nó ở đó (hoặc thoát hẳn trình duyệt đó), rồi bấm Kết nối lại."
  if (state.status === "incompatible" && state.skew === "update-cli")
    return `Extension này mới hơn browse CLI trên máy này. Cập nhật CLI: chạy \`${state.autoUpdate ? cliUpdateCommand(state.autoUpdate) : installCommand}\` (bật tự động cập nhật thì nó tự bắt kịp trong vòng một ngày), rồi bấm Kết nối lại.`
  if (state.status === "incompatible" && state.skew === "update-extension")
    return state.unpacked || unpacked
      ? unpackedReloadHint
      : "Extension này cũ hơn browse CLI trên máy này. Chrome sẽ tự cập nhật trong vài giờ; muốn cập nhật ngay, mở chrome://extensions, bật Developer mode rồi bấm Update."
  if (state.status === "incompatible") return "Extension này và CLI đang cài không khớp nhau. Chạy lại lệnh cài đặt, rồi bấm Kết nối lại."
  if (state.status === "unpaired")
    return "Chưa ghép nối. Chạy lệnh cài đặt từ trang hướng dẫn, hoặc nhập mã ghép nối trong phần Nâng cao; cho tới khi đó không agent nào dùng được trình duyệt này."
  if (state.status === "untrusted" && remote)
    return `Relay tại ${remote} không ghép nối với trình duyệt này nên đã bị từ chối. Chạy \`browse pair\` ở đó, rồi nhập mã trong phần Nâng cao.`
  if (state.status === "untrusted")
    return state.unpacked
      ? "Relay trên máy này không ghép nối với trình duyệt này nên đã bị từ chối. Chạy lại lệnh cài đặt, hoặc nhập mã từ `browse pair` trong phần Nâng cao."
      : "Relay trên máy này không ghép nối với trình duyệt này nên đã bị từ chối. Nhập mã mới từ `browse pair` trong phần Nâng cao, hoặc cập nhật CLI."
  if (remote) return `Đang chờ relay tại ${remote}. Relay khởi động lần đầu khi một agent ở đó dùng công cụ browse.`
  return "Đang chờ agent. Relay khởi động lần đầu khi một agent dùng công cụ browse."
}

/** Text split into plain parts and `code` parts, for rendering. */
export const richParts = (text: string) => text.split(/`([^`]+)`/).map((part, index) => ({ code: index % 2 === 1, text: part }))
