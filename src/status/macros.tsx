import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { render } from "solid-js/web"
import { Button } from "@opencode/ui/button"
import { macroFromJson, type MacroRecord, type MacroSelector, type MacroStep } from "../agent-relay/protocol"
import { applyColorScheme, Brand } from "./ui"
import "./pages.css"
import "./macros.css"

const MAX_IMPORT_BYTES = 1_048_576
const EXPORT_SCHEMA_VERSION = 1

type StepDraft = { selector?: string; value?: string }
type UiStatus = { relay?: string; recording?: { state: string; stepCount: number }; replay?: { macroId?: string; status?: string; stepIndex?: number; total?: number; reason?: string } }

async function request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
  const result = await chrome.runtime.sendMessage({ action: "macro.ui", method, params })
  if (result?.error) throw new Error(result.error)
  return result as T
}

const stepValue = (step: MacroStep): string | undefined => "value" in step ? step.value : undefined
const selectorsOf = (step: MacroStep): MacroSelector[] => "selectorCandidates" in step ? step.selectorCandidates : []
const canEditValue = (step: MacroStep): step is Extract<MacroStep, { kind: "fill" | "select" }> => step.kind === "fill" || step.kind === "select"
const draftKey = (macroId: string, stepIndex: number) => `${macroId}:${stepIndex}`

function MacrosPage() {
  const [macros, setMacros] = createSignal<MacroRecord[]>([])
  const [status, setStatus] = createSignal<UiStatus>({})
  const [error, setError] = createSignal("")
  const [notice, setNotice] = createSignal("")
  const [loading, setLoading] = createSignal(true)
  const [busy, setBusy] = createSignal(false)
  const [drafts, setDrafts] = createSignal<Record<string, StepDraft>>({})
  const [savingKey, setSavingKey] = createSignal("")
  const [deepLink, setDeepLink] = createSignal<{ macroId: string; step: number }>()
  let listElement: HTMLElement | undefined
  let fileInput!: HTMLInputElement
  let focusTimer: ReturnType<typeof setTimeout> | undefined

  const load = async () => {
    try {
      const result = await request<{ macros: unknown[] }>("list")
      const valid: MacroRecord[] = []
      for (const item of result.macros ?? []) {
        try { valid.push(macroFromJson(item)) } catch { /* Ignore invalid persisted entries instead of breaking the manager. */ }
      }
      setMacros(valid.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id)))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }

  const statusPoll = { current: false }
  const refreshStatus = async () => {
    // Single-flight like the Side Panel's refresh: overlapping rounds would queue behind a slow status call.
    if (statusPoll.current) return
    statusPoll.current = true
    try { setStatus(await request<UiStatus>("status")) }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { statusPoll.current = false }
  }

  const focusDeepLink = () => {
    const target = deepLink()
    if (!target) return
    const element = document.getElementById(`macro-step-${CSS.escape(draftKey(target.macroId, target.step - 1))}`)
    if (!element) return
    element.scrollIntoView({ block: "center", behavior: "smooth" })
    const input = element.querySelector<HTMLElement>("input, button")
    input?.focus()
  }

  onMount(() => {
    void load()
    void refreshStatus()
    const poll = setInterval(() => void refreshStatus(), 1200)
    const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === "local" && "macroStore" in changes) void load()
    }
    chrome.storage.onChanged.addListener(changed)
    const params = new URLSearchParams(location.hash.slice(1))
    const macroId = params.get("macro")
    const rawStep = Number(params.get("step"))
    if (macroId && Number.isInteger(rawStep) && rawStep > 0) setDeepLink({ macroId, step: rawStep })
    onCleanup(() => {
      clearInterval(poll)
      clearTimeout(focusTimer)
      chrome.storage.onChanged.removeListener(changed)
    })
  })

  // Once records have loaded, reveal and focus a valid deep-linked step. Invalid/stale links fall back to the list.
  const selectMacro = (macro: MacroRecord) => {
    if (deepLink()?.macroId !== macro.id) setDeepLink(undefined)
  }
  const macroIsDeepLinked = (macro: MacroRecord) => deepLink()?.macroId === macro.id
  const lastFocusedLink = { value: "" }
  const run = async (macro: MacroRecord) => {
    setBusy(true); setError(""); setNotice("")
    try {
      await request("run", { action: "start", macroId: macro.id })
      setNotice(`Started “${macro.name}”.`)
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(false); await refreshStatus() }
  }

  const remove = async (macro: MacroRecord) => {
    if (!window.confirm(`Delete “${macro.name}”? This cannot be undone.`)) return
    setError(""); setNotice("")
    try {
      await request("delete", { id: macro.id })
      setDeepLink(undefined)
      setNotice(`Deleted “${macro.name}”.`)
      await load()
      requestAnimationFrame(() => listElement?.focus())
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
  }

  const exportMacros = () => {
    if (!window.confirm("Macros may contain typed values and sensitive URLs. Export only to a location you trust. Continue?")) return
    const data = JSON.stringify({ schemaVersion: EXPORT_SCHEMA_VERSION, macros: macros() }, null, 2)
    const url = URL.createObjectURL(new Blob([data], { type: "application/json" }))
    const anchor = document.createElement("a")
    anchor.href = url
    anchor.download = "browse-macros.json"
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    setNotice("Exported macros. The file may contain sensitive values.")
    setError("")
  }

  const importMacros = async (file?: File) => {
    if (!file) return
    setError(""); setNotice("")
    if (file.size > MAX_IMPORT_BYTES) {
      setError(`Import is too large. Maximum size is ${MAX_IMPORT_BYTES / 1024} KB.`)
      fileInput.value = ""
      return
    }
    try {
      let parsed: unknown
      try { parsed = JSON.parse(await file.text()) }
      catch { throw new Error("Invalid macro JSON. Select a valid browse macro export.") }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as { schemaVersion?: unknown }).schemaVersion !== EXPORT_SCHEMA_VERSION || !Array.isArray((parsed as { macros?: unknown }).macros))
        throw new Error("Invalid macro file schema. Expected { schemaVersion: 1, macros: [...] }.")
      const records = (parsed as { macros: unknown[] }).macros.map((value) => macroFromJson(value))
      const seen = new Set<string>()
      for (const record of records) {
        if (seen.has(record.id) || macros().some((existing) => existing.id === record.id))
          throw new Error(`Duplicate macro id: ${record.id}. Delete or rename the existing macro before importing.`)
        seen.add(record.id)
      }
      if (records.length === 0) throw new Error("The import file contains no macros.")
      // One atomic mutation: duplicate ids (against the batch and the live store) and the caps are checked before
      // anything is written, so a mid-import failure can't leave a partial import behind.
      await request<{ imported: number }>("save-all", { macros: records })
      setNotice(`Imported ${records.length} macro${records.length === 1 ? "" : "s"}.`)
      await load()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { fileInput.value = "" }
  }

  const updateDraft = (key: string, patch: StepDraft) => setDrafts((current) => ({ ...current, [key]: { ...current[key], ...patch } }))
  const cancelDraft = (key: string) => setDrafts((current) => {
    const next = { ...current }
    delete next[key]
    return next
  })

  const saveStep = async (macro: MacroRecord, stepIndex: number) => {
    const key = draftKey(macro.id, stepIndex)
    const draft = drafts()[key]
    if (!draft) return
    if (draft.selector !== undefined && !draft.selector.trim()) {
      setError("Selector cannot be empty. Keep the draft and enter a selector before saving.")
      return
    }
    const steps = macro.steps.slice()
    const original = steps[stepIndex]!
    let updated: MacroStep = original
    if (draft.selector !== undefined && selectorsOf(original).length > 0) {
      const selectorCandidates = selectorsOf(original).map((candidate, index) => index === 0 ? { ...candidate, value: draft.selector! } : candidate)
      updated = { ...original, selectorCandidates } as MacroStep
    }
    if (draft.value !== undefined && canEditValue(updated)) updated = { ...updated, value: draft.value }
    steps[stepIndex] = updated
    setSavingKey(key); setError(""); setNotice("")
    try {
      // Written inside the store's mutation queue against the latest record — a concurrent delete or an edit from the
      // relay side is not silently overwritten (an absent macro refuses the write).
      const saved = await request<{ macro: MacroRecord }>("update-step", { macroId: macro.id, stepIndex, step: updated })
      setMacros((current) => current.map((entry) => entry.id === saved.macro.id ? saved.macro : entry))
      cancelDraft(key)
      setNotice("Step saved. Running the macro again starts at step 1 and may repeat side effects.")
    } catch (cause) {
      // Draft remains visible so a quota/validation failure does not erase the user's edits.
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setSavingKey("") }
  }

  const setDraftOrEmpty = (key: string, field: keyof StepDraft, value: string) => updateDraft(key, { [field]: value })
  const editableValue = (step: MacroStep) => canEditValue(step) && !(step.kind === "fill" && step.redacted === true)

  // A stale hash should not point at an unrelated step; reset it to the manager list.
  createEffect(() => {
    const target = deepLink()
    if (!target || loading()) return
    const macro = macros().find((entry) => entry.id === target.macroId)
    if (!macro || target.step > macro.steps.length) {
      setDeepLink(undefined)
      return
    }
    if (lastFocusedLink.value !== `${target.macroId}:${target.step}`) {
      lastFocusedLink.value = `${target.macroId}:${target.step}`
      clearTimeout(focusTimer)
      focusTimer = setTimeout(focusDeepLink, 80)
    }
  })
  const macroList = () => macros()

  return (
    <main class="macro-app macro-manager">
      <Brand page="Macros" end={<a class="link" href={chrome.runtime.getURL("settings.html")}>Settings</a>} />
      <header class="macro-manager-header">
        <h1>Manage macros</h1>
        <p class="macro-subtitle">Inspect and edit recorded browser flows.</p>
      </header>
      <div class="macro-manager-toolbar">
        <Button variant="neutral" onClick={exportMacros} disabled={macros().length === 0}>Export JSON</Button>
        <Button variant="neutral" onClick={() => fileInput.click()}>Import JSON</Button>
        <input ref={fileInput} class="sr-only" type="file" accept="application/json,.json" aria-label="Choose a macro JSON file" onChange={(event) => void importMacros(event.currentTarget.files?.[0])} />
        <span class="macro-status-summary">Relay: {status().relay === "connected" ? "Connected" : "Disconnected"} · Recording: {status().recording?.state === "active" ? `Recording ${status().recording?.stepCount ?? 0} steps` : status().recording?.state === "lost" ? "Lost" : status().recording?.state === "unknown" ? "Unavailable" : status().recording ? "Idle" : "Checking"}</span>
      </div>
      <Show when={status().replay?.status === "interrupted"}><p class="macro-warning" role="status">Replay is interrupted. Use Stop in the Side Panel before starting another macro.</p></Show>
      <Show when={error()}><div class="macro-alert" role="alert">{error()}</div></Show>
      <Show when={notice()}><p class="macro-notice" role="status">{notice()}</p></Show>
      <section ref={listElement} class="macro-manager-list" aria-label="Saved macros" tabindex="-1">
        <Show when={!loading()} fallback={<p class="macro-muted">Loading macros…</p>}>
          <Show when={macroList().length > 0} fallback={<p class="macro-empty">No macros yet. Record a demo or ask the agent to record supported actions, then save the steps.</p>}>
            <For each={macroList()}>{(macro) => (
              <article class="macro-card" data-deep-link={macroIsDeepLinked(macro) ? "true" : undefined}>
                <div class="macro-manager-actions">
                  <div>
                    <h2>{macro.name || "Untitled macro"}</h2>
                    <p class="macro-url">{macro.startUrl}</p>
                    <p class="macro-count">{macro.steps.length} steps · Created {new Date(macro.createdAt).toLocaleString()}</p>
                  </div>
                  <div class="macro-manager-buttons">
                    <Button variant="neutral" onClick={() => void run(macro)} disabled={busy() || status().replay?.status === "running" || status().replay?.status === "waiting-input" || status().replay?.status === "interrupted"}>Run</Button>
                    <Button variant="danger" onClick={() => void remove(macro)}>Delete</Button>
                  </div>
                </div>
                <Show when={macro.incomplete}><p class="macro-warning">Incomplete recording: {macro.incomplete?.reasons.join("; ")}</p></Show>
                <details open={macroIsDeepLinked(macro)} onToggle={(event) => { if (event.currentTarget.open) selectMacro(macro) }}>
                  <summary>View steps</summary>
                  <div class="macro-step-editor">
                    <h3>{macro.name} · steps</h3>
                    <table class="macro-step-table">
                      <thead><tr><th scope="col">Step</th><th scope="col">Action</th><th scope="col">Selector / value</th><th scope="col">Actions</th></tr></thead>
                      <tbody>
                        <For each={macro.steps}>{(step, stepIndex) => {
                          const key = draftKey(macro.id, stepIndex())
                          const selector = selectorsOf(step)[0]
                          const draft = () => drafts()[key]
                          return (
                            <tr id={`macro-step-${CSS.escape(key)}`}>
                              <td>{stepIndex() + 1}</td>
                              <td>{step.kind}</td>
                              <td>
                                <Show when={selector} fallback={<span class="macro-muted">No selector</span>}>
                                  <label class="sr-only" for={`${key}-selector`}>Step {stepIndex() + 1} selector</label>
                                  <input id={`${key}-selector`} value={draft()?.selector ?? selector?.value ?? ""} onInput={(event) => setDraftOrEmpty(key, "selector", event.currentTarget.value)} aria-label={`Step ${stepIndex() + 1} selector`} />
                                </Show>
                                <Show when={editableValue(step)}>
                                  <label class="sr-only" for={`${key}-value`}>Step {stepIndex() + 1} value</label>
                                  <input id={`${key}-value`} value={draft()?.value ?? stepValue(step) ?? ""} onInput={(event) => setDraftOrEmpty(key, "value", event.currentTarget.value)} aria-label={`Step ${stepIndex() + 1} value`} placeholder="Value" />
                                </Show>
                                <Show when={step.kind === "fill" && step.redacted === true}><span class="macro-muted">Redacted · enter on the replay tab</span></Show>
                                {step.kind === "unsupported" ? <span class="macro-warning">{step.reason}</span> : null}
                                {step.kind === "press" ? <code>{step.key}</code> : null}
                              </td>
                              <td>
                                <div class="macro-step-actions">
                                  <Button variant="neutral" size="small" onClick={() => void saveStep(macro, stepIndex())} disabled={!draft() || savingKey() === key}>{savingKey() === key ? "Saving…" : "Save"}</Button>
                                  <Button variant="ghost" size="small" onClick={() => cancelDraft(key)} disabled={!draft()}>Cancel</Button>
                                </div>
                              </td>
                            </tr>
                          )
                        }}</For>
                      </tbody>
                    </table>
                  </div>
                </details>
              </article>
            )}</For>
          </Show>
        </Show>
      </section>
    </main>
  )
}

applyColorScheme()
render(() => <MacrosPage />, document.getElementById("root")!)
