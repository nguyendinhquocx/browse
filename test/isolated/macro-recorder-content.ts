import { describe, expect, test } from "bun:test"

// Focused content-recorder harness: drive its actual runtime message listener and installed DOM callbacks with
// trusted/untrusted event objects. Runs in its own process because it installs a minimal DOM + chrome.runtime.

class FakeElement {
  readonly tagName: string
  readonly id: string
  readonly children: FakeElement[] = []
  parentElement: FakeElement | null = null
  textContent = ""
  readonly attributes = new Map<string, string>()
  constructor(tagName: string, id = "", attributes: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase()
    this.id = id
    if (id) this.attributes.set("id", id)
    for (const [key, value] of Object.entries(attributes)) this.attributes.set(key, value)
  }
  getAttribute(name: string) { return this.attributes.get(name) ?? null }
  hasAttribute(name: string) { return this.attributes.has(name) }
  closest(_selector: string) { return null }
  querySelectorAll(_selector: string) { return [] as FakeElement[] }
  getClientRects() { return [{}] }
}
class FakeInput extends FakeElement {
  type = "password"
  value = "password-value-secret"
  constructor() { super("input", "pw", { type: "password", value: "password-attribute-secret", name: "password" }) }
}
class FakeTextArea extends FakeElement { value = "" }
class FakeSelect extends FakeElement { value = ""; multiple = false; options: unknown[] = [] }

const password = new FakeInput()
const button = new FakeElement("button", "submit")
button.textContent = "Submit"
const listeners = new Map<string, ((event: any) => void)[]>()
const runtimeListeners: ((message: unknown, sender: unknown, sendResponse: (response: unknown) => void) => unknown)[] = []
const sentMessages: Record<string, unknown>[] = []
const documentElement = new FakeElement("html", "root")
const fakeDocument = {
  title: "Example form",
  documentElement,
  addEventListener(type: string, listener: (event: any) => void) {
    const rows = listeners.get(type) ?? []
    rows.push(listener)
    listeners.set(type, rows)
  },
  removeEventListener(type: string, listener: (event: any) => void) {
    listeners.set(type, (listeners.get(type) ?? []).filter((candidate) => candidate !== listener))
  },
  getElementById(_id: string) { return null },
  querySelector(_selector: string) { return null },
  querySelectorAll(selector: string) {
    if (selector === "#pw") return [password]
    if (selector === "#submit") return [button]
    return []
  },
}

Object.assign(globalThis, {
  Element: FakeElement,
  HTMLElement: FakeElement,
  HTMLInputElement: FakeInput,
  HTMLTextAreaElement: FakeTextArea,
  HTMLSelectElement: FakeSelect,
  document: fakeDocument,
  window: { addEventListener() {}, removeEventListener() {} },
  location: { href: "https://example.com/form" },
  CSS: { escape: (value: string) => value },
  chrome: {
    runtime: {
      onMessage: { addListener(listener: (message: unknown, sender: unknown, sendResponse: (response: unknown) => void) => unknown) { runtimeListeners.push(listener) } },
      sendMessage: async (message: Record<string, unknown>) => {
        sentMessages.push(message)
        return { ok: true }
      },
    },
  },
})

await import("../../src/content/macro-recorder")

function runtimeMessage(message: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve) => {
    const listener = runtimeListeners[0]!
    const result = listener(message, {}, resolve)
    if (result !== true) resolve(undefined)
  })
}

function fire(type: string, target: FakeElement, isTrusted: boolean) {
  for (const listener of [...(listeners.get(type) ?? [])]) listener({ type, target, isTrusted, key: "" })
}

describe("content macro recorder trusted boundary and redaction", () => {
  test("untrusted input is ignored; password value/default attribute never enters the serialized step; Stop removes listeners", async () => {
    const initialized = await runtimeMessage({ action: "macro.record.init", sessionId: "session-1", mode: "main", documentId: "doc-1", sequenceBase: 0 })
    expect(initialized).toEqual({ ok: true })
    fire("input", password, false)
    fire("input", password, true)
    // Two separate trusted clicks on the same target are two deliberate actions, not one deduplicated gesture.
    fire("click", button, true)
    fire("click", button, true)
    const stopped = await runtimeMessage({ action: "macro.record.stop", sessionId: "session-1" })
    expect(stopped).toMatchObject({ pending: 0 })

    const captures = sentMessages.filter((message) => message.action === "macro.record" && message.type === "event")
    expect(captures.map((message) => (message.step as { kind: string }).kind)).toEqual(["fill", "click", "click"])
    const passwordStep = captures[0]!.step as { value: string; redacted?: boolean; selectorCandidates: { type: string; value: string }[] }
    expect(passwordStep.value).toBe("")
    expect(passwordStep.redacted).toBe(true)
    expect(JSON.stringify(passwordStep)).not.toContain("password-value-secret")
    expect(JSON.stringify(passwordStep)).not.toContain("password-attribute-secret")
    expect(passwordStep.selectorCandidates).toEqual([
      { type: "role", value: "textbox" },
      { type: "css", value: "#pw" },
    ])
    expect([...listeners.values()].flat().length).toBe(0)
  })
})
