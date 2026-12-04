import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { render } from "solid-js/web"
import { Button } from "@opencode/ui/button"
import { macroFromJson, type MacroRecord, type MacroSelector, type MacroStep } from "../agent-relay/protocol"
import type { DirectState } from "../background/macro-recording"
import { applyColorScheme, Brand } from "./ui"
import "./pages.css"
import "./macros.css"

const MAX_IMPORT_BYTES = 1_048_576
const EXPORT_SCHEMA_VERSION = 1

type StepDraft = { selector?: string; value?: string }
type UiStatus = { relay?: string; recording?: { state: string; stepCount: number }; replay?: { macroId?: string; status?: string; stepIndex?: number; total?: number; reason?: string }; direct?: DirectState }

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
      setNotice(`Đã khởi chạy “${macro.name}”.`)
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setBusy(false); await refreshStatus() }
  }

  const remove = async (macro: MacroRecord) => {
    if (!window.confirm(`Xoá “${macro.name}”? Không thể hoàn tác.`)) return
    setError(""); setNotice("")
    try {
      await request("delete", { id: macro.id })
      setDeepLink(undefined)
      setNotice(`Đã xoá “${macro.name}”.`)
      await load()
      requestAnimationFrame(() => listElement?.focus())
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
  }

  const exportMacros = () => {
    if (!window.confirm("Macro có thể chứa giá trị đã nhập và URL nhạy cảm. Chỉ xuất tới nơi bạn tin tưởng. Tiếp tục?")) return
    const data = JSON.stringify({ schemaVersion: EXPORT_SCHEMA_VERSION, macros: macros() }, null, 2)
    const url = URL.createObjectURL(new Blob([data], { type: "application/json" }))
    const anchor = document.createElement("a")
    anchor.href = url
    anchor.download = "browse-macros.json"
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    setNotice("Đã xuất macro. File có thể chứa giá trị nhạy cảm.")
    setError("")
  }

  const importMacros = async (file?: File) => {
    if (!file) return
    setError(""); setNotice("")
    if (file.size > MAX_IMPORT_BYTES) {
      setError(`File nhập quá lớn. Kích thước tối đa là ${MAX_IMPORT_BYTES / 1024} KB.`)
      fileInput.value = ""
      return
    }
    try {
      let parsed: unknown
      try { parsed = JSON.parse(await file.text()) }
      catch { throw new Error("JSON macro không hợp lệ. Hãy chọn file export macro của browse.") }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as { schemaVersion?: unknown }).schemaVersion !== EXPORT_SCHEMA_VERSION || !Array.isArray((parsed as { macros?: unknown }).macros))
        throw new Error("Cấu trúc file macro sai. Cần { schemaVersion: 1, macros: [...] }.")
      const records = (parsed as { macros: unknown[] }).macros.map((value) => macroFromJson(value))
      const seen = new Set<string>()
      for (const record of records) {
        if (seen.has(record.id) || macros().some((existing) => existing.id === record.id))
          throw new Error(`Trùng id macro: ${record.id}. Xoá hoặc đổi tên macro đang có trước khi nhập.`)
        seen.add(record.id)
      }
      if (records.length === 0) throw new Error("File nhập không có macro nào.")
      // One atomic mutation: duplicate ids (against the batch and the live store) and the caps are checked before
      // anything is written, so a mid-import failure can't leave a partial import behind.
      await request<{ imported: number }>("save-all", { macros: records })
      setNotice(`Đã nhập ${records.length} macro.`)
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
      setError("Selector không được để trống. Giữ bản nháp và nhập selector trước khi lưu.")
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
      setNotice("Đã lưu bước. Chạy lại macro sẽ bắt đầu từ bước 1 và có thể lặp lại tác động đã làm.")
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
  // The Ghi summary describes the owner's direct recorder; an active agent recording takes the row instead.
  const ghiSummary = () => {
    if (status().recording?.state === "active") return "Agent đang ghi"
    const d = status().direct
    if (d?.phase === "recording" || d?.phase === "reconnecting") return `Đang ghi · ${d.stepCount} bước`
    if (d?.phase === "starting") return "Đang bắt đầu"
    if (d?.draft) return "Chờ xử lý bản ghi"
    return "Rảnh"
  }

  return (
    <main class="macro-app macro-manager">
      <Brand page="Macros" end={<a class="link" href={chrome.runtime.getURL("settings.html")}>Cài đặt</a>} />
      <header class="macro-manager-header">
        <h1>Quản lý macro</h1>
        <p class="macro-subtitle">Xem và sửa các flow trình duyệt đã ghi.</p>
      </header>
      <div class="macro-manager-toolbar">
        <Button variant="neutral" onClick={exportMacros} disabled={macros().length === 0}>Xuất JSON</Button>
        <Button variant="neutral" onClick={() => fileInput.click()}>Nhập JSON</Button>
        <input ref={fileInput} class="sr-only" type="file" accept="application/json,.json" aria-label="Chọn file JSON macro" onChange={(event) => void importMacros(event.currentTarget.files?.[0])} />
        <span class="macro-status-summary">Relay: {status().relay === "connected" ? "Đã kết nối" : "Đã ngắt kết nối"} · Ghi: {ghiSummary()}</span>
      </div>
      <Show when={status().replay?.status === "interrupted"}><p class="macro-warning" role="status">Replay đang bị gián đoạn. Bấm Dừng trong Side Panel trước khi chạy macro khác.</p></Show>
      <Show when={error()}><div class="macro-alert" role="alert">{error()}</div></Show>
      <Show when={notice()}><p class="macro-notice" role="status">{notice()}</p></Show>
      <section ref={listElement} class="macro-manager-list" aria-label="Macro đã lưu" tabindex="-1">
        <Show when={!loading()} fallback={<p class="macro-muted">Đang tải macro…</p>}>
          <Show when={macroList().length > 0} fallback={<p class="macro-empty">Chưa có macro nào. Ghi một demo hoặc bảo agent ghi các thao tác được hỗ trợ, rồi lưu lại các bước.</p>}>
            <For each={macroList()}>{(macro) => (
              <article class="macro-card" data-deep-link={macroIsDeepLinked(macro) ? "true" : undefined}>
                <div class="macro-manager-actions">
                  <div>
                    <h2>{macro.name || "Macro chưa đặt tên"}</h2>
                    <p class="macro-url">{macro.startUrl}</p>
                    <p class="macro-count">{macro.steps.length} bước · Tạo lúc {new Date(macro.createdAt).toLocaleString()}</p>
                  </div>
                  <div class="macro-manager-buttons">
                    <Button
                      variant="neutral"
                      onClick={() => void run(macro)}
                      disabled={busy() || status().replay?.status === "running" || status().replay?.status === "waiting-input" || status().replay?.status === "interrupted" || !!macro.incomplete}
                      title={macro.incomplete ? "Ghi lại macro để chạy" : undefined}
                    >Chạy</Button>
                    <Button variant="danger" onClick={() => void remove(macro)}>Xoá</Button>
                  </div>
                </div>
                <Show when={macro.incomplete}>
                  <p class="macro-warning">Bản ghi chưa hoàn chỉnh: {macro.incomplete?.reasons.join("; ")} — bản thiếu bước không chạy lại được, hãy ghi lại macro.</p>
                </Show>
                <details open={macroIsDeepLinked(macro)} onToggle={(event) => { if (event.currentTarget.open) selectMacro(macro) }}>
                  <summary>Xem các bước</summary>
                  <div class="macro-step-editor">
                    <h3>{macro.name} · các bước</h3>
                    <table class="macro-step-table">
                      <thead><tr><th scope="col">Bước</th><th scope="col">Thao tác</th><th scope="col">Selector / giá trị</th><th scope="col">Hành động</th></tr></thead>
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
                                <Show when={selector} fallback={<span class="macro-muted">Không có selector</span>}>
                                  <label class="sr-only" for={`${key}-selector`}>Selector của bước {stepIndex() + 1}</label>
                                  <input id={`${key}-selector`} value={draft()?.selector ?? selector?.value ?? ""} onInput={(event) => setDraftOrEmpty(key, "selector", event.currentTarget.value)} aria-label={`Selector của bước ${stepIndex() + 1}`} />
                                </Show>
                                <Show when={editableValue(step)}>
                                  <label class="sr-only" for={`${key}-value`}>Giá trị của bước {stepIndex() + 1}</label>
                                  <input id={`${key}-value`} value={draft()?.value ?? stepValue(step) ?? ""} onInput={(event) => setDraftOrEmpty(key, "value", event.currentTarget.value)} aria-label={`Giá trị của bước ${stepIndex() + 1}`} placeholder="Giá trị" />
                                </Show>
                                <Show when={step.kind === "fill" && step.redacted === true}><span class="macro-muted">Đã che · nhập trên tab replay</span></Show>
                                {step.kind === "unsupported" ? <span class="macro-warning">{step.reason}</span> : null}
                                {step.kind === "press" ? <code>{step.key}</code> : null}
                              </td>
                              <td>
                                <div class="macro-step-actions">
                                  <Button variant="neutral" size="small" onClick={() => void saveStep(macro, stepIndex())} disabled={!draft() || savingKey() === key}>{savingKey() === key ? "Đang lưu…" : "Lưu"}</Button>
                                  <Button variant="ghost" size="small" onClick={() => cancelDraft(key)} disabled={!draft()}>Huỷ</Button>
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
