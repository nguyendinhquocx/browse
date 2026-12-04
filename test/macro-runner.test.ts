import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { installChrome } from "./chrome-stub"
import type { MacroSelector } from "../src/agent-relay/protocol"

// Task 4 (SPEC-2026-12-02): the in-page runner's candidate resolution and synthetic actions, driven against
// fixture DOM stubs (no jsdom — browser-level behavior is T6's). Bun has no MouseEvent/KeyboardEvent/InputEvent,
// so minimal stand-ins are installed first; the runner only needs constructor identity and the init fields.

class StubDomEvent {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  constructor(type: string, init: Record<string, unknown> = {}) {
    this.type = type
    this.bubbles = init.bubbles === true
    this.cancelable = init.cancelable === true
  }
}
beforeAll(() => {
  const globals = globalThis as Record<string, unknown>
  for (const name of ["MouseEvent", "PointerEvent", "InputEvent", "KeyboardEvent"])
    if (typeof globals[name] !== "function") globals[name] = StubDomEvent
  // The runner's own listener reads the page globals when it answers; bun has neither.
  globals.document ??= { activeElement: null, body: el("body") }
  globals.location ??= { href: "https://example.com/" }
})
afterAll(() => {
  // The chrome stub is shared across test files in one bun process; drop what this file installed.
  const globals = globalThis as Record<string, unknown>
  for (const name of ["MouseEvent", "PointerEvent", "InputEvent", "KeyboardEvent", "document", "location"]) delete globals[name]
})

const stub = installChrome() // the runner registers a runtime.onMessage listener on import
// Imported after the stub is in place: the runner registers its listener when it first loads.
const { actionable, matchCandidate, performCheck, performClick, performFill, performSelect, pressKey, resolveActionable, runStep, setAssertArrivalForTests } = await import("../src/content/macro-runner")

// A fixture element: attributes, text, visibility, and every event dispatched to it, in order. A `rects`
// override in `extra` makes it invisible (no boxes on screen).
const el = (tagName: string, attrs: Record<string, string> = {}, text = "", extra: Record<string, unknown> = {}) => {
  const state: { attrs: Record<string, string>; textContent: string; rects: unknown[]; events: unknown[] } = {
    attrs,
    textContent: text,
    rects: (extra.rects as unknown[] | undefined) ?? [{}],
    events: [],
  }
  const base = {
    tagName,
    textContent: text,
    ...extra,
    getAttribute: (name: string) => state.attrs[name] ?? null,
    hasAttribute: (name: string) => name in state.attrs,
    getClientRects: () => state.rects,
    querySelectorAll: () => [] as unknown[],
    dispatchEvent: (event: unknown) => state.events.push(event),
  }
  // Event history is reachable through the element for assertions.
  ;(base as Record<string, unknown>).__events = state.events
  return base
}

/** A tiny document: css selectors resolve through a map (missing ones throw, like a real engine on garbage), */
/** `*` returns everything, ids resolve through a map. */
const doc = (elements: unknown[], css: Record<string, unknown> = {}, byId: Record<string, unknown> = {}) =>
  ({
    querySelector: (selector: string) => {
      if (!(selector in css)) throw new Error(`invalid selector: ${selector}`)
      return css[selector]
    },
    querySelectorAll: (selector: string) => (selector === "*" ? elements : []),
    getElementById: (id: string) => byId[id],
  }) as unknown as Document

const eventsOf = (element: unknown) => (element as { __events: { type: string }[] }).__events

/** matchCandidate returns Element | undefined; the fixture objects only implement the parts the runner reads,
 * so the comparisons run on the loose side of the type (bun's toBe overload wants real Elements otherwise). */
const matched = (document: Document, candidate: MacroSelector) => expect(matchCandidate(document, candidate) as unknown)

const candidates = (...parts: [string, string][]): MacroSelector[] => parts.map(([type, value]) => ({ type, value }) as MacroSelector)

describe("selector candidate resolution", () => {

  test("role is tried before css, and a matching role short-circuits (no css query at all)", () => {
    const button = el("button", {}, "Save")
    const document = doc([button])
    let cssQueries = 0
    const asDocument = document as unknown as { querySelector: (selector: string) => unknown }
    const originalQuery = asDocument.querySelector
    asDocument.querySelector = (selector: string) => {
      cssQueries++
      return originalQuery(selector)
    }
    matched(document, candidates(["role", "button"], ["css", "#ok"])[0]!).toBe(button)
    expect(cssQueries).toBe(0)
  })

  test("a role with no match falls through to the css candidate", () => {
    const input = el("input", { type: "text", id: "ok" })
    const document = doc([input], { "#ok": input })
    matched(document, candidates(["role", "button"], ["css", "#ok"])[1]!).toBe(input)
  })

  test("role matches explicit roles, implicit tag roles, and the Rust [name=\"...\"] grammar", () => {
    const explicit = el("div", { role: "switch" })
    const checkbox = el("input", { type: "checkbox" })
    const save = el("button", {}, "Save")
    const cancel = el("button", {}, "Cancel")
    const document = doc([explicit, checkbox, cancel, save])
    matched(document, candidates(["role", "switch"])[0]!).toBe(explicit)
    matched(document, candidates(["role", "checkbox"])[0]!).toBe(checkbox)
    matched(document, candidates(["role", 'role=button[name="Save"]'])[0]!).toBe(save)
    matched(document, candidates(["role", 'role=button[name="SAVE"]'])[0]!).toBe(save)
    // Case is folded, but the name must still match: no target-less role/name pair invents one.
    matched(document, candidates(["role", 'role=button[name="Delete"]'])[0]!).toBeUndefined()
  })

  test("aria-label counts as the accessible name for role candidates", () => {
    const icon = el("span", { role: "button", "aria-label": "Close dialog" })
    const document = doc([icon])
    matched(document, candidates(["role", 'role=button[name="Close dialog"]'])[0]!).toBe(icon)
    matched(document, candidates(["role", 'role=button[name="Close"]'])[0]!).toBeUndefined()
  })

  test("text matches the innermost element carrying exactly that text", () => {
    const wrapper = el("div", {}, "Sign in")
    const button = el("button", {}, "Sign in")
    ;(wrapper as unknown as { querySelectorAll: () => unknown[] }).querySelectorAll = () => [button]
    const document = doc([wrapper, button])
    matched(document, candidates(["text", "Sign in"])[0]!).toBe(button)
    // A text that only exists as part of a longer text is not a match.
    matched(document, candidates(["text", "Sign"])[0]!).toBeUndefined()
  })

  test("css is the exact fallback and swallows invalid selectors", () => {
    const submit = el("button", { id: "submit" })
    const document = doc([submit], { "#submit": submit })
    matched(document, candidates(["css", "#submit"])[0]!).toBe(submit)
    matched(document, candidates(["css", "a[broken"])[0]!).toBeUndefined()
  })
})

describe("actionability", () => {
  test("hidden or disabled elements are not actionable", () => {
    const hidden = el("button", {}, "", { rects: [] })
    expect(actionable(hidden as unknown as Element)).toBe(false)
    expect(actionable(el("button", { "aria-disabled": "true" }) as unknown as Element)).toBe(false)
    expect(actionable(el("button", { "aria-hidden": "true" }) as unknown as Element)).toBe(false)
    expect(actionable(el("button", {}) as unknown as Element)).toBe(true)
  })

  test("resolveActionable gives up past the deadline when nothing matches", async () => {
    const ready = el("button", {}, "Go")
    const document = doc([], { "#go": ready })
    const missing = await resolveActionable(document, [{ type: "css", value: "#missing" }], 0)
    expect(missing).toBeUndefined()
  })

  test("a candidate that becomes actionable resolves once it matches", async () => {
    const late = el("button", {}, "Late")
    const document = doc([])
    const pending = resolveActionable(document, [{ type: "css", value: "#late" }], 5_000)
    setTimeout(() => {
      ;(document as unknown as { querySelector: (selector: string) => unknown }).querySelector = (selector: string) => (selector === "#late" ? late : undefined)
    }, 50)
    expect(await pending as unknown).toBe(late)
  })
})

describe("synthetic actions", () => {
  test("click fires the pointer/mouse sequence ending in click", () => {
    const button = el("button", {}, "Go")
    performClick(button as unknown as Element)
    const types = eventsOf(button).map((event) => event.type)
    expect(types[0]).toBe("pointerdown")
    expect(types).toContain("mousedown")
    expect(types).toContain("pointerup")
    expect(types).toContain("mouseup")
    expect(types.at(-1)).toBe("click")
  })

  test("fill writes the value and raises input then change", () => {
    const input = el("input", { type: "text" })
    performFill(input as unknown as Element, "hunter2")
    expect((input as unknown as { value: unknown }).value).toBe("hunter2")
    expect(eventsOf(input).map((event) => event.type)).toEqual(["input", "change"])
    // A value the element refuses is a plain failure, not a silent pass.
    const stubborn = el("input", { type: "text" })
    Object.defineProperty(stubborn, "value", { get: () => "locked", set: () => undefined })
    expect(() => performFill(stubborn as unknown as Element, "x")).toThrow("không giữ được sau khi điền")
  })

  test("check sets the exact state (no toggle flip-flop) with input+change", () => {
    const box = el("input", { type: "checkbox" })
    ;(box as Record<string, unknown>).checked = false
    performCheck(box as unknown as Element, true)
    expect((box as Record<string, unknown>).checked).toBe(true)
    expect(eventsOf(box).map((event) => event.type)).toEqual(["input", "change"])
    // Already in the wanted state: no events at all.
    performCheck(box as unknown as Element, true)
    expect(eventsOf(box).length).toBe(2)
  })

  test("select picks the recorded option and refuses a missing one", () => {
    const select = el("select")
    ;(select as Record<string, unknown>).options = [{ value: "a" }, { value: "b" }]
    ;(select as Record<string, unknown>).value = "a"
    performSelect(select as unknown as Element, "b")
    expect((select as Record<string, unknown>).value).toBe("b")
    expect(eventsOf(select).map((event) => event.type)).toEqual(["input", "change"])
    expect(() => performSelect(select as unknown as Element, "zzz")).toThrow("Không có lựa chọn")
  })

  test("press sends keydown/keyup (plus keypress for text keys) with keyCode and which set", () => {
    const body = el("body")
    const document = { activeElement: null, body } as unknown as Document
    pressKey(document, "Enter")
    expect(eventsOf(body).map((event) => event.type)).toEqual(["keydown", "keypress", "keyup"])
    for (const event of eventsOf(body)) expect((event as unknown as { keyCode: number }).keyCode).toBe(13)
    const input = el("input", { type: "text" })
    pressKey({ activeElement: input, body } as unknown as Document, "a")
    expect(eventsOf(input).map((event) => event.type)).toEqual(["keydown", "keypress", "keyup"])
    expect(eventsOf(body).length).toBe(3) // the key went to the focused element, not the body
  })
})

describe("step replay (runStep)", () => {
  const env = (elements: unknown[] = [], css: Record<string, unknown> = {}, href = "https://example.com/login") => ({
    document: doc(elements, css),
    location: { href } as Location,
  })
  const step = (kind: string, fields: Record<string, unknown>) => ({ kind, frame: "main", ...fields })

  test("a redacted fill is refused outright — the user types it, replay never does", async () => {
    await expect(runStep(env(), step("fill", { selectorCandidates: [{ type: "css", value: "#pw" }], value: "", redacted: true }))).rejects.toThrow("đã che")
  })

  test("the browser's own pages are refused", async () => {
    await expect(runStep(env([], {}, "chrome://settings/"), step("click", { selectorCandidates: [{ type: "css", value: "#a" }] }))).rejects.toThrow("nội bộ của trình duyệt")
  })

  test("click resolves through candidates and dispatches on the match", async () => {
    const submit = el("button", { id: "submit" })
    expect(await runStep(env([submit], { "#submit": submit }), step("click", { selectorCandidates: [{ type: "css", value: "#submit" }] }))).toBeUndefined()
    expect(eventsOf(submit).map((event) => event.type)).toContain("click")
  })

  test("navigation goto assigns the URL; assert verifies the current page", async () => {
    const location = { href: "https://example.com/login" }
    expect(await runStep({ document: doc([]), location: location as Location }, step("navigation", { mode: "goto", url: "https://example.com/dashboard" }))).toEqual({ navigating: "goto" })
    expect(location.href).toBe("https://example.com/dashboard")
    setAssertArrivalForTests(300)
    try {
      await expect(
        runStep({ document: doc([]), location: { href: "https://example.com/elsewhere" } as Location }, step("navigation", { mode: "assert", url: "https://example.com/dashboard" })),
      ).rejects.toThrow("mong đợi https://example.com/dashboard")
    } finally {
      setAssertArrivalForTests(10_000)
    }
    // Prefix match: a page under the expected URL satisfies the assert.
    await runStep(
      { document: doc([]), location: { href: "https://example.com/dashboard?next=1" } as Location },
      step("navigation", { mode: "assert", url: "https://example.com/dashboard" }),
    )
  })

  test("navigation assert waits for an async SPA landing within the arrival window", async () => {
    setAssertArrivalForTests(2_000)
    const location = { href: "https://example.com/workspace" }
    try {
      // The router fetches first, then pushState: the landing arrives a beat after the assert starts.
      setTimeout(() => { location.href = "https://example.com/project/board" }, 400)
      await runStep(
        { document: doc([]), location: location as Location },
        step("navigation", { mode: "assert", url: "https://example.com/project/board" }),
      )
    } finally {
      setAssertArrivalForTests(10_000)
    }
  })

  test("wait url and wait selector resolve when the condition appears", async () => {
    const location = { href: "https://example.com/a" }
    setTimeout(() => {
      location.href = "https://example.com/b"
    }, 60)
    await runStep({ document: doc([]), location: location as Location }, step("wait", { condition: "url", value: "https://example.com/b", timeoutMs: 2_000 }))
    const target = el("div", { id: "late" })
    const document = doc([])
    setTimeout(() => {
      ;(document as unknown as { querySelector: (selector: string) => unknown }).querySelector = (selector: string) => (selector === "#late" ? target : undefined)
    }, 60)
    await runStep({ document, location: location as Location }, step("wait", { condition: "selector", value: "#late", timeoutMs: 2_000 }))
  })

  test("wait fails plainly when the condition never arrives", async () => {
    await expect(runStep(env([], {}, "https://example.com/a"), step("wait", { condition: "url", value: "https://example.com/never", timeoutMs: 0 }))).rejects.toThrow("không thỏa trong 0ms")
  })

  test("an unsupported step fails loudly with its reason; unknown shapes are refused", async () => {
    await expect(runStep(env(), step("unsupported", { reason: "eval may have side effects" }))).rejects.toThrow("eval may have side effects")
    await expect(runStep(env(), { kind: "teleport", frame: "main" })).rejects.toThrow("Bước macro không hợp lệ")
    await expect(runStep(env(), { kind: "click", frame: "iframe" })).rejects.toThrow("Bước macro không hợp lệ")
  })

  test("the message listener answers ok / ok:false and keeps the channel open", async () => {
    const listeners = ((stub.chrome.runtime as unknown as { onMessage: { listeners: ((...args: unknown[]) => unknown)[] } }).onMessage).listeners
    // The runner answers asynchronously (a microtask later), so each probe waits one tick before judging.
    const runnerListener = await (async () => {
      for (const listener of listeners) {
        let probe: unknown
        listener({ action: "macro.step", step: { kind: "navigation", mode: "assert", url: "https://example.com/", frame: "main" } }, {}, (value: unknown) => (probe = value))
        await new Promise((resolve) => setTimeout(resolve, 0))
        if (probe !== undefined) return listener
      }
      return undefined
    })()
    expect(runnerListener).toBeDefined()
    let answer: unknown
    const sendResponse = (value: unknown) => {
      answer = value
    }
    expect(runnerListener!({ action: "macro.step", step: { kind: "navigation", mode: "assert", url: "https://example.com/", frame: "main" } }, {}, sendResponse)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(answer).toEqual({ ok: true })
    // Non-macro messages are ignored (no answer, channel not held).
    expect(runnerListener!({ action: "page-status.set" }, {}, sendResponse)).toBeUndefined()
    // A failing step answers ok:false with the message.
    runnerListener!({ action: "macro.step", step: { kind: "unsupported", reason: "nope", frame: "main" } }, {}, sendResponse)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(answer).toEqual({ ok: false, error: expect.stringContaining("nope") })
  })
})

// [browse-macro] Rust recorder grammar: candidate value "role=button[name=\"Save\"]"
describe("matchCandidate role — Rust selector grammar", () => {
  test("parses role=button[name=\"...\"] with the Rust selector grammar", () => {
    const button = el("button", { id: "b1" }, "Save changes")
    const link = el("a", { href: "#", role: "link", "aria-label": "Travel" }, "x")
    const d = doc([button, link])
    matched(d, { type: "role", value: 'role=button[name="Save changes"]' }).toBe(button)
    matched(d, { type: "role", value: "role=button[name=\"Save xyz\"]" }).toBeUndefined()
    matched(d, { type: "role", value: "role=link" }).toBe(link)
    matched(d, { type: "role", value: 'role=link[name="Travel"]' }).toBe(link)
  })
  test("bare role without prefix still works (hand-written macros)", () => {
        const bare = el("button", {}, "Save")
    matched(doc([bare]), { type: "role", value: "button" }).toBe(bare)
  })
})
