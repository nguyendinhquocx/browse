import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { render } from "solid-js/web"
import { Button } from "@opencode/ui/button"
import { macroFromJson, type MacroRecord, type MacroRecordStatus } from "../agent-relay/protocol"
import { applyColorScheme, createRelay } from "./ui"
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
      setStatus(next)
      const progress = await request<Replay>("run", { action: "progress" })
      setStatus((current) => ({ ...current, replay: progress?.idle ? undefined : progress }))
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
      const failedStep = /step (\d+)/i.exec(message)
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

  const currentReplay = () => status().replay
  const replayMacro = () => macros().find((macro) => macro.id === currentReplay()?.macroId)
  const replayStep = () => Math.min((currentReplay()?.stepIndex ?? 0) + 1, currentReplay()?.total ?? 1)
  const running = () => currentReplay()?.status === "running"
  const waiting = () => currentReplay()?.status === "waiting-input"
  const interrupted = () => currentReplay()?.status === "interrupted"
  const recording = () => status().recording
  const relayLabel = () => relay.state()?.status === "connected" ? "Connected" : "Disconnected"
  const recordingLabel = () => {
    if (recording()?.state === "active") return `Recording · ${recording()?.stepCount ?? 0} steps`
    if (recording()?.state === "lost") return "Recording lost (relay restarted)"
    if (recording()?.state === "stopped") return "Idle"
    if (recording()?.state === "disconnected") return "Recording · waiting for browser"
    return recording()?.state === "unknown" ? "Recording status unavailable" : "Idle"
  }
  const replayLabel = () => {
    const state = currentReplay()?.status
    if (state === "running") return "Running"
    if (state === "waiting-input") return "Waiting for input"
    if (state === "interrupted") return "Interrupted"
    if (state === "failed") return "Error"
    if (state === "complete") return "Complete"
    return "Idle"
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
          <p class="macro-subtitle">Run saved browser flows without an agent.</p>
        </div>
        <a class="link" href={chrome.runtime.getURL("macros.html")} target="_blank">Manage</a>
      </header>

      <section class="macro-statuses" aria-label="Macro status">
        <p><span class="status-dot" data-state={relayLabel().toLowerCase().replaceAll(" ", "-")} />Relay <strong>{relayLabel()}</strong></p>
        <p>Recording <strong>{recordingLabel()}</strong></p>
        <p>Replay <strong>{replayLabel()}</strong></p>
      </section>

      <Show when={error()}>
        <div class="macro-alert" role="alert">{error()}</div>
      </Show>
      <Show when={startFailure()}>{(failure) => {
        const failedMacro = () => macros().find((macro) => macro.id === failure().macroId)
        return <ReplayFailure macro={failedMacro()} replay={{ status: "failed", stepIndex: failure().stepIndex, total: failedMacro()?.steps.length ?? 0, reason: failure().message }} onOpen={openManager} />
      }}</Show>

      <Show when={loading()} fallback={
        <Show when={macros().length > 0} fallback={
          <section class="macro-empty">
            <h2>No macros yet</h2>
            <p>Record a user demo with <code>demonstrate</code>; the agent can save it as a macro.</p>
            <p>Or ask the agent to record supported browser actions, then save the recorded steps.</p>
            <a class="link" href="https://github.com/nguyendinhquocx/browse" target="_blank" rel="noreferrer">Recording documentation</a>
          </section>
        }>
          <section class="macro-list" aria-label="Saved macros">
            <For each={macros()}>{(macro) => (
              <article class="macro-card">
                <div class="macro-card-title">
                  <h2>{macro.name || "Untitled macro"}</h2>
                  <span class="macro-count">{macro.steps.length} steps</span>
                </div>
                <p class="macro-url">{macro.startUrl}</p>
                <Show when={macro.incomplete}><p class="macro-warning">Incomplete recording: {macro.incomplete?.reasons.join("; ")}</p></Show>
                <Button variant="neutral" onClick={() => void run(macro)} disabled={!!busyId() || running() || waiting() || interrupted()}>
                  {busyId() === macro.id ? "Starting…" : "Run"}
                </Button>
                <p class="macro-run-note">Replay uses synthetic input — some sites may reject it.</p>
              </article>
            )}</For>
          </section>
        </Show>
      }>
        <p class="macro-muted">Loading macros…</p>
      </Show>

      <Show when={currentReplay()}>
        {(replay) => (
          <section class="macro-replay" aria-label="Replay progress">
            <div class="macro-progress-heading">
              <strong>{replayMacro()?.name ?? "Macro replay"}</strong>
              <span>{replayStep()} / {replay().total ?? 0}</span>
            </div>
            <p class="macro-progress" role="status">{replayLabel()}{replay().reason ? ` · ${replay().reason}` : ""}</p>
            <Show when={waiting()}>
              <p>Type directly on the replay tab, then confirm here to continue.</p>
              <div class="macro-actions">
                <Button variant="neutral" onClick={() => void continueRun()}>Continue</Button>
                <Button variant="neutral" onClick={() => void stopRun()}>Stop</Button>
                <Show when={currentReplay()?.tabId !== undefined}>
                  <Button variant="neutral" aria-label="Switch to the replay tab" onClick={() => void request("open-tab", { tabId: currentReplay()?.tabId })}>
                    Open replay tab
                  </Button>
                </Show>
              </div>
            </Show>
            <Show when={running() || interrupted()}><Button variant="neutral" onClick={() => void stopRun()}>Stop</Button></Show>
            <Show when={currentReplay()?.status === "failed" || currentReplay()?.status === "interrupted"}>
              <ReplayFailure macro={replayMacro()} replay={replay()} onOpen={openManager} />
            </Show>
            <Show when={currentReplay()?.status === "complete"}><p>Replay complete</p></Show>
          </section>
        )}
      </Show>

    </main>
  )
}

function ReplayFailure(props: { macro?: MacroRecord; replay: Replay; onOpen: (id: string, step: number) => void }) {
  const index = props.replay.stepIndex ?? 0
  const step = () => props.macro?.steps[index]
  const candidates = () => {
    const current = step()
    return current && "selectorCandidates" in current ? current.selectorCandidates : []
  }
  const action = () => step()?.kind ?? "unknown action"
  return (
    <div class="macro-failure" role="alert">
      <p><strong>{props.macro?.name ?? "Macro"}</strong> · step {index + 1} of {props.replay.total ?? 0} · {action()}</p>
      <p>{props.replay.reason ?? "Replay stopped."}</p>
      <Show when={candidates().length > 0}><p class="macro-candidates">Candidates: {candidates().map((candidate) => `${candidate.type}: ${candidate.value}`).join(" · ")}</p></Show>
      <Show when={props.macro}><Button variant="neutral" onClick={() => props.onOpen(props.macro!.id, index)}>Open in manager</Button></Show>
    </div>
  )
}

applyColorScheme()
render(() => <SidePanel />, document.getElementById("root")!)
