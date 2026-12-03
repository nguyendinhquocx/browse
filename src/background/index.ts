// Service worker: keeps the link to the local browse relay (agent-relay.ts), which drives tabs for agents. The
// toolbar button lets agents use the current tab, or stops them (before setup, it opens the onboarding page). The
// onboarding page (onboarding.html) walks through setup; the settings page (settings.html, the options page) shows the
// connection.
import { AGENT_DIAGNOSTICS, STATUS_PORT, type FromStatusPage, type ToStatusPage } from "../shared/protocol"
import { createAgentRelay } from "./agent-relay"
import { TabCleanup } from "./tab-cleanup"
import { isJsonObject, macroRunActionFromJson } from "../agent-relay/protocol"
import { MacroReplay } from "./macro-replay"
import { MacroStore } from "./macro-store"

// Neutral by default; amber while an agent runs, blue while it waits for the user.
const BADGE_COLORS: Record<string, string> = { default: "#3b3b3b", RUN: "#b45309", WAIT: "#2563eb" }
const pages = new Set<chrome.runtime.Port>()
// The action icon remains lend-tab only; opening this feature is an explicit context-menu/Options gesture.
void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => undefined)
const agents = createAgentRelay({
  changed: (state) => broadcast({ type: "agents", state }),
  badgesChanged: () => void updateBadges(),
})

chrome.action.onClicked.addListener((tab) => {
  // Before setup (or while the relay refuses this browser, or speaks another version) a click can't reach an agent:
  // show the onboarding page, which says what to do, instead of queueing it silently.
  const { status } = agents.state()
  if (status === "unpaired" || status === "untrusted" || status === "incompatible") return void openOnboarding()
  if (tab.id !== undefined) agents.attachTab(tab.id)
})

declare const __OPENCODE_BROWSER_TEST_HOOKS__: boolean
// Test builds only (OPENCODE_BROWSER_TEST_HOOKS=1 when building): the stress harness clicks the toolbar button through
// this worker's DevTools target, as CDP can't click browser UI. Pages can't reach the worker's globals, and other
// builds compile this out.
if (__OPENCODE_BROWSER_TEST_HOOKS__)
  Object.assign(globalThis, { __opencodeBrowserTest: { toolbarClick: (tabId: number) => agents.attachTab(tabId) } })

chrome.runtime.onConnect.addListener((port) => {
  // Only this extension's own pages may drive the relay: a content script in a page shares our extension id, but its
  // sender URL is the page's, not chrome-extension://<id>/.
  const sender = port.sender
  const origin = `chrome-extension://${chrome.runtime.id}`
  const page = sender?.id === chrome.runtime.id &&
    sender.url?.startsWith(`${origin}/`) === true &&
    (sender.origin === undefined || sender.origin === origin || sender.origin === `${origin}/`)
  if (port.name !== STATUS_PORT || !page) return
  pages.add(port)
  port.onDisconnect.addListener(() => pages.delete(port))
  port.onMessage.addListener((message: FromStatusPage) => {
    if (typeof message !== "object" || message === null) return
    if (message.type === "agents.reconnect") agents.reconnect()
    if (message.type === "tabs.cleanup") void TabCleanup.cleanup({ minutes: 0 })
    if (message.type === "autoUpdate.set") agents.setAutoUpdate(message.mode)
    if (message.type === "pairing.link")
      void agents.pairLink(message.code, message.port).then((ok) => post(port, { type: "pairing.link.result", ok }))
    if (message.type === "relay.connect")
      void agents.connectTo(message.address, message.code).then((result) => post(port, { type: "relay.result", ...result }))
  })
  post(port, { type: "agents", state: agents.state() })
})

// Content scripts (page status, handoffs) talk to the relay link; extension pages ask it for diagnostics.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const relay = agents.runtimeMessage(message, sender, sendResponse)
  if (relay !== undefined) return relay
  const page = sender.id === chrome.runtime.id && sender.url?.startsWith(`chrome-extension://${chrome.runtime.id}/`)
  if (!page || typeof message !== "object" || message === null) return false
  if (message.action === "macro.ui") {
    void macroUi(message).then(
      (result) => sendResponse(result),
      (error: unknown) => sendResponse({ error: error instanceof Error ? error.message : String(error) }),
    )
    return true
  }
  if (message.action !== AGENT_DIAGNOSTICS) return false
  void agents.diagnostics().then(
    (text) => sendResponse({ text }),
    (error: unknown) => sendResponse({ text: `Diagnostics failed: ${String(error)}` }),
  )
  return true
})

chrome.runtime.onInstalled.addListener((details) => {
  // [browse-macro] Context menu is an explicit entry point; the toolbar click remains the lend-tab action above.
  void chrome.contextMenus.removeAll(() => {
    void chrome.contextMenus.create({ id: "browse-macro-panel", title: "Macro Panel", contexts: ["action"] })
  })
  if (details.reason === "install") void chrome.tabs.create({ url: chrome.runtime.getURL("onboarding.html?first-run") })
})

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "browse-macro-panel") return
  const windowId = tab?.windowId
  // [browse-macro] This call stays synchronous in the user-gesture handler; do not await before opening.
  if (windowId !== undefined) void chrome.sidePanel.open({ windowId }).catch(() => notifyPanelFallback())
  else notifyPanelFallback()
})

function notifyPanelFallback() {
  void chrome.notifications.create({
    type: "basic",
    iconUrl: "icons/icon-48.png",
    title: "Could not open Macro Panel",
    message: "Open browse settings and choose Open Macro Panel instead.",
  })
}

/** Extension-page bridge for macro UI; the relay's macros RPC and the local panel share the same store/replay engine. */
async function macroUi(message: unknown): Promise<unknown> {
  if (!isJsonObject(message)) throw new Error("Invalid macro UI request")
  const method = message.method
  const params = isJsonObject(message.params) ? message.params : {}
  switch (method) {
    case "list":
      return { macros: await MacroStore.list() }
    case "get": {
      if (typeof params.id !== "string") throw new Error("Macro id is required")
      const macro = await MacroStore.get(params.id)
      if (!macro) throw new Error(`Macro not found: ${params.id}`)
      return { macro }
    }
    case "save":
      return { macro: await MacroStore.save(params.macro) }
    case "delete":
      if (typeof params.id !== "string") throw new Error("Macro id is required")
      await MacroStore.remove(params.id)
      return { deleted: true }
    case "status": {
      // Live answer first (the Side Panel polls this); the remembered value covers a relay that is offline or too
      // slow, so the panel shows "unavailable" instead of pretending to know. Progress runs beside the probe — an
      // older relay without the macros.status answer must not stall the replay badge by its probe timeout.
      const [recording, replay] = await Promise.all([
        agents.queryRecordStatus().then((live) => live ?? MacroStore.readRecordStatus()),
        MacroReplay.progress(),
      ])
      return { relay: agents.state().status, recording, replay }
    }
    case "save-all": {
      if (!Array.isArray(params.macros)) throw new Error("macros must be an array")
      return { imported: await MacroStore.saveAll(params.macros) }
    }
    case "update-step": {
      if (typeof params.macroId !== "string" || typeof params.stepIndex !== "number" || !isJsonObject(params.step))
        throw new Error("macroId, stepIndex and step are required")
      return { macro: await MacroStore.updateStep(params.macroId, params.stepIndex, params.step) }
    }
    case "open-tab": {
      // The waiting-input helper: bring the replay tab forward so the user knows where to type. A closed tab just
      // reports missing — the message tells the user to run again.
      if (typeof params.tabId !== "number") throw new Error("tabId is required")
      const tab = await chrome.tabs.get(params.tabId).catch(() => undefined)
      if (!tab) throw new Error("The replay tab is closed. Run the macro again.")
      await chrome.tabs.update(params.tabId, { active: true })
      if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined)
      return { opened: true }
    }
    case "run":
      switch (macroRunActionFromJson(params)) {
        case "start":
          if (typeof params.macroId !== "string") throw new Error("Macro id is required")
          return await MacroReplay.start(params.macroId)
        case "continue":
          return await MacroReplay.continueRun()
        case "progress":
          return await MacroReplay.progress()
        case "stop":
          return await MacroReplay.stop()
      }
    default:
      throw new Error("Unknown macro UI request")
  }
}

/** Focuses an open onboarding tab, or opens one. */
async function openOnboarding() {
  const page = chrome.runtime.getURL("onboarding.html")
  const open = (await chrome.tabs.query({}).catch(() => [])).find((tab) => tab.url?.startsWith(page))
  if (open?.id === undefined) return void chrome.tabs.create({ url: page })
  await chrome.tabs.update(open.id, { active: true })
  if (open.windowId !== undefined) await chrome.windows.update(open.windowId, { focused: true })
}

// Tab-specific badges reset when a tab navigates; the relay's state for it doesn't.
chrome.tabs.onUpdated.addListener((_tabId, change, tab) => {
  if (change.url || change.status === "loading") void updateBadges([tab])
})

void chrome.action.setBadgeBackgroundColor({ color: BADGE_COLORS.default })
void chrome.action.setBadgeTextColor?.({ color: "#ffffff" })

/** The toolbar badge shows the agents' state for a tab they use: ON, RUN while one works, WAIT for the user. */
async function updateBadges(tabs?: chrome.tabs.Tab[]) {
  const targets = tabs ?? (await chrome.tabs.query({}))
  await Promise.all(
    targets.map(async (tab) => {
      if (tab.id === undefined) return
      const badge = agents.badge(tab.id)
      await chrome.action.setBadgeText({ tabId: tab.id, text: badge?.text ?? "" }).catch(() => undefined)
      await chrome.action
        .setBadgeBackgroundColor({ tabId: tab.id, color: BADGE_COLORS[badge?.text ?? ""] ?? BADGE_COLORS.default })
        .catch(() => undefined)
      await chrome.action
        .setTitle({ tabId: tab.id, title: badge?.title ?? "OpenCode Browse · Click to let agents use this tab" })
        .catch(() => undefined)
    }),
  )
}

function broadcast(message: ToStatusPage) {
  pages.forEach((port) => post(port, message))
}

function post(port: chrome.runtime.Port, message: ToStatusPage) {
  try {
    port.postMessage(message)
  } catch {
    pages.delete(port)
  }
}
