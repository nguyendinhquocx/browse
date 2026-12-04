// [browse-macro] Replays one macro step inside the page (SPEC-2026-12-02, Task 4). The background worker sends
// `{action: "macro.step", step}` after its write-ahead marker is durable; this script (a classic script, so no
// imports survive bundling — Vite inlines them) resolves the step's target through the recorded selector
// candidates, waits for it to be actionable, and replays the action with synthetic events. It answers
// `{ok: true}` (or the step's detail) / `{ok: false, error}` — the background turns a lost answer into an
// Interrupted run, since the page may have moved in the meantime.
//
// Synthetic events carry no `isTrusted`, so pages that check for real input reject them (the panel says so);
// that is inherent to replay without driving a real input device. The script lives in the extension's isolated
// world: the page can't see it, fake its messages (messages come only from the extension), or read the values
// it types.
import { macroUrlMatches, type MacroSelector, type MacroStep } from "../agent-relay/protocol"

/** The step target must be visible and enabled before the action replays; not found by then, the step fails. */
const ACTION_DEADLINE_MS = 10_000
const RESOLVE_POLL_MS = 150
const WAIT_POLL_MS = 150
/** A wait step's own timeout is capped here so a broken macro can't park a replay forever. */
const MAX_WAIT_MS = 60_000
/** How long a recorded navigation assert waits for an async SPA router to actually land. */
export let ASSERT_ARRIVAL_MS = 10_000
export function setAssertArrivalForTests(ms: number) { ASSERT_ARRIVAL_MS = ms }

type StepEnv = { readonly document: Document; readonly location: Location | { href: string; protocol?: string } }

/** How a step answered, beyond plain success (`navigating` tells the background a goto was issued). */
type StepDetail = { navigating?: string }

type Loaded = { __opencodeBrowserMacroRunner?: true }
if (!(globalThis as Loaded).__opencodeBrowserMacroRunner) {
  ;(globalThis as Loaded).__opencodeBrowserMacroRunner = true
  chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
    if (typeof message !== "object" || message === null) return
    if ((message as { action?: unknown }).action !== "macro.step") return
    const step = (message as { step?: unknown }).step
    runStep({ document, location }, step).then(
      (detail) => sendResponse({ ok: true, ...(detail ?? {}) }),
      (error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    )
    return true // the answer comes after the step's own waits, so the channel stays open
  })
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const STEP_KINDS: readonly MacroStep["kind"][] = ["click", "fill", "check", "select", "press", "wait", "navigation", "unsupported"]

function isStep(value: unknown): value is MacroStep {
  return typeof value === "object" && value !== null && typeof (value as MacroStep).kind === "string" &&
    STEP_KINDS.includes((value as MacroStep).kind) && (value as MacroStep).frame === "main"
}

/** Replays one step. Exports the environment so tests run it against a fixture document. */
export async function runStep(env: StepEnv, step: unknown): Promise<StepDetail | undefined> {
  if (!isStep(step)) throw new Error("Bước macro không hợp lệ")
  const href = env.location.href
  // Belt and braces: the background refuses to dispatch into the browser's own pages (and content scripts
  // never load there), so seeing one here means a message arrived from somewhere it shouldn't have.
  if (/^(chrome|edge|brave|opera|vivaldi|devtools):/i.test(href)) throw new Error(`Replay không chạy trên trang nội bộ của trình duyệt (${href.split(":")[0]}://)`)

  switch (step.kind) {
    case "click": {
      const el = await resolveActionable(env.document, step.selectorCandidates)
      if (!el) throw new Error(noTarget(step.selectorCandidates))
      performClick(el)
      return undefined
    }
    case "fill": {
      // Defense in depth: a redacted fill never carries a value (schema refuses non-empty), so it must be done
      // by the user; the background pauses the run before dispatching it.
      if (step.redacted === true) throw new Error("Giá trị đã che do bạn tự nhập, không phải replay")
      const el = await resolveActionable(env.document, step.selectorCandidates)
      if (!el) throw new Error(noTarget(step.selectorCandidates))
      performFill(el, step.value)
      return undefined
    }
    case "check": {
      const el = await resolveActionable(env.document, step.selectorCandidates)
      if (!el) throw new Error(noTarget(step.selectorCandidates))
      performCheck(el, step.checked)
      return undefined
    }
    case "select": {
      const el = await resolveActionable(env.document, step.selectorCandidates)
      if (!el) throw new Error(noTarget(step.selectorCandidates))
      performSelect(el, step.value)
      return undefined
    }
    case "press": {
      pressKey(env.document, step.key)
      return undefined
    }
    case "wait": {
      await performWait(env, step.condition, step.value, step.timeoutMs)
      return undefined
    }
    case "navigation": {
      if (step.mode === "goto") {
        if (!/^https?:/i.test(step.url)) throw new Error(`Replay không điều hướng tới ${step.url.split(":")[0]}: pages`)
        env.location.href = step.url
        return { navigating: "goto" }
      }
      if (step.mode === "assert") {
        // SPA routers often fetch data before they pushState, so the recorded landing may arrive a beat after the
        // click answers. Give it a bounded arrival window before declaring the page somewhere else.
        const deadline = Date.now() + ASSERT_ARRIVAL_MS
        while (!macroUrlMatches(env.location.href, step.url) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS))
        }
      }
      if (!macroUrlMatches(env.location.href, step.url))
        throw new Error(`Trang đang ở ${env.location.href}, mong đợi ${step.url}`)
      return undefined
    }
    case "unsupported":
      throw new Error(`Bước này chưa được ghi đủ nên không chạy lại được: ${step.reason}`)
  }
}

function noTarget(candidates: readonly MacroSelector[]): string {
  const described = candidates.map((candidate) => `${candidate.type} ${JSON.stringify(candidate.value)}`).join(", sau đó ")
  return `Không phần tử nào khớp trong ${ACTION_DEADLINE_MS / 1000}s (${described})`
}

/** Tries the recorded candidates in order — role first (survives DOM reordering), then css (the exact
 * fallback), text as recorded — and returns the first match that is visible and enabled. */
export async function resolveActionable(doc: Document, candidates: readonly MacroSelector[], deadlineMs = ACTION_DEADLINE_MS): Promise<Element | undefined> {
  const deadline = Date.now() + deadlineMs
  for (;;) {
    for (const candidate of candidates) {
      const el = matchCandidate(doc, candidate)
      if (el && actionable(el)) return el
    }
    if (Date.now() >= deadline) return undefined
    await sleep(RESOLVE_POLL_MS)
  }
}

/** Unescapes the `[name="…"]` suffix of a Rust selector-grammar role candidate (JSON string escaping). */
function unescapeName(escaped: string): string {
  try {
    return JSON.parse(`"${escaped}"`) as string
  } catch {
    return escaped
  }
}

export function matchCandidate(doc: Document, candidate: MacroSelector): Element | undefined {
  switch (candidate.type) {
    case "css":
      try {
        return doc.querySelector(candidate.value) ?? undefined
      } catch {
        return undefined // an invalid recorded selector just doesn't match
      }
    case "role": {
      // Rust recorder value follows the browse-page selector grammar: "role=button" or
      // "role=button[name=\"Save\"]" (macros.rs CandidateKind::Role, target.rs:416). Also accept a bare
      // role ("button") so hand-written macros stay replayable.
      let raw = candidate.value
      if (raw.startsWith("role=")) raw = raw.slice(5)
      const bracket = /^([^\[]+)\[name="((?:[^"\\]|\\.)*)"\]$/.exec(raw)
      const role = (bracket ? bracket[1] : raw).trim()
      const name = bracket ? unescapeName(bracket[2]) : undefined
      if (!role) return undefined
      for (const el of doc.querySelectorAll("*")) if (roleMatches(el, role) && (name === undefined || nameMatches(doc, el, name))) return el
      return undefined
    }
    case "text": {
      // The innermost element whose own text is exactly the recorded text (a wrapper's textContent contains
      // its children's, so both would match).
      let first: Element | undefined
      for (const el of doc.querySelectorAll("*")) {
        if (textOf(el) !== candidate.value) continue
        first ??= el
        let wraps = false
        for (const child of el.querySelectorAll("*")) if (textOf(child) === candidate.value) wraps = true
        if (!wraps) return el
      }
      return first
    }
  }
}

function textOf(el: Element): string {
  return (el.textContent ?? "").trim()
}

const IMPLICIT_TEXTBOX_TYPES = new Set(["text", "email", "password", "search", "tel", "url", "number"])

/** The role a sighted helper would announce: an explicit `role` attribute, or the tag's implicit role for the
 * common cases recorded macros hit. */
export function roleMatches(el: Element, role: string): boolean {
  const explicit = el.getAttribute("role")
  if (explicit) return explicit.trim().split(/\s+/)[0] === role
  const tag = el.tagName.toLowerCase()
  const implicit = (() => {
    if (tag === "button" || tag === "summary") return "button"
    if (tag === "a" || tag === "area") return el.hasAttribute("href") ? "link" : undefined
    if (tag === "input") {
      const type = (el.getAttribute("type") ?? "text").toLowerCase()
      if (type === "checkbox") return "checkbox"
      if (type === "radio") return "radio"
      if (type === "button" || type === "submit" || type === "reset" || type === "image") return "button"
      return IMPLICIT_TEXTBOX_TYPES.has(type) ? "textbox" : undefined
    }
    if (tag === "textarea") return "textbox"
    if (tag === "select") return el.hasAttribute("multiple") ? "listbox" : "combobox"
    if (tag === "option") return "option"
    if (tag === "img" && (el.getAttribute("alt") ?? "") !== "") return "img"
    if (/^h[1-6]$/.test(tag)) return "heading"
    return undefined
  })()
  return implicit === role
}

/** The accessible name, close enough for recorded targets: aria-labelledby, aria-label, a `<label for>`, or
 * the element's own text. */
function nameMatches(doc: Document, el: Element, name: string): boolean {
  const labelledby = el.getAttribute("aria-labelledby")
  if (labelledby) {
    const text = labelledby
      .split(/\s+/)
      .map((id) => doc.getElementById(id)?.textContent ?? "")
      .join(" ")
      .trim()
    if (text) return text.toLowerCase() === name.trim().toLowerCase()
  }
  const aria = el.getAttribute("aria-label")
  if (aria && aria.trim()) return aria.trim().toLowerCase() === name.trim().toLowerCase()
  const id = el.getAttribute("id")
  if (id) {
    try {
      const label = doc.querySelector(`label[for="${CSS.escape(id)}"]`)?.textContent
      if (label && label.trim()) return label.trim().toLowerCase() === name.trim().toLowerCase()
    } catch {
      // A document without querySelector for labels (or CSS.escape) falls through to the element's text.
    }
  }
  return textOf(el).toLowerCase() === name.trim().toLowerCase()
}

/** Visible (has boxes on screen, not hidden) and enabled (not `disabled`, not aria-disabled/hidden). */
export function actionable(el: Element): boolean {
  if ((el as HTMLInputElement).disabled === true) return false
  if (el.getAttribute("aria-disabled") === "true" || el.getAttribute("aria-hidden") === "true") return false
  if (el.getClientRects().length === 0) return false
  if (typeof getComputedStyle === "function") {
    const style = getComputedStyle(el)
    if (style.visibility === "hidden" || style.display === "none") return false
  }
  return true
}

/** The event options every replayed input carries: it behaves like a real interaction bubbling from the target. */
function baseOptions(): EventInit {
  return { bubbles: true, cancelable: true, composed: true, ...(typeof window !== "undefined" ? { view: window } : {}) }
}

function dispatchInputAndChange(el: Element) {
  el.dispatchEvent(new InputEvent("input", { ...baseOptions() }))
  el.dispatchEvent(new Event("change", { ...baseOptions() }))
}

export function performClick(el: Element) {
  if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center" })
  const options = { ...baseOptions(), button: 0 }
  if (typeof PointerEvent === "function") {
    el.dispatchEvent(new PointerEvent("pointerdown", { ...options, pointerId: 1, isPrimary: true, pointerType: "mouse", buttons: 1 }))
    el.dispatchEvent(new MouseEvent("mousedown", options))
    el.dispatchEvent(new PointerEvent("pointerup", { ...options, pointerId: 1, isPrimary: true, pointerType: "mouse", buttons: 1 }))
  }
  el.dispatchEvent(new MouseEvent("mouseup", options))
  el.dispatchEvent(new MouseEvent("click", { ...options, detail: 1 }))
}

export function performFill(el: Element, value: string) {
  const tag = el.tagName.toLowerCase()
  let readBack = () => (el as HTMLInputElement).value
  if (tag === "input" || tag === "textarea") {
    const input = el as HTMLInputElement
    // React and friends track their value through the native setter, so a plain `el.value =` write would
    // leave their state (and the page's behavior) stale.
    const proto = tag === "input"
      ? (typeof HTMLInputElement === "function" ? HTMLInputElement.prototype : undefined)
      : (typeof HTMLTextAreaElement === "function" ? HTMLTextAreaElement.prototype : undefined)
    const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : undefined
    if (setter) setter.call(el, value)
    else input.value = value
  } else if ((el as HTMLElement).isContentEditable === true) {
    ;(el as HTMLElement).textContent = value
    readBack = () => (el as HTMLElement).textContent ?? ""
  } else if ("value" in el) {
    ;(el as unknown as { value: string }).value = value
  } else {
    throw new Error(`Không điền vào được phần tử này (<${tag}>)`)
  }
  dispatchInputAndChange(el)
  const after = readBack()
  if (after !== value) throw new Error(`Giá trị không giữ được sau khi điền (đang đọc ${JSON.stringify(after)})`)
}

export function performCheck(el: Element, checked: boolean) {
  const box = el as HTMLInputElement
  if (typeof box.checked !== "boolean") throw new Error(`Không tick được phần tử này (<${el.tagName.toLowerCase()}>)`)
  if (box.checked !== checked) {
    box.checked = checked
    dispatchInputAndChange(el)
  }
  if (box.checked !== checked) throw new Error(`Checkbox không nhận ${checked ? "lệnh tick" : "lệnh bỏ tick"}`)
}

export function performSelect(el: Element, value: string) {
  const select = el as HTMLSelectElement
  if (!select.options || typeof select.value !== "string") throw new Error(`Không chọnđược phần tử này (<${el.tagName.toLowerCase()}>)`)
  const options = Array.from(select.options)
  if (!options.some((option) => option.value === value)) {
    const available = options.slice(0, 5).map((option) => JSON.stringify(option.value)).join(", ")
    throw new Error(`Không có lựa chọn ${JSON.stringify(value)} trên select này (có ${available}${options.length > 5 ? ", …" : ""})`)
  }
  select.value = value
  dispatchInputAndChange(el)
  if (select.value !== value) throw new Error(`Select không nhận ${JSON.stringify(value)}`)
}

const KEY_CODES: Record<string, number> = {
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Space: 32, " ": 32,
  ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34,
}

function keyInfo(raw: string): { key: string; code: string; keyCode: number; printable: boolean } {
  const named = KEY_CODES[raw]
  if (named !== undefined) return { key: raw === " " ? " " : raw === "Space" ? " " : raw, code: raw === " " ? "Space" : raw, keyCode: named, printable: raw === "Enter" }
  if (raw.length === 1) {
    const upper = raw.toUpperCase()
    if (/[A-Z]/.test(upper)) return { key: raw, code: `Key${upper}`, keyCode: upper.charCodeAt(0), printable: true }
    if (/[0-9]/.test(raw)) return { key: raw, code: `Digit${raw}`, keyCode: raw.charCodeAt(0), printable: true }
    return { key: raw, code: raw, keyCode: raw.charCodeAt(0), printable: true }
  }
  return { key: raw, code: raw, keyCode: 0, printable: false }
}

/** Presses the key on the focused element (the page body if nothing is focused): keydown, the legacy keypress
 * for the keys that historically raised it, keyup — with `keyCode`/`which` set, which the constructor leaves 0. */
export function pressKey(doc: Document, raw: string) {
  const target = doc.activeElement ?? doc.body
  if (!target) throw new Error("Không có phần tử để bấm phím")
  const info = keyInfo(raw)
  const types = info.printable ? ["keydown", "keypress", "keyup"] : ["keydown", "keyup"]
  for (const type of types) {
    const event = new KeyboardEvent(type, { ...baseOptions(), key: info.key, code: info.code })
    Object.defineProperty(event, "keyCode", { get: () => info.keyCode })
    Object.defineProperty(event, "which", { get: () => info.keyCode })
    target.dispatchEvent(event)
  }
}

async function performWait(env: StepEnv, condition: "url" | "selector", value: string, timeoutMs: number): Promise<void> {
  const timeout = Math.min(Math.max(timeoutMs, 0), MAX_WAIT_MS)
  const deadline = Date.now() + timeout
  for (;;) {
    if (condition === "url") {
      if (macroUrlMatches(env.location.href, value)) return
    } else if (matchCandidate(env.document, { type: "css", value })) return
    if (Date.now() >= deadline) throw new Error(`Điều kiện không thỏa trong ${timeout}ms (${condition} ${JSON.stringify(value)})`)
    await sleep(WAIT_POLL_MS)
  }
}
