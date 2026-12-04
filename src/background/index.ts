// Service worker: keeps the link to the local browse relay (agent-relay.ts), which drives tabs for agents. The
// toolbar button toggles the side panel; lending a tab to agents (or stopping them) lives in the action's context
// menu, and before setup the menu sends the user to the onboarding page. The onboarding page (onboarding.html)
// walks through setup; the settings page (settings.html, the options page) shows the connection.
import { AGENT_DIAGNOSTICS, STATUS_PORT, type FromStatusPage, type ToStatusPage } from "../shared/protocol"
import { createAgentRelay } from "./agent-relay"
import { TabCleanup } from "./tab-cleanup"
import { isJsonObject, macroRunActionFromJson } from "../agent-relay/protocol"
import { MacroReplay } from "./macro/replay"
import { MacroStore } from "./macro/store"
import { MacroRecording } from "./macro/recording"
import { MacroActivity } from "./macro/activity"

// Open recovery-pending before creating the relay or registering user-triggered automation. Direct/replay starts,
// toolbar lends and agent commands stay fail-closed until the persisted draft/session/replay/relay ownership hydrates.
MacroActivity.beginRecovery()

// Neutral by default; amber while an agent runs, blue while it waits for the user.
const BADGE_COLORS: Record<string, string> = { default: "#3b3b3b", RUN: "#b45309", WAIT: "#2563eb" }
const pages = new Set<chrome.runtime.Port>()
// Clicking the action icon toggles the side panel (Chrome closes it on a second click); with this behavior on,
// `chrome.action.onClicked` never fires, so lending a tab lives in the context menu below.
void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined)
const agents = createAgentRelay({
  changed: (state) => broadcast({ type: "agents", state }),
  badgesChanged: () => void updateBadges(),
})
// The direct recorder needs the lend queue's judgment (a lent tab can't start recording) and moves the REC badge.
MacroRecording.setDeps({ isLent: (tabId) => agents.isLent(tabId), badgesChanged: () => void updateBadges() })
MacroRecording.watchTargets()
// [browse-direct-recording] Recovery gate: the worker opens `recovery-pending` and stays there until the recording
// draft/session marker and the relay's stored state have hydrated — nothing arms a capture or a replay on a stale
// guess. MacroReplay's own marker recovery already runs under `duringRecovery` claims.
void (async () => {
  await agents.ready
  await MacroReplay.recover()
  await MacroRecording.recover()
  MacroActivity.finishRecovery()
})().catch(() => undefined) // Any hydration error leaves the worker recovery gate closed (fail-closed).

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
  // [browse-direct-recording] Recorder messages come from the injected content script; every envelope field is
  // validated inside (sender id, session tab, session id, sequence), so this route stays first and narrow.
  if (isJsonObject(message) && message.action === "macro.record")
    return MacroRecording.onRecorderMessage(message, sender, sendResponse)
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
  // [browse-ui-vi] The action menu is where lending lives now (the toolbar click toggles the side panel). Menu
  // titles are global per extension, not per tab; a stale title fixes itself on the next click.
  void chrome.contextMenus.removeAll(() => {
    void chrome.contextMenus.create({ id: "browse-lend-tab", title: "Dùng tab này cho agent", contexts: ["action"] })
    void chrome.contextMenus.create({ id: "browse-macro-panel", title: "Mở bảng điều khiển", contexts: ["action"] })
  })
  if (details.reason === "install") void chrome.tabs.create({ url: chrome.runtime.getURL("onboarding.html?first-run") })
})

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const windowId = tab?.windowId
  if (info.menuItemId === "browse-macro-panel") {
    // [browse-macro] This call stays synchronous in the user-gesture handler; do not await before opening.
    if (windowId !== undefined) void chrome.sidePanel.open({ windowId }).catch(() => notifyPanelFallback())
    else notifyPanelFallback()
    return
  }
  if (info.menuItemId !== "browse-lend-tab" || tab?.id === undefined) return
  // Before setup (or while the relay refuses this browser, or speaks another version) a lend can't reach an agent:
  // show the onboarding page, which says what to do, instead of queueing it silently.
  const { status } = agents.state()
  if (status === "unpaired" || status === "untrusted" || status === "incompatible") return void openOnboarding()
  // The title flips on the state before this click: the menu title is global, so the label always describes the
  // action the next click will take (agent-taken tabs drift until the next click — cosmetic only).
  void chrome.contextMenus
    .update("browse-lend-tab", { title: agents.isLent(tab.id) ? "Dùng tab này cho agent" : "Dừng cho agent dùng tab này" })
    .catch(() => undefined)
  agents.attachTab(tab.id)
})

function notifyPanelFallback() {
  void chrome.notifications.create({
    type: "basic",
    iconUrl: "icons/icon-48.png",
    title: "Could not open the side panel",
    message: "Right-click the browse toolbar icon and choose the panel again, or open browse settings.",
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
      // older relay without the macros.status answer must not stall the replay badge by its probe timeout. The
      // direct-recording state rides along: one poll drives both the agent and the owner recorder rows.
      const [recording, replay, direct] = await Promise.all([
        agents.queryRecordStatus().then((live) => live ?? MacroStore.readRecordStatus()),
        MacroReplay.progress(),
        MacroRecording.status(),
      ])
      return { relay: agents.state().status, recording, replay, direct }
    }
    // [browse-direct-recording] The owner's own recording flow: Start → capture → Stop → draft → Save/Discard.
    case "record.start": {
      if (params.windowId !== undefined && typeof params.windowId !== "number") throw new Error("windowId is invalid")
      return { direct: await MacroRecording.start(params.windowId !== undefined ? { windowId: params.windowId } : {}) }
    }
    case "record.stop":
      return { direct: await MacroRecording.stop() }
    case "record.discard":
      return { direct: await MacroRecording.discard() }
    case "record.save": {
      if (typeof params.name !== "string") throw new Error("name is required")
      return await MacroRecording.save({ name: params.name })
    }
    case "record.rename": {
      if (typeof params.name !== "string") throw new Error("name is required")
      return { direct: await MacroRecording.rename({ name: params.name }) }
    }
    case "record.restart": {
      if (params.windowId !== undefined && typeof params.windowId !== "number") throw new Error("windowId is invalid")
      return { direct: await MacroRecording.restart(params.windowId !== undefined ? { windowId: params.windowId } : {}) }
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
    case "dismiss-run":
      if (typeof params.runId !== "string") throw new Error("runId is required")
      return await MacroReplay.dismiss(params.runId)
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

/** The toolbar badge shows the agents' state for a tab they use: ON, RUN while one works, WAIT for the user.
 * [browse-direct-recording] The direct-recording target shows a red REC badge instead — capture must not be silent. */
async function updateBadges(tabs?: chrome.tabs.Tab[]) {
  const targets = tabs ?? (await chrome.tabs.query({}))
  const recording = MacroActivity.directRecordingTarget()
  await Promise.all(
    targets.map(async (tab) => {
      if (tab.id === undefined) return
      const recHere = recording?.tabId === tab.id
      const badge = agents.badge(tab.id)
      if (recHere) {
        await chrome.action.setBadgeText({ tabId: tab.id, text: "REC" }).catch(() => undefined)
        await chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: "#dc2626" }).catch(() => undefined)
        await chrome.action.setTitle({ tabId: tab.id, title: "Browse đang ghi macro trực tiếp trên tab này" }).catch(() => undefined)
        return
      }
      await chrome.action.setBadgeText({ tabId: tab.id, text: badge?.text ?? "" }).catch(() => undefined)
      await chrome.action
        .setBadgeBackgroundColor({ tabId: tab.id, color: BADGE_COLORS[badge?.text ?? ""] ?? BADGE_COLORS.default })
        .catch(() => undefined)
      await chrome.action
        .setTitle({ tabId: tab.id, title: badge?.title ?? "Browse · click to toggle the side panel; right-click to lend this tab" })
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
