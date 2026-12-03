//! Recording what the user does in a tab while a handoff waits (cli/src/execute/demonstration.ts). The listeners
//! run in an isolated world of each frame, so the page sees no globals or patched functions; each frame's steps come
//! back through a pending evaluate that resolves as soon as a step is recorded, before a navigation can drop them.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use browse_core::{Browser, CallOptions, Evaluated, FrameId, PageEvent, Realm, Returns, TabDriver, World};
use serde_json::{Value, json};

use crate::browser::RelayBrowser;
use crate::relay::Relay;
use crate::rlog;

const INSTALL: &str = r#"(recorderId, frameKind) => {
  const world = globalThis;
  if (world.__browseDemonstration?.id === recorderId) return;
  world.__browseDemonstration?.cleanup();
  const steps = [];
  // [browse-macro] Every step carries the frame it happened in ("main" | "iframe"), decided once at install time;
  // the macro mapper keeps only main-frame steps, so an iframe step can never be replayed against the main frame.
  const send = (step) => { steps.push({ ...step, frame: frameKind }); store(); world.__browseDemonstration?.wake?.(); };
  // A full document load destroys this world with any steps the pump hasn't drained yet. sessionStorage survives
  // same-origin reloads, so every send mirrors the queue; a reinstall for the same recorder recovers them and
  // synthesizes the landing navigation, keeping click-before-navigation order intact.
  const STORE_KEY = "__browseDemonstrationStore";
  const store = () => {
    if (frameKind !== "main") return;
    try { sessionStorage.setItem(STORE_KEY, JSON.stringify({ id: recorderId, steps, lastUrl })); } catch {}
  };
  let lastUrl = location.href;
  if (frameKind === "main") {
    let prior = null;
    try { prior = JSON.parse(sessionStorage.getItem(STORE_KEY) || "null"); } catch {}
    sessionStorage.removeItem(STORE_KEY);
    if (prior && prior.id === recorderId && Array.isArray(prior.steps)) {
      for (const step of prior.steps) steps.push({ ...step, frame: frameKind });
      if (prior.lastUrl && prior.lastUrl !== location.href) steps.push({ kind: "navigation", url: location.href, frame: frameKind });
    }
  }
  const cssPath = (element) => {
    const id = element.getAttribute("id");
    if (id) return `#${CSS.escape(id)}`;
    for (const attribute of ["data-testid", "data-test", "name", "aria-label"]) {
      const value = element.getAttribute(attribute);
      if (!value) continue;
      const candidate = `[${attribute}="${CSS.escape(value)}"]`;
      if (document.querySelectorAll(candidate).length === 1) return candidate;
    }
    const parent = element.parentElement;
    const tag = element.tagName.toLowerCase();
    if (!parent) return tag;
    const siblings = Array.from(parent.children).filter((c) => c.tagName === element.tagName);
    return `${cssPath(parent)} > ${tag}:nth-of-type(${siblings.indexOf(element) + 1})`;
  };
  const nameFor = (element) => {
    const label = element.getAttribute("aria-label")?.trim();
    if (label) return label;
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ").replace(/\s+/g, " ").trim();
      if (text) return text;
    }
    const text = element.textContent?.replace(/\s+/g, " ").trim();
    return text ? text.slice(0, 120) : undefined;
  };
  // The element's own text nodes first — badge/counter spans then the stripped full text, which keeps stable
  // content while dropping trailing state markers (Kaneo card titles, dashboards, notification counts).
  const ownTextFor = (element) => {
    let text = "";
    for (const node of element.childNodes) if (node.nodeType === Node.TEXT_NODE) text += node.textContent ?? "";
    text = text.replace(/\s+/g, " ").trim();
    if (text.length === 0 || text.length > 60) {
      text = (element.textContent ?? "").replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]+/gu, "").replace(/\s+/g, " ").trim();
    }
    return text.length > 0 && text.length <= 60 ? text : undefined;
  };
  const roleFor = (element) => {
    const explicit = element.getAttribute("role");
    if (explicit) return explicit;
    if (element instanceof HTMLButtonElement) return "button";
    if (element instanceof HTMLAnchorElement) return "link";
    if (element instanceof HTMLInputElement) return element.type === "checkbox" ? "checkbox" : element.type === "radio" ? "radio" : "textbox";
    if (element instanceof HTMLSelectElement) return "combobox";
    if (element instanceof HTMLTextAreaElement || (element instanceof HTMLElement && element.isContentEditable)) return "textbox";
    return undefined;
  };
  const onClick = (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    const target = event.composedPath().find((c) => c instanceof Element);
    const actionable = target?.closest("button, a[href], summary, [role='button'], [role='link'], [role='tab'], [role='menuitem'], [role='row'], tr");
    if (!actionable) return;
    const role = roleFor(actionable);
    const name = nameFor(actionable);
    const text = ownTextFor(actionable);
    send({ kind: "click", selector: cssPath(actionable), ...(role === undefined ? {} : { role }), ...(name === undefined ? {} : { name }), ...(text === undefined ? {} : { text }) });
  };
  const onInput = (event) => {
    const element = event.target;
    if (element instanceof HTMLInputElement) {
      if (["checkbox", "radio", "file", "button", "submit", "reset"].includes(element.type)) return;
      const secret = element.type === "password";
      send({ kind: "fill", selector: cssPath(element), value: secret ? "" : element.value, ...(secret ? { redacted: true } : {}) });
    } else if (element instanceof HTMLTextAreaElement) {
      send({ kind: "fill", selector: cssPath(element), value: element.value });
    } else if (element instanceof HTMLElement && element.isContentEditable) {
      send({ kind: "fill", selector: cssPath(element), value: element.innerText });
    }
  };
  const onChange = (event) => {
    const element = event.target;
    if (element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio")) {
      send({ kind: "check", selector: cssPath(element), checked: element.checked });
    } else if (element instanceof HTMLSelectElement) {
      // [browse-macro] Spec Decision 2: a multiple select can't replay in MVP — flagged here, dropped by the mapper.
      const unsupported = element.multiple ? "select multiple is not replayable in MVP" : undefined;
      send({ kind: "select", selector: cssPath(element), value: element.value, ...(unsupported ? { unsupported } : {}) });
    } else onInput(event);
  };
  // Real presses can navigate before the click event completes — a handler that unloads or replaces the document
  // during the press drops the in-flight click recording entirely. Capturing at pointerdown (primary button only;
  // the relay merges the duplicate once the click event repeats it) records the press before anything moves.
  document.addEventListener("pointerdown", onClick, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("input", onInput, true);
  document.addEventListener("change", onChange, true);
  // SPA routers change the URL without loading a document, so the relay's watcher sees no Committed event for
  // them. popstate/hashchange reach this isolated world; the interval covers pushState/replaceState, which fire
  // no event at all. The relay dedupes consecutive identical URLs, and a real load discards this world anyway.
  const detachNavigationWatch = [];
  if (frameKind === "main") {
    const navigationCheck = () => {
      const url = location.href;
      if (url !== lastUrl) { lastUrl = url; send({ kind: "navigation", url }); }
    };
    window.addEventListener("popstate", navigationCheck);
    window.addEventListener("hashchange", navigationCheck);
    const poll = setInterval(navigationCheck, 250);
    detachNavigationWatch.push(() => {
      window.removeEventListener("popstate", navigationCheck);
      window.removeEventListener("hashchange", navigationCheck);
      clearInterval(poll);
    });
  }
  const cleanup = () => {
    document.removeEventListener("pointerdown", onClick, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("input", onInput, true);
    document.removeEventListener("change", onChange, true);
    for (const detach of detachNavigationWatch) detach();
    if (frameKind === "main") { try { sessionStorage.removeItem(STORE_KEY); } catch {} }
    const current = world.__browseDemonstration;
    if (current?.id === recorderId) { delete world.__browseDemonstration; current.wake?.(); }
  };
  world.__browseDemonstration = { id: recorderId, steps, cleanup, store };
}"#;

const TAKE: &str = r#"(recorderId, waitMs) => {
  const state = globalThis.__browseDemonstration;
  if (!state || state.id !== recorderId) return Promise.resolve(null);
  if (state.steps.length > 0) { const taken = state.steps.splice(0); state.store?.(); return Promise.resolve(taken); }
  return new Promise((resolve) => {
    const timer = setTimeout(() => { state.wake = undefined; resolve([]); }, waitMs);
    state.wake = () => { clearTimeout(timer); state.wake = undefined; const taken = state.steps.splice(0); state.store?.(); resolve(taken); };
  });
}"#;

const REMOVE: &str = r#"(recorderId) => { const state = globalThis.__browseDemonstration; if (state?.id === recorderId) state.cleanup(); }"#;

/// The recorder's source frame is determined once from the browser's frame tree. Never infer iframe as main from a
/// selector that happens to match in the top document.
pub(crate) fn frame_kind(frame: &FrameId, main_frame: Option<&FrameId>) -> &'static str {
    if main_frame == Some(frame) { "main" } else { "iframe" }
}

fn append_step(steps: &mut Vec<Value>, next: Value) {
    if let Some(previous) = steps.last_mut() {
        // Fills merge (the last value wins) and identical consecutive clicks collapse: the recorder captures the
        // press at pointerdown and again at the click event, and the pair is one user action.
        if next["kind"] == "fill" && previous["kind"] == "fill" && previous["selector"] == next["selector"] {
            *previous = next;
            return;
        }
        if next["kind"] == "click" && previous["kind"] == "click" && previous["selector"] == next["selector"] {
            return;
        }
        if next["kind"] == "navigation" && previous["kind"] == "navigation" && previous["url"] == next["url"] {
            return;
        }
    }
    rlog!("macro.step.recorded", kind = next["kind"].as_str().unwrap_or("?"));
    steps.push(next);
}

fn valid_step(step: &Value) -> bool {
    match step["kind"].as_str() {
        Some("click" | "check" | "select" | "fill") => step["selector"].is_string(),
        Some("navigation") => step["url"].is_string(),
        _ => false,
    }
}

/// Prose for a step, naming the tool calls that would repeat it.
pub fn describe_step(step: &Value) -> String {
    let selector = step["selector"].as_str().unwrap_or("");
    match step["kind"].as_str() {
        Some("navigation") => format!("navigated to {}", step["url"].as_str().unwrap_or("")),
        Some("click") => match (step["role"].as_str(), step["name"].as_str()) {
            (Some(role), Some(name)) => format!("clicked {role} {name:?} ({selector})"),
            _ => format!("clicked {selector}"),
        },
        Some("fill") if step["redacted"] == true => format!("typed a password into {selector} (ask the user to enter it)"),
        Some("fill") => format!("filled {selector} with {}", step["value"]),
        Some("check") => format!("{} {selector}", if step["checked"] == true { "checked" } else { "unchecked" }),
        Some("select") => format!("selected {} in {selector}", step["value"]),
        _ => String::new(),
    }
}

struct Recorder {
    driver: Arc<dyn TabDriver>,
    id: String,
    steps: Arc<Mutex<Vec<Value>>>,
    frames: Mutex<HashSet<FrameId>>,
    pumps: Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

impl Recorder {
    async fn install(self: &Arc<Self>, frame: FrameId, frame_kind: &str) {
        let realm = Realm { frame: frame.clone(), world: World::Isolated };
        let expr = format!("({INSTALL})({}, {})", json!(self.id), json!(frame_kind));
        let opts = CallOptions { returns: Returns::Json, await_promise: false, user_activation: false };
        if self.driver.evaluate(&realm, &expr, opts).await.is_err() {
            rlog!("macro.install.failed", frame_kind = frame_kind);
            return;
        }
        self.frames.lock().unwrap().insert(frame);
        let recorder = self.clone();
        let pump = tokio::spawn(async move {
            let take_opts = CallOptions { returns: Returns::Json, await_promise: true, user_activation: false };
            loop {
                let take = format!("({TAKE})({}, 15000)", json!(recorder.id));
                let Ok(Ok(Evaluated::Json(value))) = recorder.driver.evaluate(&realm, &take, take_opts).await else {
                    rlog!("macro.pump.exit", reason = "take evaluate failed");
                    return;
                };
                let Some(steps) = value.as_array() else {
                    rlog!("macro.pump.exit", reason = "take returned null");
                    return;
                };
                rlog!("macro.pump.took", count = steps.len());
                let mut recorded = recorder.steps.lock().unwrap();
                for step in steps.iter().filter(|s| valid_step(s)) {
                    append_step(&mut recorded, step.clone());
                }
            }
        });
        self.pumps.lock().unwrap().push(pump);
    }

    async fn stop(&self) {
        let frames: Vec<FrameId> = self.frames.lock().unwrap().iter().cloned().collect();
        let remove = format!("({REMOVE})({})", json!(self.id));
        let opts = CallOptions { returns: Returns::Json, await_promise: false, user_activation: false };
        for frame in frames {
            let realm = Realm { frame, world: World::Isolated };
            let _ = self.driver.evaluate(&realm, &remove, opts).await;
        }
        let mut pumps: Vec<_> = std::mem::take(&mut *self.pumps.lock().unwrap());
        let _ = tokio::time::timeout(Duration::from_secs(2), futures_util::future::join_all(pumps.iter_mut())).await;
        for pump in pumps {
            pump.abort();
        }
    }
}

/// Asks the user to show a flow in the tab, recording their clicks, fills and navigations until they continue.
pub async fn demonstrate(relay: &Arc<Relay>, tab: i64, message: &str, timeout: Duration) -> anyhow::Result<Value> {
    let browser = RelayBrowser(relay.clone());
    let driver = browser.tab_driver(tab).await?;
    let started_url = relay.st().tabs.get(&tab).map(|t| t.url.clone()).unwrap_or_default();
    let recorder = Arc::new(Recorder {
        driver: driver.clone(),
        id: format!("demo-{}", browse_core::rand::random_hex(6)),
        steps: Arc::new(Mutex::new(Vec::new())),
        frames: Mutex::new(HashSet::new()),
        pumps: Mutex::new(Vec::new()),
    });
    let mut events = driver.events();
    let frames = driver.frames().await?;
    let main_frame = frames.first().map(|f| f.id.clone());
    for frame in &frames {
        recorder.install(frame.id.clone(), frame_kind(&frame.id, main_frame.as_ref())).await;
    }
    let watcher = {
        let recorder = recorder.clone();
        tokio::spawn(async move {
            while let Ok(event) = events.recv().await {
                let PageEvent::Committed { frame, url, .. } = event else {
                    continue;
                };
                let already_installed = recorder.frames.lock().unwrap().contains(&frame);
                rlog!("macro.committed", frame_kind = frame_kind(&frame, main_frame.as_ref()), reinstall = already_installed);
                if main_frame.as_ref() == Some(&frame) && !already_installed {
                    // A frame that never had a demonstration world can't recover steps from sessionStorage, so the
                    // relay records this navigation itself. A reinstalling main frame recovers its buffered steps
                    // and synthesizes the landing inside the world, which keeps click-before-navigation order.
                    append_step(&mut recorder.steps.lock().unwrap(), json!({ "kind": "navigation", "url": url, "frame": "main" }));
                }
                recorder.install(frame.clone(), frame_kind(&frame, main_frame.as_ref())).await;
            }
        })
    };
    let message = if message.trim().is_empty() { "Demonstrate the browser flow, then click Continue" } else { message };
    let outcome = relay.run_handoff(tab, message, timeout).await;
    watcher.abort();
    recorder.stop().await;
    let outcome = outcome?;
    let steps = recorder.steps.lock().unwrap().clone();
    let ended_url = relay.st().tabs.get(&tab).map(|t| t.url.clone()).unwrap_or_else(|| started_url.clone());
    let summary: Vec<String> = steps.iter().map(describe_step).collect();
    Ok(json!({ "outcome": outcome.outcome, "startedUrl": started_url, "endedUrl": ended_url, "steps": steps, "summary": summary }))
}
