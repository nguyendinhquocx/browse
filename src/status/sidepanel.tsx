import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { render } from "solid-js/web"
import { Button } from "@opencode/ui/button"
import { macroFromJson, type MacroRecord, type MacroRecordStatus } from "../agent-relay/protocol"
import type { DirectState } from "../background/macro/recording"
import { applyColorScheme, createRelay } from "./ui"
import { visibleReplay } from "./replay-state"
import { focusConnected, recordingAnnouncement, recordingTargetLabel } from "./recording-ui"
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
type MacroStatus = { relay?: string; recording?: MacroRecordStatus; replay?: Replay; direct?: DirectState }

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
  // [browse-direct-recording] The owner's own Ghi → Đang ghi → Dừng → draft → Lưu/Bỏ flow.
  const [recordName, setRecordName] = createSignal("")
  const [recordBusy, setRecordBusy] = createSignal("")
  let windowId: number | undefined
  let nameField: HTMLInputElement | undefined
  let startButton: HTMLButtonElement | undefined
  let stopButton: HTMLButtonElement | undefined
  let restartButton: HTMLButtonElement | undefined
  let nameSyncedFor = ""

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
    void chrome.windows.getCurrent().then((win) => {
      windowId = win?.id
    })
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
  const direct = () => status().direct
  const relayState = () => relay.state()?.status === "connected" ? "connected" : "disconnected"
  const relayLabel = () => relayState() === "connected" ? "Đã kết nối" : "Đã ngắt kết nối"
  // The Ghi row describes the owner's direct recorder; an active agent recording takes the row instead (its
  // state is separate — a relay unknown/offline never becomes a direct error).
  const ghiLabel = () => {
    if (recording()?.state === "active") return "Agent đang ghi"
    const d = direct()
    if (d?.phase === "recording" || d?.phase === "reconnecting") return `Đang ghi · ${d.stepCount} bước`
    if (d?.phase === "starting") return "Đang bắt đầu"
    if (d?.draft) return "Chờ xử lý bản ghi"
    return "Rảnh"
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

  // --- direct recording actions ---
  const runRecord = async (method: string, params: Record<string, unknown> = {}, onDone?: () => void) => {
    setRecordBusy(method)
    setError("")
    try {
      await request(method, { ...params, ...(method === "record.start" || method === "record.restart" ? { windowId } : {}) })
      await refresh()
      onDone?.()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      await refresh()
    } finally {
      setRecordBusy("")
    }
  }
  const focusRecordingControl = () => {
    // Starting exposes Bỏ; after Ready this same ref points at Dừng. Never focus a detached element.
    setTimeout(() => focusConnected(stopButton), 50)
  }
  const focusStartControl = () => setTimeout(() => focusConnected(startButton), 50)
  const startRecording = () => void runRecord("record.start", {}, focusRecordingControl)
  const stopRecording = () =>
    void runRecord("record.stop", {}, () => {
      // Prefer the live name field; zero-step drafts have none, so focus Ghi lại instead.
      setTimeout(() => focusConnected(nameField, restartButton), 50)
    })
  const discardDraft = () => void runRecord("record.discard", {}, focusStartControl)
  const restartDraft = () => void runRecord("record.restart", {}, focusRecordingControl)
  const saveDraft = async () => {
    setRecordBusy("record.save")
    setError("")
    try {
      await request("record.save", { name: recordName() })
      await refresh()
      await loadMacros()
      focusStartControl()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setRecordBusy("")
    }
  }
  const renameDraft = (name: string) => {
    setRecordName(name)
    void request("record.rename", { name }).catch(() => undefined)
  }
  const draft = () => direct()?.draft
  // Keep the editable name in step with the draft it belongs to, without clobbering what the user is typing.
  createEffect(() => {
    const current = draft()
    if (!current || current.macroId === nameSyncedFor) return
    nameSyncedFor = current.macroId
    setRecordName(current.name)
  })
  const partialDraft = () => !!draft() && (draft()!.state === "interrupted" || !!draft()!.incomplete?.reasons.length)
  const zeroDraft = () => !!draft() && draft()!.stepCount === 0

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
        <p>Ghi <strong>{ghiLabel()}</strong></p>
        <p>Replay <strong>{replayLabel()}</strong></p>
      </section>

      <RecordSection
        direct={direct()}
        busy={recordBusy()}
        name={recordName()}
        partial={partialDraft()}
        zero={zeroDraft()}
        onName={renameDraft}
        onStart={startRecording}
        onStop={stopRecording}
        onDiscard={discardDraft}
        onRestart={restartDraft}
        onSave={() => void saveDraft()}
        nameFieldRef={(el) => (nameField = el)}
        startButtonRef={(el) => (startButton = el)}
        stopButtonRef={(el) => (stopButton = el)}
        restartButtonRef={(el) => (restartButton = el)}
      />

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
            <p>Bấm <strong>Ghi macro</strong> ở trên để tự ghi thao tác ngay trong tab đang mở, rồi lưu thành macro.</p>
            <p>Hoặc bảo agent ghi các thao tác của nó (demonstrate / record-on) khi agent đang làm việc.</p>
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
                <Show when={macro.incomplete}>
                  <p class="macro-warning">Bản ghi chưa hoàn chỉnh: {macro.incomplete?.reasons.join("; ")}</p>
                </Show>
                <Show when={macro.incomplete}>
                  <p class="macro-muted">Ghi lại macro để chạy — bản thiếu bước không chạy lại được.</p>
                </Show>
                <Button
                  variant="neutral"
                  onClick={() => void run(macro)}
                  disabled={!!busyId() || running() || waiting() || interrupted() || !!macro.incomplete}
                  title={macro.incomplete ? "Ghi lại macro để chạy" : undefined}
                >
                  {busyId() === macro.id ? "Đang khởi chạy…" : "Chạy"}
                </Button>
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

/**
 * The direct-recording section (SPEC-2026-12-04 UX contract): one Ghi entry, fixed target, Dừng, then the inline
 * draft. Every state names its next action; raw values never render here.
 */
function RecordSection(props: {
  direct?: DirectState
  busy: string
  name: string
  partial: boolean
  zero: boolean
  onName: (name: string) => void
  onStart: () => void
  onStop: () => void
  onDiscard: () => void
  onRestart: () => void
  onSave: () => void
  nameFieldRef: (el: HTMLInputElement) => void
  startButtonRef: (el: HTMLButtonElement) => void
  stopButtonRef: (el: HTMLButtonElement) => void
  restartButtonRef: (el: HTMLButtonElement) => void
}) {
  const d = () => props.direct
  const phase = () => d()?.phase ?? "idle"
  const target = () => d()?.target
  const targetLabel = () => recordingTargetLabel(target())
  const draft = () => d()?.draft
  const announcement = () => recordingAnnouncement(d())
  const busy = (method: string) => props.busy === method
  const working = () => props.busy !== ""
  return (
    <section class="macro-record" aria-label="Ghi macro trực tiếp">
      <p class="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement()}</p>
      <Show when={phase() === "idle" && !draft()}>
        <div class="macro-record-row">
          <Button ref={(el: HTMLButtonElement) => props.startButtonRef(el)} variant="neutral" onClick={() => props.onStart()} disabled={working()}>
            {busy("record.start") ? "Đang bắt đầu…" : "Ghi macro"}
          </Button>
          <span class="macro-muted">Ghi thao tác của bạn trên tab đang mở</span>
        </div>
      </Show>
      <Show when={phase() === "starting"}>
        <p class="macro-progress">Đang kết nối recorder trên tab{targetLabel() ? ` “${targetLabel()}”` : ""}…</p>
        <div class="macro-actions">
          <Button ref={(el: HTMLButtonElement) => props.stopButtonRef(el)} variant="neutral" onClick={() => props.onDiscard()} disabled={working()}>Bỏ</Button>
        </div>
      </Show>
      <Show when={phase() === "recording"}>
        <p class="macro-progress">Đang ghi · {d()?.stepCount ?? 0} bước{targetLabel() ? ` · ${targetLabel()}` : ""}</p>
        <div class="macro-actions">
          <Button ref={(el: HTMLButtonElement) => props.stopButtonRef(el)} variant="neutral" onClick={() => props.onStop()} disabled={working()}>Dừng</Button>
          <Button variant="ghost" onClick={() => props.onDiscard()} disabled={working()}>Bỏ bản ghi</Button>
        </div>
      </Show>
      <Show when={phase() === "reconnecting"}>
        <p class="macro-progress">Đang nối lại trên cùng tab{targetLabel() ? ` “${targetLabel()}”` : ""}…</p>
        <div class="macro-actions">
          <Button ref={(el: HTMLButtonElement) => props.stopButtonRef(el)} variant="neutral" onClick={() => props.onStop()} disabled={working()}>Dừng</Button>
        </div>
      </Show>
      <Show when={draft()}>
        {(current) => (
          <>
            <p class="macro-record-target">Tab đã ghi: {targetLabel() ?? "Không xác định"}</p>
            <Show when={current().state === "interrupted"}>
              <p class="macro-warning">
                Ghi bị gián đoạn{d()?.reason ? `: ${d()?.reason}` : ""} — bản ghi giữ lại phần đã ghi được.
              </p>
            </Show>
            <Show when={current().stepCount === 0}>
              <p class="macro-progress">Chưa ghi được bước nào.</p>
              <div class="macro-actions">
                <Button ref={(el: HTMLButtonElement) => props.restartButtonRef(el)} variant="neutral" onClick={() => props.onRestart()} disabled={working()}>
                  {busy("record.restart") ? "Đang bắt đầu…" : "Ghi lại"}
                </Button>
                <Button variant="ghost" onClick={() => props.onDiscard()} disabled={working()}>Bỏ bản ghi</Button>
              </div>
            </Show>
            <Show when={current().stepCount > 0}>
              <label class="macro-record-name" for="macro-draft-name">Tên macro</label>
              <input
                id="macro-draft-name"
                ref={(el) => props.nameFieldRef(el)}
                value={props.name}
                onInput={(event) => props.onName(event.currentTarget.value)}
                placeholder="Ví dụ: Đăng nhập trang công việc"
                onKeyDown={(event) => {
                  if (event.key === "Enter") props.onSave()
                }}
              />
              <p class="macro-count">{current().stepCount} bước đã ghi</p>
              <Show when={current().hasPlainValues}>
                <p class="macro-warning">Giá trị đã nhập chỉ nằm trên máy trong profile này; sau khi Lưu, agent có quyền Browse trên cùng profile có thể đọc chúng.</p>
              </Show>
              <Show when={current().incomplete?.reasons.length}>
                <p class="macro-warning">Bản ghi thiếu bước: {current().incomplete?.reasons.join("; ")}</p>
                <p class="macro-muted">Bản thiếu bước không chạy lại được — hãy ghi lại macro.</p>
              </Show>
              <div class="macro-actions">
                <Button variant="neutral" onClick={() => props.onSave()} disabled={working()}>
                  {busy("record.save") ? "Đang lưu…" : props.partial ? "Lưu bản ghi thiếu bước" : "Lưu macro"}
                </Button>
                <Button variant="ghost" onClick={() => props.onDiscard()} disabled={working()}>Bỏ bản ghi</Button>
              </div>
            </Show>
          </>
        )}
      </Show>
    </section>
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
