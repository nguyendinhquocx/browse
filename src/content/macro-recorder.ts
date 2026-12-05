// [browse-direct-recording] The extension-native capture recorder (SPEC-2026-12-04, T1). The background injects
// this script into the target tab ONLY after the user pressed Ghi in the Side Panel — it never loads at idle, and
// it is a separate bundle from `content-macro.js` (the replay runner), which stays as it is. The recorder lives in
// the extension's isolated world: the page cannot see its listeners, forge its messages (the worker validates the
// sender envelope), or read the values it captures.
//
// Contract with the worker:
//   worker → content: { action: "macro.record.init", sessionId, mode: "main" | "sub" } arms the listeners;
//   worker → content: { action: "macro.record.stop", sessionId } drains the outbox and tears everything down;
//   content → worker: { action: "macro.record", sessionId, type, eventId, seq, ... } — one message per recorded
//   fact, answered `{ ok: true }` only after the worker's durable draft write, so an un-ACKed step is known-lost.
//
// Trusted-input boundary: every DOM event is checked for `isTrusted` here (the worker cannot re-verify it — it
// validates the envelope instead). Password fills are redacted at capture (`value: ""`, `redacted: true`); fill
// steps for the same target merge until the user moves on, blurs, presses Enter, or the document unloads.
import type { MacroSelector, MacroStep } from "../agent-relay/protocol"

/** Guard so a re-injection into the same document keeps the first copy (like the replay runner). */
type Loaded = { __opencodeBrowserMacroRecorder?: true }
if (!(globalThis as Loaded).__opencodeBrowserMacroRecorder) {
  ;(globalThis as Loaded).__opencodeBrowserMacroRecorder = true
  installRecorder()
}

/** The window Chrome allows a page's unload handlers; the outbox drain at Stop stays far below it. */
const DRAIN_MS = 2_000
/** A send the worker could not take (it was waking up) is retried briefly, in order, before it is declared lost. */
const RETRY_MS = 350
const RETRY_ATTEMPTS = 6
/** A trusted click and its same-turn checkbox/radio change are one gesture; separate clicks are never deduped. */
const GESTURE_MS = 350

type OutboxItem = { eventId: string; seq: number; body: Record<string, unknown> }

type Mode = "main" | "sub"

type State = {
  sessionId: string
  mode: Mode
  armed: boolean
  stopped: boolean
  seq: number
  outbox: OutboxItem[]
  sending: boolean
  /** The fill captured for the target the user is still typing into; flushed before the next different step. */
  pendingFill?: { el: Element; step: MacroStep }
  /** The trusted click just recorded, so a following checkbox/radio `change` (same toggle) is not doubled. */
  lastClick?: { el: Element; at: number }
  /** Sub frames report their first interaction once, then stay silent. */
  subReported: boolean
  documentId?: string
  /** DOM listeners are removed on Stop/Discard, not merely made inert. */
  cleanup: Array<() => void>
}

let state: State | undefined

function installRecorder() {
  chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
    if (typeof message !== "object" || message === null) return
    const action = (message as { action?: unknown }).action
    if (action === "macro.record.init") {
      const sessionId = (message as { sessionId?: unknown }).sessionId
      const mode = (message as { mode?: unknown }).mode
      const documentId = (message as { documentId?: unknown }).documentId
      const sequenceBase = (message as { sequenceBase?: unknown }).sequenceBase
      if (typeof sessionId !== "string" || (mode !== "main" && mode !== "sub") || (documentId !== undefined && typeof documentId !== "string") || (sequenceBase !== undefined && (typeof sequenceBase !== "number" || !Number.isSafeInteger(sequenceBase) || sequenceBase < 0))) {
        sendResponse({ ok: false, error: "init sai hình dạng" })
        return
      }
      if (state && !state.stopped) {
        // A re-init of the live session is the worker retrying, not a second recording.
        if (state.sessionId === sessionId) sendResponse({ ok: true })
        else sendResponse({ ok: false, error: "Đã có phiên ghi khác trên trang này" })
        return
      }
      state = { sessionId, mode, documentId: typeof documentId === "string" ? documentId : undefined, armed: true, stopped: false, seq: typeof sequenceBase === "number" ? sequenceBase : 0, outbox: [], sending: false, subReported: false, cleanup: [] }
      arm(state)
      sendResponse({ ok: true })
      // The Ready handshake: the main frame answers with its document, so the worker may show Đang ghi only now.
      if (mode === "main")
        void chrome.runtime.sendMessage({ action: "macro.record", sessionId, type: "ready", documentId: state.documentId, href: location.href, title: document.title }).catch(() => undefined)
      return
    }
    if (action === "macro.record.status") {
      const sessionId = (message as { sessionId?: unknown }).sessionId
      if (state && state.armed && !state.stopped && state.sessionId === sessionId)
        sendResponse({ ok: true, sessionId: state.sessionId, documentId: state.documentId })
      else sendResponse({ ok: false })
      return
    }
    if (action === "macro.record.stop") {
      const sessionId = (message as { sessionId?: unknown }).sessionId
      if (typeof sessionId !== "string" || !state || state.stopped) {
        sendResponse({ flushed: 0, pending: 0 })
        return
      }
      if (state.sessionId !== sessionId) {
        sendResponse({ flushed: 0, pending: 0 })
        return
      }
      flushPendingFill(state)
      void drainForStop(state).then((result) => sendResponse(result))
      return true // the drain waits for the in-flight sends
    }
  })
}

function arm(active: State) {
  const listen = (target: EventTarget, type: string, handler: EventListener, options?: AddEventListenerOptions | boolean) => {
    target.addEventListener(type, handler, options)
    active.cleanup.push(() => target.removeEventListener(type, handler, options))
  }
  const options = { capture: true, passive: true } as AddEventListenerOptions
  listen(document, "click", (event) => onClick(active, event as MouseEvent), options)
  listen(document, "input", (event) => onInput(active, event), options)
  listen(document, "change", (event) => onChange(active, event), options)
  listen(document, "blur", (event) => {
    const target = event.target
    if (target instanceof HTMLElement) flushFillFor(active, target)
  }, { capture: true })
  listen(document, "keydown", (event) => {
    const keyEvent = event as KeyboardEvent
    if (keyEvent.isTrusted && keyEvent.key === "Enter") {
      const target = keyEvent.target
      if (target instanceof HTMLElement) flushFillFor(active, target)
    }
  }, { capture: true })
  // The page is about to go: push the pending fill (best effort — the worker's navigation barrier covers a lost one).
  listen(window, "pagehide", () => flushPendingFill(active), { capture: true })
}

function onClick(active: State, event: MouseEvent) {
  if (!event.isTrusted || active.stopped) return
  const target = event.target
  if (!(target instanceof Element)) return
  if (active.mode === "sub") return reportSubframeInteraction(active)
  // A file chooser cannot be replayed: the sentinel keeps the boundary loud instead of silently omitting it.
  const fileInput = target.closest("input[type=file]") as HTMLInputElement | null
  if (fileInput) {
    enqueue(active, { kind: "unsupported", reason: "Chọn file không chạy lại được", frame: "main" })
    return
  }
  // Only the trusted `click` is recorded; pointerdown is deliberately not a second step. We never dedupe two
  // separate click events on the same target — intentional double-clicks are two user actions.
  const now = Date.now()
  flushPendingFill(active)
  enqueue(active, { kind: "click", selectorCandidates: selectorCandidates(target), frame: "main" })
  active.lastClick = { el: target, at: now }
}

function onInput(active: State, event: Event) {
  if (!event.isTrusted || active.stopped) return
  const target = event.target
  if (active.mode === "sub") return reportSubframeInteraction(active)
  if (target instanceof HTMLInputElement && target.type === "file") return
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) captureFill(active, target)
}

function onChange(active: State, event: Event) {
  if (!event.isTrusted || active.stopped) return
  const target = event.target
  if (!(target instanceof Element)) return
  if (active.mode === "sub") return reportSubframeInteraction(active)
  if (target instanceof HTMLInputElement && target.type === "file") return // already sent a sentinel at the click
  if (target instanceof HTMLInputElement && (target.type === "checkbox" || target.type === "radio")) {
    // The click on the checkbox (or on its label) was the gesture; the change it caused is the same toggle.
    const last = active.lastClick
    const label = last?.el.closest("label") as HTMLLabelElement | null
    if (last && Date.now() - last.at < GESTURE_MS && (last.el === target || last.el.contains(target) || target.contains(last.el) || label?.control === target)) return
    flushPendingFill(active)
    enqueue(active, { kind: "check", selectorCandidates: selectorCandidates(target), checked: target.checked, frame: "main" })
    return
  }
  if (target instanceof HTMLSelectElement) {
    if (target.multiple) {
      flushPendingFill(active)
      enqueue(active, { kind: "unsupported", reason: "Chọn nhiều lựa chọn cùng lúc không chạy lại được", frame: "main" })
      return
    }
    flushPendingFill(active)
    enqueue(active, { kind: "select", selectorCandidates: selectorCandidates(target), value: target.value, frame: "main" })
    return
  }
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) captureFill(active, target)
}

function captureFill(active: State, field: HTMLInputElement | HTMLTextAreaElement) {
  // Merge: typing continues into the same target, so one fill step keeps replacing its value until the user
  // moves on (a different action), blurs, presses Enter, or the document unloads.
  const password = field instanceof HTMLInputElement && field.type === "password"
  const step: MacroStep = password
    ? { kind: "fill", selectorCandidates: selectorCandidates(field), value: "", redacted: true, frame: "main" }
    : { kind: "fill", selectorCandidates: selectorCandidates(field), value: field.value, frame: "main" }
  if (active.pendingFill && active.pendingFill.el === field) {
    active.pendingFill.step = step
    return
  }
  flushPendingFill(active)
  active.pendingFill = { el: field, step }
}

function flushFillFor(active: State, el: HTMLElement) {
  if (active.pendingFill && active.pendingFill.el === el) flushPendingFill(active)
}

function flushPendingFill(active: State) {
  const pending = active.pendingFill
  if (!pending) return
  active.pendingFill = undefined
  enqueue(active, pending.step)
}

function reportSubframeInteraction(active: State) {
  if (active.subReported) return
  active.subReported = true
  enqueue(active, { kind: "unsupported", reason: "Thao tác bên trong iframe không chạy lại được", frame: "main" })
}

/** A cheap identity for the gesture dedupe (the same target clicked again right away). */
function selectorSignature(el: Element): string {
  const id = el.id
  if (id) return `#${id}`
  return `${el.tagName.toLowerCase()}·${selectorCandidates(el)[0]?.value ?? ""}`
}

// --- selector candidates (role first, then css, then text — the replay runner tries them in this order) ---

const IMPLICIT_TEXTBOX_TYPES = new Set(["text", "email", "password", "search", "tel", "url", "number"])

function roleOf(el: Element): string | undefined {
  const explicit = el.getAttribute("role")
  if (explicit) return explicit.trim().split(/\s+/)[0] || undefined
  const tag = el.tagName.toLowerCase()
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
}

/** The accessible name the replay runner matches: aria-labelledby, aria-label, a wrapping/for label, own text. */
function accessibleName(el: Element): string | undefined {
  const labelledby = el.getAttribute("aria-labelledby")
  if (labelledby) {
    const text = labelledby
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ")
      .trim()
    if (text) return text
  }
  const aria = el.getAttribute("aria-label")
  if (aria && aria.trim()) return aria.trim()
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    const id = el.id
    if (id) {
      const label = document.querySelector(`label[for="${CSS.escape(id)}"]`)?.textContent
      if (label && label.trim()) return label.trim()
    }
    // Never use an input's value/default-value attribute as its accessible name: password fields and other
    // prefilled controls can put secrets into selectorCandidates even when the fill value itself is redacted.
    return undefined
  }
  const own = (el.textContent ?? "").trim()
  if (own) return own.slice(0, 120)
  return undefined
}

function cssSelectorFor(el: Element): string | undefined {
  const unique = (candidate: string): string | undefined => {
    try {
      return document.querySelectorAll(candidate).length === 1 ? candidate : undefined
    } catch {
      return undefined
    }
  }
  const id = el.id
  if (id) {
    const direct = unique(`#${CSS.escape(id)}`)
    if (direct) return direct
  }
  const tag = el.tagName.toLowerCase()
  const name = el.getAttribute("name")
  if (name) {
    const byName = unique(`${tag}[name="${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`)
    if (byName) return byName
  }
  // A short ancestor chain with nth-of-type keeps the selector stable without a full path to <html>.
  const segments: string[] = []
  let current: Element | null = el
  for (let depth = 0; current && depth < 4 && current !== document.documentElement; depth++) {
    const node: Element = current
    const parent: Element | null = node.parentElement
    const siblings = parent ? Array.from(parent.children).filter((child) => child.tagName === node.tagName) : [node]
    const nth = siblings.indexOf(node) + 1
    segments.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${nth})`)
    const scoped = unique(segments.join(" > "))
    if (scoped) return scoped
    current = parent
  }
  return undefined
}

function innermostText(el: Element): string | undefined {
  const own = (el.textContent ?? "").trim()
  if (!own || own.length > 80) return undefined
  for (const child of el.children) {
    const childText = (child.textContent ?? "").trim()
    if (childText === own) return undefined // a wrapper's text: the inner element is the better text target
  }
  return own
}

/** The recorded candidates, ordered role → css → text like the replay runner expects (role before css). */
function selectorCandidates(el: Element): MacroSelector[] {
  const list: MacroSelector[] = []
  const role = roleOf(el)
  if (role) {
    const name = accessibleName(el)
    list.push(name ? { type: "role", value: `role=${role}[name=${JSON.stringify(name)}]` } : { type: "role", value: role })
  }
  const css = cssSelectorFor(el)
  if (css) list.push({ type: "css", value: css })
  const text = innermostText(el)
  if (text) list.push({ type: "text", value: text })
  return list.slice(0, 5)
}

// --- outbox: ordered sends, ACKed only by the worker's durable write ---

function enqueue(active: State, step: MacroStep) {
  const seq = ++active.seq
  active.outbox.push({ eventId: newId(), seq, body: { type: "event", seq, step } })
  void pump(active)
}

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`
}

async function pump(active: State): Promise<void> {
  if (active.sending || active.stopped) return
  active.sending = true
  try {
    while (active.outbox.length > 0) {
      const item = active.outbox[0]!
      const sent = await sendOnce(active, item)
      if (!sent) return // keep the item; the next event (or the stop drain) retries it — order is preserved
      active.outbox.shift()
    }
  } finally {
    active.sending = false
  }
}

/** Sends one item until the worker ACKs it, retrying briefly; false means the worker never confirmed. */
async function sendOnce(active: State, item: OutboxItem): Promise<boolean> {
  const message = { action: "macro.record", sessionId: active.sessionId, documentId: active.documentId, eventId: item.eventId, ...item.body }
  for (let attempt = 0; attempt < RETRY_ATTEMPTS; attempt++) {
    if (active.stopped) return false
    try {
      const answer: unknown = await chrome.runtime.sendMessage(message)
      if (answer && typeof answer === "object" && (answer as { ok?: unknown }).ok === true) return true
      // The worker refused the event (validation) — it is recorded as a loss by the worker's own bookkeeping.
      return false
    } catch {
      // The worker may still be waking up; wait and retry in order.
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
    }
  }
  return false
}

/** The Stop drain: push what is still queued (bounded), then tear the listeners down and answer the worker. */
async function drainForStop(active: State): Promise<{ flushed: number; pending: number }> {
  const deadline = Date.now() + DRAIN_MS
  while (active.outbox.length > 0 && Date.now() < deadline && !active.sending) {
    const before = active.outbox.length
    await pump(active)
    // A refused/lost event remains at the queue head; don't busy-spin until the deadline when no progress was made.
    if (active.outbox.length >= before && !active.sending) break
  }
  // Wait out one in-flight send so the count below is honest.
  while (active.sending && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
  const pending = active.outbox.length
  teardown(active)
  return { flushed: 0, pending }
}

function teardown(active: State) {
  active.stopped = true
  active.armed = false
  active.outbox.length = 0
  active.pendingFill = undefined
  for (const remove of active.cleanup.splice(0)) remove()
}
