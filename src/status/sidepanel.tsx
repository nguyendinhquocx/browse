import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { render } from "solid-js/web"
import { Button } from "@opencode/ui/button"
import { macroFromJson, type MacroRecord, type MacroRecordStatus } from "../agent-relay/protocol"
import { applyColorScheme, createRelay } from "./ui"
import { visibleReplay } from "./replay-state"
import "./pages.css"
import "./macros.css"

const STORE_KEY = "macroStore"
type Replay = {
  runId?: string
  macroId?: string
  stepIndex?: number
  total?: number
  status?: "running" | "waiting-input" | "interrupted" | "complete" | "failed"
  idle?: boolean
  reason?: string
  tabId?: number
}
type MacroStatus = { relay?: string; recording?: MacroRecordStatus; replay?: Replay }

async function request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
  const result = await chrome.runtime.sendMessage({ action: "macro.ui", method, params })
  if (result?.error) throw new Error(result.error)
  return result as T
}

function SidePanel() {
  const relay = createRelay()
  const [macros, setMacros] = createSignal<MacroRecord[]>([])
  const [status, setStatus] = createSignal<MacroStatus>({})
  const [error, setError] = createSignal("")
  const [startFailure, setStartFailure] = createSignal<{ macroId: string; message: string; stepIndex: number }>()
  const [loading, setLoading] = createSignal(true)
  const [busyId, setBusyId] = createSignal("")
  const [dismissedRunId, setDismissedRunId] = createSignal("")

  const loadMacros = async () => {
    try {
      const result = await request<{ macros: unknown[] }>("list")
      const valid: MacroRecord[] = []
      for (const value of result.macros ?? []) {
        try { valid.push(macroFromJson(value)) } catch { /* Invalid old records are not shown as runnable. */ }
      }
      setMacros(valid.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }

  const refreshing = { current: false }
  const refresh = async () => {
    // Single-flight: a poll that lands while the previous round is still out would queue another status call behind
    // it (and behind a slow probe on an older relay) and could apply responses out of order.
    if (refreshing.current) return
    refreshing.current = true
    try {
      const next = await request<MacroStatus>("status")
      // `status` already includes progress. Normalize idle before publishing it to Solid: otherwise the transient
      // `{ idle: true }` object is truthy and briefly renders an empty replay card on every poll.
      setStatus({ ...next, replay: visibleReplay(next.replay, dismissedRunId()) })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      refreshing.current = false
    }
  }

  onMount(() => {
    void loadMacros()
    void refresh()
    const poll = setInterval(() => void refresh(), 900)
    const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === "local" && STORE_KEY in changes) void loadMacros()
    }
    chrome.storage.onChanged.addListener(changed)
    onCleanup(() => {
      clearInterval(poll)
      chrome.storage.onChanged.removeListener(changed)
    })
  })

  const run = async (macro: MacroRecord) => {
    setBusyId(macro.id)
    setError("")
    setStartFailure(undefined)
    try {
      await request("run", { action: "start", macroId: macro.id })
      await refresh()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      const failedStep = /(?:step|b\u01b0\u1edbc) (\d+)/i.exec(message)
      setStartFailure({ macroId: macro.id, message, stepIndex: failedStep ? Math.max(0, Number(failedStep[1]) - 1) : 0 })
    } finally {
      setBusyId("")
    }
  }
  const continueRun = async () => {
    setError("")
    try { await request("run", { action: "continue" }); await refresh() }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
  }
  const stopRun = async () => {
    setError("")
    try { await request("run", { action: "stop" }); await refresh() }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
  }
  const dismissReplay = async (runId: string) => {
    setError("")
    try {
      await request("dismiss-run", { runId })
      setDismissedRunId(runId)
      setStatus((current) => ({ ...current, replay: current.replay?.runId === runId ? undefined : current.replay }))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const currentReplay = () => status().replay
  const replayMacro = () => macros().find((macro) => macro.id === currentReplay()?.macroId)
  const replayStep = () => Math.min((currentReplay()?.stepIndex ?? 0) + 1, currentReplay()?.total ?? 1)
  const running = () => currentReplay()?.status === "running"
  const waiting = () => currentReplay()?.status === "waiting-input"
  const interrupted = () => currentReplay()?.status === "interrupted"
  const recording = () => status().recording
  const relayState = () => relay.state()?.status === "connected" ? "connected" : "disconnected"
  const relayLabel = () => relayState() === "connected" ? "Đã kết nối" : "Đã ngắt kết nối"
  const recordingLabel = () => {
    if (recording()?.state === "active") return `Đang ghi · ${recording()?.stepCount ?? 0} bước`
    if (recording()?.state === "lost") return "Mất phiên ghi (relay đã khởi động lại)"
    if (recording()?.state === "stopped") return "Rảnh"
    if (recording()?.state === "disconnected") return "Đang ghi · đang chờ trình duyệt"
    return recording()?.state === "unknown" ? "Trạng thái ghi không khả dụng" : "Rảnh"
  }
  const replayLabel = () => {
    const state = currentReplay()?.status
    if (state === "running") return "Đang chạy"
    if (state === "waiting-input") return "Đang chờ bạn nhập"
    if (state === "interrupted") return "Bị gián đoạn"
    if (state === "failed") return "Lỗi"
    if (state === "complete") return "Hoàn tất"
    return "Rảnh"
  }
  const openManager = (macroId: string, step: number) => {
    const query = new URLSearchParams({ macro: macroId, step: String(step + 1) })
    void chrome.tabs.create({ url: chrome.runtime.getURL(`macros.html#${query}`) })
  }

  return (
    <main class="macro-app macro-panel">
      <header class="macro-header">
        <div>
          <h1>Macros</h1>
          <p class="macro-subtitle">Chạy các flow trình duyệt đã lưu, không cần agent.</p>
        </div>
        <a class="link" href={chrome.runtime.getURL("macros.html")} target="_blank">Quản lý</a>
      </header>

      <section class="macro-statuses" aria-label="Trạng thái macro">
        <p><span class="status-dot" data-state={relayState()} />Relay <strong>{relayLabel()}</strong></p>
        <p>Ghi <strong>{recordingLabel()}</strong></p>
        <p>Replay <strong>{replayLabel()}</strong></p>
      </section>

      <Show when={error()}>
        <div class="macro-alert" role="alert">{error()}</div>
      </Show>
      <Show when={startFailure()}>{(failure) => {
        const failedMacro = () => macros().find((macro) => macro.id === failure().macroId)
        return <ReplayFailure macro={failedMacro()} replay={{ status: "failed", stepIndex: failure().stepIndex, total: failedMacro()?.steps.length ?? 0, reason: failure().message }} onOpen={openManager} onDismiss={() => setStartFailure(undefined)} />
      }}</Show>

      <Show when={loading()} fallback={
        <Show when={macros().length > 0} fallback={
          <section class="macro-empty">
            <h2>Chưa có macro nào</h2>
            <p>Hãy ghi một demo thao tác bằng <code>demonstrate</code>; agent có thể lưu nó thành macro.</p>
            <p>Hoặc bảo agent ghi các thao tác trình duyệt được hỗ trợ, rồi lưu lại các bước đã ghi.</p>
            <a class="link" href="https://github.com/nguyendinhquocx/browse" target="_blank" rel="noreferrer">Tài liệu ghi macro</a>
          </section>
        }>
          <section class="macro-list" aria-label="Macro đã lưu">
            <For each={macros()}>{(macro) => (
              <article class="macro-card">
                <div class="macro-card-title">
                  <h2>{macro.name || "Macro chưa đặt tên"}</h2>
                  <span class="macro-count">{macro.steps.length} bước</span>
                </div>
                <p class="macro-url">{macro.startUrl}</p>
                <Show when={macro.incomplete}><p class="macro-warning">Bản ghi chưa hoàn chỉnh: {macro.incomplete?.reasons.join("; ")}</p></Show>
                <Button variant="neutral" onClick={() => void run(macro)} disabled={!!busyId() || running() || waiting() || interrupted()}>
                  {busyId() === macro.id ? "Đang khởi chạy…" : "Chạy"}
                </Button>
                <p class="macro-run-note">Replay mô phỏng thao tác người dùng — một số trang có thể từ chối.</p>
              </article>
            )}</For>
          </section>
        </Show>
      }>
        <p class="macro-muted">Đang tải macro…</p>
      </Show>

      <Show when={currentReplay()}>
        {(replay) => (
          <section class="macro-replay" aria-label="Tiến trình replay">
            <div class="macro-progress-heading">
              <strong>{replayMacro()?.name ?? "Chạy lại macro"}</strong>
              <span>{replayStep()} / {replay().total ?? 0}</span>
              <Show when={replay().status === "complete"}>
                <Button variant="ghost" size="small" aria-label="Đóng kết quả replay" onClick={() => void dismissReplay(replay().runId ?? "")}>×</Button>
              </Show>
            </div>
            <p class="macro-progress" role="status">{replayLabel()}{replay().reason ? ` · ${replay().reason}` : ""}</p>
            <Show when={waiting()}>
              <p>Nhập trực tiếp trên tab replay, rồi xác nhận ở đây để tiếp tục.</p>
              <div class="macro-actions">
                <Button variant="neutral" onClick={() => void continueRun()}>Tiếp tục</Button>
                <Button variant="neutral" onClick={() => void stopRun()}>Dừng</Button>
                <Show when={currentReplay()?.tabId !== undefined}>
                  <Button variant="neutral" aria-label="Chuyển sang tab replay" onClick={() => void request("open-tab", { tabId: currentReplay()?.tabId })}>
                    Mở tab replay
                  </Button>
                </Show>
              </div>
            </Show>
            <Show when={running() || interrupted()}><Button variant="neutral" onClick={() => void stopRun()}>Dừng</Button></Show>
            <Show when={currentReplay()?.status === "failed" || currentReplay()?.status === "interrupted"}>
              <ReplayFailure
                macro={replayMacro()}
                replay={replay()}
                onOpen={openManager}
                onDismiss={replay().status === "failed" ? () => void dismissReplay(replay().runId ?? "") : undefined}
              />
            </Show>
            <Show when={currentReplay()?.status === "complete"}><p>Replay hoàn tất</p></Show>
          </section>
        )}
      </Show>

    </main>
  )
}

function ReplayFailure(props: { macro?: MacroRecord; replay: Replay; onOpen: (id: string, step: number) => void; onDismiss?: () => void }) {
  const index = props.replay.stepIndex ?? 0
  const step = () => props.macro?.steps[index]
  const candidates = () => {
    const current = step()
    return current && "selectorCandidates" in current ? current.selectorCandidates : []
  }
  const action = () => step()?.kind ?? "hành động không rõ"
  return (
    <div class="macro-failure" role="alert">
      <div class="macro-progress-heading">
        <p><strong>{props.macro?.name ?? "Macro"}</strong> · bước {index + 1}/{props.replay.total ?? 0} · {action()}</p>
        <Show when={props.onDismiss}>
          <Button variant="ghost" size="small" aria-label="Đóng kết quả replay" onClick={() => props.onDismiss?.()}>×</Button>
        </Show>
      </div>
      <p>{props.replay.reason ?? "Replay đã dừng."}</p>
      <Show when={candidates().length > 0}><p class="macro-candidates">Đã thử: {candidates().map((candidate) => `${candidate.type}: ${candidate.value}`).join(" · ")}</p></Show>
      <Show when={props.macro}><Button variant="neutral" onClick={() => props.onOpen(props.macro!.id, index)}>Mở trong trình quản lý</Button></Show>
    </div>
  )
}

applyColorScheme()
render(() => <SidePanel />, document.getElementById("root")!)
