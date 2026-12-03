//! The relay's own tools: tabs, handoff, demonstrate, status and settings.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, anyhow, bail};
use async_trait::async_trait;
use browse_core::{TabOptions, Tool, ToolContext, ToolOutput, ToolSpec};
use serde_json::{Value, json};

use crate::macros::{self, CandidateKind, MacroStep, SelectorCandidate, SessionState};
use crate::protocol::CAPABILITY_MACROS;
use crate::relay::{Owner, Relay};
use crate::serve::RELAY;

fn relay() -> anyhow::Result<Arc<Relay>> {
    RELAY.try_with(Arc::clone).map_err(|_| anyhow!("This tool runs only inside the browse relay"))
}

fn json_output(value: Value) -> ToolOutput {
    ToolOutput::text(value.to_string())
}

fn string(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn object(properties: Value, required: &[&str]) -> Value {
    json!({ "type": "object", "properties": properties, "required": required, "additionalProperties": false })
}

/// The `id` of a `tabs new`: a lowercase slug like `work-mail`, never something that reads as a number.
fn chosen_id(args: &Value) -> anyhow::Result<Option<String>> {
    match args.get("id") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => {
            let id = text.trim();
            if !browse_core::valid_chosen_id(id) {
                bail!("id must be a lowercase slug like `work-mail` (letters, digits and dashes, starting with a letter, at most 64 characters), not {text:?}");
            }
            Ok(Some(id.to_string()))
        }
        Some(other) => bail!("id must be a string like `work-mail`, not {other}"),
    }
}

struct TabsTool;

#[async_trait]
impl Tool for TabsTool {
    fn spec(&self) -> ToolSpec {
        let mut properties = TabOptions::schema();
        properties.insert("action".into(), json!({ "type": "string", "enum": ["list", "new", "close"], "description": "What to do. Defaults to list." }));
        properties.insert("id".into(), json!({ "type": "string", "description": "new: an id you choose for the tab, like `work-mail` (lowercase letters, digits and dashes). Every tool takes it as `tab`. Opening with an id that already exists returns that tab without navigating it; the tab keeps the id while it stays open (a relay restart or extension reload keeps it, a browser restart loses it and the next open is a fresh tab). It closes when idle like every other agent tab unless opened with keepOpen." }));
        properties.insert("url".into(), json!({ "type": "string", "description": "new: the URL to open (else about:blank)." }));
        properties.insert("tab".into(), json!({ "type": ["integer", "string"], "description": "close: the tab to close: its numeric id, or a chosen id like `work-mail`." }));
        properties.insert("tabs".into(), json!({ "type": "array", "items": { "type": ["integer", "string"] }, "description": "close: several tabs to close, by numeric or chosen id." }));
        properties.insert("group".into(), json!({ "type": "string", "description": "new: the new tab's group label; it opens in the window where that group's tabs are, also after the user moves them. list: only that group's tabs. close: close every tab opened with that group (and their popups)." }));
        properties.insert("idleMinutes".into(), json!({ "type": "number", "minimum": 0, "description": "close: only tabs no call used for this long. It narrows tab, tabs or group; it doesn't pick tabs on its own." }));
        ToolSpec {
            name: "tabs".into(),
            description: "List, open or close tabs. Tabs are the handle every other tool takes as `tab`. `list` returns every agent tab and every tab the user lent (tab id, id when one was chosen, url, title, group, options, lent, lastUsed, busy, handoff, browser and window: the browser window it is in, to tell which tabs share one). `handoff` is there while a call in that tab waits on the user: it has the message shown to them and when it started (`startedAt`). An id or group from that list tells you which tabs you opened; use only those unless the user asks you to touch another. `new` opens a background tab (at `url`, else about:blank), waits for it to load and returns its `tab` id; `navigate` without `tab` does the same. Give it an `id` like `work-mail` to name the tab yourself: opening that id again returns the tab it already names, without navigating it, and the id lasts while the tab is open (a relay restart or extension reload keeps it; a browser restart loses it, and opening the id again is a fresh tab). Use it as `tab` in every tool. `keepOpen: true` keeps the tab until an agent or the user closes it, instead of idle cleanup. `close` needs explicit tabs: `tab`, `tabs` or a whole `group`; a lent tab is given back to the user instead of closed. Tabs open in the background and never take focus from the user; close the ones you opened when you're done.".into(),
            input_schema: object(Value::Object(properties), &[]),
            output_schema: Some(browse_core::output_schema(json!({ "tabs": { "type": "array", "description": "list: your tabs and the ones the user lent" }, "tab": { "type": "integer", "description": "new: the tab id" }, "url": { "type": "string" }, "title": { "type": "string" }, "window": { "type": "integer", "description": "the browser window the tab is in" }, "existed": { "type": "boolean" }, "closed": { "type": "array" } }), &[])),
        }
    }

    async fn call(&self, _ctx: ToolContext, args: Value) -> anyhow::Result<ToolOutput> {
        let relay = relay()?;
        let action = string(&args, "action").unwrap_or_else(|| "list".into());
        match action.as_str() {
            "list" => {
                refresh_titles(&relay).await;
                let group = string(&args, "group");
                let tabs: Vec<_> = relay.tab_infos().into_iter().filter(|t| group.is_none() || t.options.group == group).collect();
                let windows = relay.tab_windows(&tabs.iter().map(|t| t.tab).collect::<Vec<_>>()).await;
                let tabs = tabs
                    .into_iter()
                    .map(|info| {
                        let tab = info.tab;
                        let mut value = serde_json::to_value(info)?;
                        if let Some(window) = windows.get(&tab) {
                            value["window"] = (*window).into();
                        }
                        Ok(value)
                    })
                    .collect::<anyhow::Result<Vec<_>>>()?;
                Ok(json_output(json!({ "tabs": tabs })))
            }
            "new" => {
                let chosen = chosen_id(&args)?;
                let options = TabOptions::from_args(&args)?;
                if let Some(id) = &chosen {
                    let existing = relay.st().tab_by_chosen(id);
                    if let Some(tab) = existing {
                        let changed = args.get("keepOpen").is_some_and(|v| !v.is_null()) && relay.set_keep_open(tab, options.keep_open);
                        if changed {
                            // The call touched the tab: a warning from changing keepOpen comes back in its result.
                            relay.note_call_tab(tab);
                        }
                        let st = relay.st();
                        let info = relay.tab_info(&st, tab).context("The tab went away")?;
                        let mut value = serde_json::to_value(info)?;
                        value["existed"] = true.into();
                        let note = if changed {
                            format!("Tab {id} already existed, so browse didn't navigate it; keepOpen is now {}.", if options.keep_open { "on" } else { "off" })
                        } else {
                            format!("Tab {id} already existed, so browse didn't navigate it.")
                        };
                        value["note"] = note.into();
                        return Ok(json_output(value));
                    }
                    if relay.st().away_tab_by_chosen(id).is_some() {
                        bail!("`{id}` is in a browser that isn't connected right now. Open that browser and try again; browse gives the tab back when it reconnects.");
                    }
                    if !relay.st().reserve_chosen(id) {
                        bail!("{id} is being opened by another call. Try again in a moment.");
                    }
                }
                let opened = relay.create_tab(string(&args, "url").as_deref(), &options, None, chosen.as_deref()).await;
                if let Some(id) = &chosen {
                    relay.st().release_chosen(id);
                }
                let tab = opened?;
                relay.note_call_tab(tab);
                let info = {
                    let st = relay.st();
                    relay.tab_info(&st, tab).context("The tab went away")?
                };
                let mut value = serde_json::to_value(info)?;
                if let Some(window) = relay.tab_windows(&[tab]).await.get(&tab) {
                    value["window"] = (*window).into();
                }
                Ok(json_output(value))
            }
            "close" => close_tabs(&relay, &args).await,
            other => bail!("Unknown action {other:?}: use list, new or close"),
        }
    }
}

/// Brings the tabs' URLs and titles up to date from the browser, briefly.
async fn refresh_titles(relay: &Arc<Relay>) {
    crate::drivers::refresh_direct_titles(relay).await;
    let tabs: Vec<i64> = relay.st().tabs.values().filter(|t| !t.backend.is_direct()).map(|t| t.id).collect();
    let lookups = tabs.into_iter().map(|tab| async move { (tab, relay.debugger(tab, None, "Target.getTargetInfo", json!({}), Some(Duration::from_secs(2))).await) });
    for (tab, result) in futures_util::future::join_all(lookups).await {
        if let Ok(result) = result
            && let Some(entry) = relay.st().tabs.get_mut(&tab)
        {
            // A tab on another extension's page reports no url; keep the one browse last knew.
            if let Some(url) = result["targetInfo"]["url"].as_str().filter(|url| !url.is_empty()) {
                entry.url = url.to_string();
            }
            if let Some(title) = result["targetInfo"]["title"].as_str() {
                entry.title = title.to_string();
            }
        }
    }
}

/// A `tab` or `tabs` entry: the numeric id (possibly sent as a digit string), or a chosen id like `work-mail`.
fn picked_tab(relay: &Arc<Relay>, value: &Value) -> anyhow::Result<i64> {
    match browse_core::tab_argument(value)? {
        browse_core::TabArg::Id(tab) => Ok(tab),
        browse_core::TabArg::Chosen(chosen) => relay.resolve_chosen_tab(&chosen),
    }
}

async fn close_tabs(relay: &Arc<Relay>, args: &Value) -> anyhow::Result<ToolOutput> {
    let mut picked: Vec<i64> = Vec::new();
    if let Some(tab) = args.get("tab").filter(|v| !v.is_null()) {
        picked.push(picked_tab(relay, tab)?);
    }
    match args.get("tabs") {
        None | Some(Value::Null) => {}
        Some(Value::Array(list)) => {
            for tab in list.iter().filter(|v| !v.is_null()) {
                picked.push(picked_tab(relay, tab)?);
            }
        }
        Some(other) => bail!("tabs must be an array of tab ids, not {other}"),
    }
    let group = string(args, "group");
    let idle = match args.get("idleMinutes") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.as_f64().filter(|m| m.is_finite() && *m >= 0.0).with_context(|| format!("idleMinutes must be a number of minutes, 0 or more; got {value}"))?),
    };
    if picked.is_empty() && group.is_none() {
        bail!("Say which tabs to close: tab, tabs or group (idleMinutes only narrows the set).");
    }
    let mut forgotten = Vec::new();
    {
        let mut st = relay.st();
        if let Some(group) = &group {
            let mut members: Vec<i64> = st.tabs.values().filter(|t| t.owner == Owner::Relay && t.options.group.as_ref() == Some(group)).map(|t| t.id).collect();
            members.sort();
            picked.extend(members);
            // Tabs of the group whose browser is away close when it comes back.
            let away: Vec<(String, String, i64)> = st
                .reconnect_owners
                .iter()
                .filter(|(_, k)| k.owner == Owner::Relay && k.options.group.as_ref() == Some(group))
                .map(|(target, k)| (target.clone(), k.browser.clone(), k.tab))
                .chain(
                    st.restorable
                        .iter()
                        .filter(|(_, r)| r.options.group.as_ref() == Some(group))
                        .map(|(target, r)| (target.clone(), r.browser_key.clone(), r.tab)),
                )
                .collect();
            for (target, browser, tab) in away {
                st.reconnect_owners.remove(&target);
                st.restorable.remove(&target);
                st.tombstones.insert(target, browser);
                forgotten.push(tab);
            }
        }
        if let Some(minutes) = idle {
            let limit = Duration::from_secs_f64(minutes * 60.0);
            picked.retain(|tab| {
                st.tabs.get(tab).is_some_and(|t| !t.options.keep_open && t.last_used.elapsed() >= limit) && st.handoff_for_tab(*tab).is_none() && !st.tab_work_busy(*tab)
            });
        }
    }
    picked.dedup();
    if !forgotten.is_empty() {
        relay.schedule_persist();
    }
    let (mut closed, mut released, mut failed) = (forgotten, Vec::new(), Vec::new());
    for tab in picked {
        relay.await_tab(tab).await;
        if let Err(error) = relay.usable_tab(tab) {
            failed.push(json!({ "tab": tab, "error": error.to_string() }));
            continue;
        }
        match tokio::time::timeout(Duration::from_secs(10), relay.close_or_release(tab)).await {
            Ok(Ok("released")) => released.push(tab),
            Ok(Ok(_)) => closed.push(tab),
            Ok(Err(error)) => failed.push(json!({ "tab": tab, "error": error.to_string() })),
            Err(_) => failed.push(json!({ "tab": tab, "error": "the browser didn't close it within 10 s" })),
        }
    }
    let mut output = json!({ "closed": closed });
    if !released.is_empty() {
        output["released"] = json!(released);
        output["note"] = "Lent tabs are given back to the user, not closed.".into();
    }
    let error = !failed.is_empty() && closed.is_empty() && released.is_empty();
    if !failed.is_empty() {
        output["failed"] = json!(failed);
    }
    Ok(ToolOutput { is_error: error, ..json_output(output) })
}

fn handoff_timeout(args: &Value) -> anyhow::Result<Duration> {
    match args.get("timeoutSeconds") {
        None | Some(Value::Null) => Ok(crate::presentation::DEFAULT_HANDOFF_TIMEOUT),
        Some(value) => match value.as_u64().filter(|s| *s > 0) {
            Some(seconds) => Ok(Duration::from_secs(seconds)),
            None => bail!("timeoutSeconds must be a whole number of seconds, at least 1 (it defaults to 600); got {value}"),
        },
    }
}

fn handoff_schema(message: &str) -> Value {
    object(
        json!({
            "message": { "type": "string", "description": message },
            "tab": browse_core::tab_schema(),
            "timeoutSeconds": { "type": "integer", "minimum": 1, "description": "How long to wait for the user. Defaults to 600." },
        }),
        &["message", "tab"],
    )
}

/// The tab a handoff or demonstration runs in, checked and noted as the call's.
async fn handoff_tab(relay: &Arc<Relay>, args: &Value) -> anyhow::Result<i64> {
    let tab = browse_core::require_tab(args)?;
    relay.await_tab(tab).await;
    relay.usable_tab(tab)?;
    relay.note_call_tab(tab);
    Ok(tab)
}

struct HandoffTool;

#[async_trait]
impl Tool for HandoffTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "handoff".into(),
            description: "Ask the user to do something in a tab only a person can do (sign in, 2FA, a payment confirmation, or a captcha you couldn't clear) and wait until they finish. The tab shows a card with your message and a Continue button (the browse toolbar button also continues). Returns `outcome`: continued, timeout, closed (the tab went away) or cancelled. For a captcha, try solving it first before handing off. Re-read the page afterwards: it has probably changed.".into(),
            input_schema: handoff_schema("What the user should do, in one or two plain sentences, e.g. \"Sign in to GitHub, then click Continue.\""),
            output_schema: Some(browse_core::output_schema(json!({ "outcome": { "type": "string", "description": "continued, timeout, closed or cancelled" } }), &["outcome"])),
        }
    }

    async fn call(&self, _ctx: ToolContext, args: Value) -> anyhow::Result<ToolOutput> {
        let relay = relay()?;
        let message = string(&args, "message").context("message is required")?;
        let timeout = handoff_timeout(&args)?;
        let tab = handoff_tab(&relay, &args).await?;
        let result = relay.run_handoff(tab, &message, timeout).await?;
        let output = json!({ "outcome": result.outcome, "tab": tab });
        Ok(if result.outcome == "continued" { json_output(output) } else { ToolOutput { is_error: true, ..json_output(output) } })
    }
}

struct DemonstrateTool;

#[async_trait]
impl Tool for DemonstrateTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "demonstrate".into(),
            description: "Ask the user to show you a flow in a tab, recording what they do until they click Continue: clicks (with a CSS selector, role and name), fills (password values are never recorded), checkbox and select changes, and navigations. Use it when you can't find how to do something and the user can show you. Returns `steps` (structured) and `summary` (one line each) to repeat with the page tools.".into(),
            input_schema: handoff_schema("What the user should demonstrate, e.g. \"Show me how to export the report, then click Continue.\""),
            output_schema: Some(browse_core::output_schema(json!({ "outcome": { "type": "string" }, "steps": { "type": "array" }, "summary": { "type": "array" } }), &["outcome"])),
        }
    }

    async fn call(&self, _ctx: ToolContext, args: Value) -> anyhow::Result<ToolOutput> {
        let relay = relay()?;
        let message = string(&args, "message").unwrap_or_default();
        let timeout = handoff_timeout(&args)?;
        let tab = handoff_tab(&relay, &args).await?;
        let result = crate::demonstrate::demonstrate(&relay, tab, &message, timeout).await?;
        let failed = result["outcome"] != "continued";
        Ok(ToolOutput { is_error: failed, ..json_output(result) })
    }
}

// [browse-macro] Macro commands are extension-backed: the durable macroStore lives in chrome.storage.local,
// never in this Rust relay. Every operation checks the selected tab/browser's link capability before RPC.
struct MacrosTool;

fn macros_schema() -> Value {
    object(json!({
        "action": { "type": "string", "enum": ["save", "list", "get", "delete", "record-on", "record-off", "status"] },
        "id": { "type": "string", "description": "Macro id for get/delete; save may omit it because the relay generates a UUID." },
        "name": { "type": "string", "description": "save: name shown in the extension panel." },
        "startUrl": { "type": "string", "description": "save: URL where replay begins; source B defaults to the recording session's start URL." },
        "startedUrl": { "type": "string", "description": "Alias for `startUrl` when passing raw `demonstrate` output." },
        "steps": { "type": "array", "description": "save: versioned MacroStep list, or raw `demonstrate` output steps." },
        "tab": browse_core::tab_schema(),
        "browser": { "type": "string", "description": "Optional browser id/name for list/get/delete/save when no tab is available." },
    }), &[])
}

fn valid_start_url(value: &str) -> anyhow::Result<String> {
    let parsed = url::Url::parse(value).map_err(|_| anyhow!("startUrl must be an absolute, valid URL"))?;
    if !matches!(parsed.scheme(), "http" | "https" | "file" | "about") {
        bail!("startUrl scheme {} is not supported; use http, https, file or about", parsed.scheme());
    }
    Ok(parsed.to_string())
}

fn uuid() -> String {
    let mut chars: Vec<char> = browse_core::rand::random_hex(16).chars().collect();
    chars[12] = '4'; chars[16] = '8';
    let hex: String = chars.into_iter().collect();
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

fn target_link(relay: &Arc<Relay>, args: &Value, session: Option<&macros::Session>) -> anyhow::Result<Arc<crate::link::Link>> {
    let link = if args.get("tab").is_some_and(|tab| !tab.is_null()) {
        let tab = browse_core::require_tab(args)?;
        relay.st().browser_tab(tab).map(|(link, _)| link).ok_or_else(|| anyhow!("The destination tab is not connected through the browse extension"))?
    } else {
        let st = relay.st();
        let named = args["browser"].as_str().or_else(|| session.map(|s| s.browser_id.as_str()));
        if let Some(name) = named { st.link_by_name(name).ok_or_else(|| anyhow!("No connected browse extension matches browser {name:?}"))? }
        else { st.default_link().ok_or_else(|| anyhow!("The browse extension is not connected; pass a destination tab or browser"))? }
    };
    if !link.supports(CAPABILITY_MACROS) {
        bail!("extension does not support macros; update the browse extension and reconnect it");
    }
    Ok(link)
}

fn demo_candidates(step: &Value) -> anyhow::Result<Vec<SelectorCandidate>> {
    let selector = step["selector"].as_str().filter(|s| !s.trim().is_empty()).ok_or_else(|| anyhow!("demonstrate step needs a stable CSS selector"))?;
    let mut candidates = Vec::new();
    if let (Some(role), Some(name)) = (step["role"].as_str(), step["name"].as_str()) {
        let quoted = serde_json::to_string(name)?;
        candidates.push(SelectorCandidate { kind: CandidateKind::Role, value: format!("role={role}[name={quoted}]") });
    }
    // The element's own text, when the recorder captured one, outlives positional drift; the full name above can
    // still be polluted by dynamic labels (task markers, counters), so the exact own-text candidate sits between.
    if let Some(text) = step["text"].as_str().map(str::trim).filter(|t| !t.is_empty()) {
        candidates.push(SelectorCandidate { kind: CandidateKind::Text, value: text.into() });
    }
    candidates.push(SelectorCandidate { kind: CandidateKind::Css, value: selector.into() });
    Ok(candidates)
}

/// The `demonstrate` recorder emits raw steps rather than MacroStep JSON; transform only facts present in that
/// output. A navigation observed after a demo action is an assertion, never an independent goto.
fn demonstrate_step(step: &Value) -> anyhow::Result<MacroStep> {
    if step["frame"].as_str() != Some("main") { bail!("demonstrate step is from an iframe or has no frame provenance; iframe action is not replayable in MVP"); }
    if let Some(reason) = step["unsupported"].as_str() { bail!("demonstrate step unsupported: {reason}"); }
    let frame = "main".to_string();
    match step["kind"].as_str() {
        Some("click") => Ok(MacroStep::Click { selector_candidates: demo_candidates(step)?, frame }),
        Some("fill") => {
            let value = step["value"].as_str().ok_or_else(|| anyhow!("demonstrate fill needs a string value"))?.to_string();
            let redacted = step["redacted"].as_bool();
            if redacted == Some(true) && !value.is_empty() { bail!("redacted fill must keep an empty value"); }
            Ok(MacroStep::Fill { selector_candidates: demo_candidates(step)?, value, redacted, frame })
        }
        Some("check") => Ok(MacroStep::Check { selector_candidates: demo_candidates(step)?, checked: step["checked"].as_bool().ok_or_else(|| anyhow!("demonstrate check needs checked boolean"))?, frame }),
        Some("select") => Ok(MacroStep::Select { selector_candidates: demo_candidates(step)?, value: step["value"].as_str().ok_or_else(|| anyhow!("demonstrate select needs a value"))?.into(), frame }),
        Some("navigation") => Ok(MacroStep::Navigation { mode:"assert".into(), url:step["url"].as_str().ok_or_else(|| anyhow!("demonstrate navigation needs a URL"))?.into(), frame }),
        Some(kind) => bail!("demonstrate step kind {kind:?} is not supported"),
        None => bail!("demonstrate step needs kind"),
    }
}

fn parse_saved_steps(values: &[Value]) -> anyhow::Result<(Vec<MacroStep>, Vec<String>)> {
    let mut steps = Vec::new();
    let mut incomplete = Vec::new();
    for value in values {
        let raw_demo = value.get("selector").is_some() || (value["kind"] == "navigation" && value.get("mode").is_none()) || value.get("unsupported").is_some();
        let mapped = if raw_demo { demonstrate_step(value) } else { MacroStep::from_json(value).map_err(anyhow::Error::msg) };
        match mapped {
            Ok(step) => steps.push(step),
            Err(error) if raw_demo && (error.to_string().contains("iframe") || error.to_string().contains("unsupported")) => incomplete.push(error.to_string()),
            Err(error) => return Err(error),
        }
    }
    if steps.is_empty() { bail!("a macro needs at least one replayable step"); }
    Ok((steps, incomplete))
}

fn tool_json(value: Value) -> ToolOutput { ToolOutput::text(value.to_string()) }

#[async_trait]
impl Tool for MacrosTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "macros".into(),
            description: "Record, save and manage browser macros. `record-on` captures successful semantic actions in this relay; `save` sends the validated macro to the selected extension's local storage. Demonstrate steps can also be passed to save. Macros contain sensitive values unless the source marked a password fill redacted; review before saving.".into(),
            input_schema: macros_schema(),
            output_schema: None,
        }
    }

    async fn call(&self, _ctx: ToolContext, args: Value) -> anyhow::Result<ToolOutput> {
        let relay = relay()?;
        let store = macros::recording();
        let action = string(&args, "action").unwrap_or_else(|| "status".into());
        match action.as_str() {
            "record-on" => {
                let tab = browse_core::require_tab(&args)?;
                let st = relay.st();
                let (link, _) = st.browser_tab(tab).ok_or_else(|| anyhow!("The selected tab is not connected through the browse extension"))?;
                if !link.supports(CAPABILITY_MACROS) { bail!("extension does not support macros; update the browse extension and reconnect it"); }
                let tab_info = st.tabs.get(&tab).ok_or_else(|| anyhow!("The selected tab is no longer available"))?;
                let start_url = valid_start_url(&tab_info.url)?;
                drop(st);
                if let Some(previous) = store.current() {
                    if previous.state() == SessionState::Active { bail!("a macro recording session is already active; call record-off before starting another"); }
                    if previous.step_count() > 0 { bail!("the previous recording has unsaved steps; save it before starting a new session"); }
                }
                let (session, _) = store.begin(&relay.instance_id, &link.id, &start_url);
                Ok(tool_json(json!({"relayInstanceId":session.relay_instance_id,"sessionId":session.session_id,"browserId":session.browser_id,"state":"active","startUrl":session.start_url,"stepCount":0})))
            }
            "record-off" => {
                let session = store.current().ok_or_else(|| anyhow!("there is no macro recording session to stop"))?;
                let (step_count, incomplete_count) = session.stop().await;
                Ok(tool_json(json!({"relayInstanceId":session.relay_instance_id,"sessionId":session.session_id,"state":"stopped","stepCount":step_count,"incompleteCount":incomplete_count})))
            }
            "status" => Ok(tool_json(macros::status_for_relay(&relay))),
            "save" => {
                let session = store.current();
                let source_b = args.get("steps").is_none() || args["steps"].is_null();
                let (steps, mut incomplete) = if source_b {
                    let session = session.as_ref().ok_or_else(|| anyhow!("no recording session exists; pass demonstrate steps to save a source-A macro"))?;
                    (session.snapshot_steps(), session.snapshot_incomplete())
                } else {
                    let values = args["steps"].as_array().ok_or_else(|| anyhow!("steps must be an array"))?;
                    parse_saved_steps(values)?
                };
                if steps.is_empty() { bail!("a macro needs at least one replayable step"); }
                let name = string(&args, "name").ok_or_else(|| anyhow!("save needs a non-empty name"))?;
                let start_url = args["startUrl"].as_str().or(args["startedUrl"].as_str()).or_else(|| session.as_ref().filter(|_| source_b).map(|s| s.start_url.as_str())).ok_or_else(|| anyhow!("save needs startUrl (or startedUrl from demonstrate)"))?;
                let start_url = valid_start_url(start_url)?;
                let link = target_link(&relay, &args, session.as_deref())?;
                let macro_id = string(&args, "id").unwrap_or_else(uuid);
                let step_values: Vec<Value> = steps.iter().map(MacroStep::to_json).collect();
                let mut record = json!({"schemaVersion":macros::SCHEMA_VERSION,"id":macro_id,"name":name,"createdAt":browse_core::time::now_iso(),"startUrl":start_url,"steps":step_values});
                if source_b && let Some(session) = session.as_ref() { incomplete.extend(session.snapshot_incomplete()); }
                incomplete.sort(); incomplete.dedup();
                if !incomplete.is_empty() { record["incomplete"] = json!({"reasons":incomplete}); }
                let response = relay.ext_link(&link, "macros.save", json!({"macro":record})).await.map_err(|error| anyhow!("could not save macro in extension storage: {error}"))?;
                let mut output = if response.is_object() { response } else { json!({"result":response}) };
                if source_b && steps.iter().any(|step| matches!(step, MacroStep::Fill { redacted: None | Some(false), .. })) {
                    output["warning"] = json!("This recording contains non-redacted form values. Review the macro before keeping or sharing it.");
                }
                Ok(tool_json(output))
            }
            "list" | "get" | "delete" => {
                let session = store.current();
                let link = target_link(&relay, &args, session.as_deref())?;
                let method = match action.as_str() { "list" => "macros.list", "get" => "macros.get", _ => "macros.delete" };
                let params = if action == "list" { Value::Null } else {
                    let id = string(&args, "id").ok_or_else(|| anyhow!("{action} needs a macro id"))?;
                    json!({"id":id})
                };
                let response = relay.ext_link(&link, method, params).await.map_err(|error| anyhow!("extension macro command failed: {error}"))?;
                Ok(tool_json(response))
            }
            _ => bail!("action must be save, list, get, delete, record-on, record-off or status"),
        }
    }
}

struct StatusTool;

#[async_trait]
impl Tool for StatusTool {
    fn spec(&self) -> ToolSpec {
        ToolSpec {
            name: "status".into(),
            description: "Report the relay, the connected browsers (ids to pass as `browser` when opening a tab), pairing state and what to do when no browser is connected (`nextStep`), and the tabs you can use.".into(),
            input_schema: object(json!({}), &[]),
            output_schema: Some(browse_core::output_schema(json!({ "connected": { "type": "boolean" }, "pairingState": { "type": "string" }, "nextStep": { "description": "What to do when no browser is connected, or null" }, "tabs": { "type": "array" } }), &["connected"])),
        }
    }

    async fn call(&self, _ctx: ToolContext, _args: Value) -> anyhow::Result<ToolOutput> {
        let relay = relay()?;
        let extension = relay.extension_status();
        Ok(json_output(json!({
            // Any browser, the extension or one driven directly; `extension.connected` is the extension's alone.
            "connected": extension["browserConnected"],
            "pairingState": extension["pairingState"],
            "nextStep": extension.get("nextStep"),
            "relay": {
                "version": relay.version,
                "endpoint": format!("http://127.0.0.1:{}", relay.port),
                "instanceId": relay.instance_id,
                "startedAt": relay.started_at,
                "pid": std::process::id(),
            },
            "extension": extension,
            "tabs": relay.tab_summaries(),
            "autoUpdate": relay.auto_update_status(),
        })))
    }
}

struct SettingsTool;

#[async_trait]
impl Tool for SettingsTool {
    fn spec(&self) -> ToolSpec {
        let mut properties = serde_json::Map::new();
        for key in crate::settings::AGENT_KEYS {
            let spec = crate::settings::spec(key).unwrap();
            let schema = if key == "idleMinutes" {
                json!({ "anyOf": [{ "type": "integer", "enum": [10, 30, 60] }, { "type": "string", "enum": ["never"] }], "description": spec.label })
            } else {
                json!({ "type": "string", "enum": spec.values, "description": spec.label })
            };
            properties.insert(key.into(), schema);
        }
        ToolSpec {
            name: "settings".into(),
            description: format!(
                "Read or change the user's browse settings from the extension's options page: where agent tabs open (window), how they're grouped (grouping), whether browse collapses their groups by itself (groupCollapse), when untouched agent tabs close (idleMinutes), human-like input (humanInput), muting agent tabs (muteTabs) and handoff notifications (handoffNotifications). Use it only when the user asks to change how browse behaves. Without `set` it returns each setting's stored value, the value in effect and the relay environment variable that overrides it, if any. With `set` it validates every value, applies the change at once and returns what changed: tell the user what you changed. Security switches ({}) are environment-only and can't be read or changed here.",
                crate::settings::SECURITY_VARIABLES.join(", ")
            ),
            input_schema: object(json!({ "set": { "type": "object", "description": "Settings to change; omit to only read them.", "properties": properties, "additionalProperties": false } }), &[]),
            output_schema: Some(browse_core::output_schema(json!({ "settings": { "type": "object" } }), &["settings"])),
        }
    }

    async fn call(&self, _ctx: ToolContext, args: Value) -> anyhow::Result<ToolOutput> {
        let relay = relay()?;
        let direct: Vec<String> = relay.st().drivers.iter().filter(|d| d.connected()).map(|d| d.name.clone()).collect();
        if relay.st().default_link().filter(|l| l.connected()).is_none() && !direct.is_empty() {
            bail!(
                "These settings belong to the browse Chrome extension, which isn't connected; the connected browser ({}) is driven directly and has no settings page. For it, set the relay's environment instead: OPENCODE_BROWSER_HUMAN_INPUT (human-like input on/off), OPENCODE_BROWSER_IDLE_TAB_TTL_MS (idle tab cleanup), and the security switches ({}).",
                direct.join(", "),
                crate::settings::SECURITY_VARIABLES.join(", ")
            );
        }
        let link = relay.st().default_link().filter(|l| l.connected()).ok_or_else(|| {
            anyhow!("The browse extension isn't connected, so its settings can't be read or changed. Ask the user to open the browser with the extension; its options page shows whether it's connected.")
        })?;
        let read = |answer: Result<Value, crate::link::RpcError>| -> anyhow::Result<Vec<(String, String)>> {
            let answer = answer.map_err(|error| match error.to_string() {
                text if text.contains("Invalid extension command") => anyhow!("The connected browse extension is too old to read or change settings from here. Update it, or change them on its options page."),
                text => anyhow!(text),
            })?;
            crate::settings::from_extension(&answer).map_err(|e| anyhow!(e))
        };
        let before = read(relay.ext_link(&link, "settings.get", Value::Null).await)?;
        let Some(set) = args.get("set").filter(|v| !v.is_null()) else {
            return Ok(json_output(json!({ "settings": crate::settings::report(&before), "note": crate::settings::security_note() })));
        };
        let requested = crate::settings::parse_changes(set).map_err(|e| anyhow!(e))?;
        let fixed: Vec<&str> = crate::settings::overrides().iter().map(|(k, _, _)| *k).collect();
        let writable: Vec<(String, String)> = requested.iter().filter(|(k, _)| !fixed.contains(&k.as_str())).cloned().collect();
        let after = if writable.is_empty() {
            before.clone()
        } else {
            read(relay.ext_link(&link, "settings.set", json!({ "values": crate::settings::to_extension(&writable) })).await)?
        };
        crate::rlog!("settings.set", changes = writable.iter().map(|(k, _)| k.clone()).collect::<Vec<_>>().join(","));
        Ok(json_output(crate::settings::describe_changes(&before, &after, &requested)))
    }
}

/// The relay's tools. They find the relay through the call, so they only work in the relay `serve` runs.
pub fn tools() -> Vec<Arc<dyn Tool>> {
    vec![
        Arc::new(StatusTool),
        Arc::new(TabsTool),
        Arc::new(HandoffTool),
        Arc::new(DemonstrateTool),
        Arc::new(MacrosTool),
        Arc::new(SettingsTool),
    ]
}

#[cfg(test)]
mod demo_candidates_tests {
    use super::*;
    use crate::macros::CandidateKind;

    #[test]
    fn candidates_order_role_text_css_when_own_text_was_captured() {
        let step = json!({ "kind": "click", "selector": "#root > button:nth-of-type(2)", "role": "button", "name": "TOD-409browse \u{2b55}\u{2b55}\u{2b55}", "text": "maiii" });
        let candidates = demo_candidates(&step).unwrap();
        let kinds: Vec<_> = candidates.iter().map(|c| c.kind).collect();
        assert_eq!(kinds, [CandidateKind::Role, CandidateKind::Text, CandidateKind::Css]);
        assert_eq!(candidates[0].value, "role=button[name=\"TOD-409browse \u{2b55}\u{2b55}\u{2b55}\"]");
        assert_eq!(candidates[1].value, "maiii");
        assert_eq!(candidates[2].value, "#root > button:nth-of-type(2)");
    }

    #[test]
    fn candidates_stay_role_css_without_captured_text() {
        let step = json!({ "kind": "click", "selector": "#save", "role": "button", "name": "Save" });
        let candidates = demo_candidates(&step).unwrap();
        let kinds: Vec<_> = candidates.iter().map(|c| c.kind).collect();
        assert_eq!(kinds, [CandidateKind::Role, CandidateKind::Css]);
    }

    #[test]
    fn blank_or_missing_text_is_dropped() {
        let step = json!({ "kind": "click", "selector": "#save", "role": "button", "name": "Save", "text": "   " });
        let candidates = demo_candidates(&step).unwrap();
        assert_eq!(candidates.iter().filter(|c| c.kind == CandidateKind::Text).count(), 0);
        let step = json!({ "kind": "click", "selector": "#save", "role": "button", "name": "Save", "text": "" });
        assert_eq!(demo_candidates(&step).unwrap().len(), 2);
    }

    #[test]
    fn missing_selector_fails_closed() {
        assert!(demo_candidates(&json!({ "kind": "click", "role": "button", "name": "Save" })).is_err());
    }
}
