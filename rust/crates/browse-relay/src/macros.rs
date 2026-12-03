//! [browse-macro] Macro recording: record-session state and the single wrapper around relay tools. The wrapper is
//! installed in browse/src/relay.rs before browse_script::tools clones the tool Arcs, so HTTP/MCP and QuickJS execute
//! calls share one capture point and are never double-recorded.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use browse_core::{Tool, ToolContext, ToolOutput, ToolSpec};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const SCHEMA_VERSION: u32 = 1;
const STEP_CAP: usize = 500;
const MAIN: &str = "main";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SelectorCandidate {
    #[serde(rename = "type")]
    pub kind: CandidateKind,
    pub value: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CandidateKind { Css, Text, Role }

impl CandidateKind {
    fn parse(value: &str) -> Result<Self, String> {
        match value {
            "css" => Ok(Self::Css), "text" => Ok(Self::Text), "role" => Ok(Self::Role),
            other => Err(format!("selector candidate type must be css, text or role, not {other:?}")),
        }
    }
    fn name(self) -> &'static str { match self { Self::Css => "css", Self::Text => "text", Self::Role => "role" } }
}

#[derive(Debug, Clone, PartialEq)]
pub enum MacroStep {
    Click { selector_candidates: Vec<SelectorCandidate>, frame: String },
    Fill { selector_candidates: Vec<SelectorCandidate>, value: String, redacted: Option<bool>, frame: String },
    Check { selector_candidates: Vec<SelectorCandidate>, checked: bool, frame: String },
    Select { selector_candidates: Vec<SelectorCandidate>, value: String, frame: String },
    Press { key: String, frame: String },
    Wait { condition: String, value: String, timeout_ms: u64, frame: String },
    Navigation { mode: String, url: String, frame: String },
}

impl MacroStep {
    pub fn kind(&self) -> &'static str {
        match self { Self::Click { .. } => "click", Self::Fill { .. } => "fill", Self::Check { .. } => "check", Self::Select { .. } => "select", Self::Press { .. } => "press", Self::Wait { .. } => "wait", Self::Navigation { .. } => "navigation" }
    }
    pub fn is_replayable(&self) -> bool {
        let main = |frame: &str| frame == MAIN;
        match self {
            Self::Click { selector_candidates, frame } | Self::Fill { selector_candidates, frame, .. } | Self::Check { selector_candidates, frame, .. } | Self::Select { selector_candidates, frame, .. } => main(frame) && !selector_candidates.is_empty(),
            Self::Press { frame, .. } | Self::Navigation { frame, .. } => main(frame),
            Self::Wait { condition, value, timeout_ms, frame } => main(frame) && matches!(condition.as_str(), "url" | "selector") && !value.is_empty() && *timeout_ms > 0,
        }
    }
    pub fn to_json(&self) -> Value {
        let candidates = |items: &[SelectorCandidate]| Value::Array(items.iter().map(|item| json!({"type": item.kind.name(), "value": item.value})).collect());
        match self {
            Self::Click { selector_candidates, frame } => json!({"kind":"click", "selectorCandidates":candidates(selector_candidates), "frame":frame}),
            Self::Fill { selector_candidates, value, redacted, frame } => {
                let mut out = json!({"kind":"fill", "selectorCandidates":candidates(selector_candidates), "value":value, "frame":frame});
                if let Some(redacted) = redacted { out["redacted"] = json!(redacted); }
                out
            }
            Self::Check { selector_candidates, checked, frame } => json!({"kind":"check", "selectorCandidates":candidates(selector_candidates), "checked":checked, "frame":frame}),
            Self::Select { selector_candidates, value, frame } => json!({"kind":"select", "selectorCandidates":candidates(selector_candidates), "value":value, "frame":frame}),
            Self::Press { key, frame } => json!({"kind":"press", "key":key, "frame":frame}),
            // The union discriminator is `kind:"wait"`; its url|selector discriminator is `condition`.
            Self::Wait { condition, value, timeout_ms, frame } => json!({"kind":"wait", "condition":condition, "value":value, "timeoutMs":timeout_ms, "frame":frame}),
            Self::Navigation { mode, url, frame } => json!({"kind":"navigation", "mode":mode, "url":url, "frame":frame}),
        }
    }
    pub fn from_json(value: &Value) -> Result<Self, String> {
        let string = |key: &str| value[key].as_str().map(str::to_string).ok_or_else(|| format!("{key} must be a string"));
        let frame = string("frame")?;
        if frame != MAIN { return Err("only main-frame steps are replayable in MVP".into()); }
        let candidates = || -> Result<Vec<SelectorCandidate>, String> {
            let list = value["selectorCandidates"].as_array().ok_or("selectorCandidates must be an array")?;
            if list.is_empty() { return Err("selectorCandidates must not be empty".into()); }
            list.iter().map(|entry| {
                let kind = CandidateKind::parse(entry["type"].as_str().ok_or("selector candidate needs type")?)?;
                let value = entry["value"].as_str().filter(|s| !s.trim().is_empty()).ok_or("selector candidate needs non-empty value")?;
                Ok(SelectorCandidate { kind, value: value.into() })
            }).collect()
        };
        let allowed = |keys: &[&str]| -> Result<(), String> {
            let object = value.as_object().ok_or("step must be an object")?;
            if let Some(extra) = object.keys().find(|key| !keys.contains(&key.as_str())) { return Err(format!("unexpected step field {extra:?}")); }
            Ok(())
        };
        let step = match value["kind"].as_str() {
            Some("click") => { allowed(&["kind", "selectorCandidates", "frame"])?; Self::Click { selector_candidates: candidates()?, frame } },
            Some("fill") => {
                allowed(&["kind", "selectorCandidates", "value", "redacted", "frame"])?;
                let value_text = string("value")?;
                let redacted = match value.get("redacted") { None => None, Some(flag) => Some(flag.as_bool().ok_or("redacted must be a boolean")?) };
                if redacted == Some(true) && !value_text.is_empty() { return Err("redacted fill must have an empty value".into()); }
                Self::Fill { selector_candidates: candidates()?, value: value_text, redacted, frame }
            }
            Some("check") => { allowed(&["kind", "selectorCandidates", "checked", "frame"])?; Self::Check { selector_candidates: candidates()?, checked: value["checked"].as_bool().ok_or("checked must be a boolean")?, frame } },
            Some("select") => { allowed(&["kind", "selectorCandidates", "value", "frame"])?; Self::Select { selector_candidates: candidates()?, value: string("value")?, frame } },
            Some("press") => {
                allowed(&["kind", "key", "frame"])?;
                let key = string("key")?;
                if key.trim().is_empty() { return Err("key must not be empty".into()); }
                Self::Press { key, frame }
            },
            Some("wait") => {
                allowed(&["kind", "condition", "value", "timeoutMs", "frame"])?;
                let condition = string("condition")?;
                if !matches!(condition.as_str(), "url" | "selector") { return Err("wait condition must be url or selector".into()); }
                let wait_value = string("value")?;
                if wait_value.is_empty() { return Err("wait value must not be empty".into()); }
                let timeout_ms = value["timeoutMs"].as_u64().ok_or("timeoutMs must be a non-negative integer")?;
                if timeout_ms == 0 { return Err("timeoutMs must be greater than zero".into()); }
                Self::Wait { condition, value: wait_value, timeout_ms, frame }
            }
            Some("navigation") => {
                allowed(&["kind", "mode", "url", "frame"])?;
                let mode = string("mode")?;
                if !matches!(mode.as_str(), "goto" | "assert") { return Err("navigation mode must be goto or assert".into()); }
                let url = string("url")?;
                let parsed = url::Url::parse(&url).map_err(|_| "navigation url must be absolute and valid".to_string())?;
                if !matches!(parsed.scheme(), "http" | "https" | "file" | "about") { return Err(format!("navigation URL scheme {} is not supported", parsed.scheme())); }
                Self::Navigation { mode, url, frame }
            }
            Some(other) => return Err(format!("unknown step kind {other:?}")),
            None => return Err("step needs a kind".into()),
        };
        if !step.is_replayable() { return Err(format!("{} step is not replayable", step.kind())); }
        Ok(step)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionState { Active, Stopped }

/// One relay's only record session. Step and reason snapshots are taken under their own locks; no secret or URL is
/// logged. The extension compares this identity after reconnect to distinguish an active session from a lost one.
pub struct Session {
    pub session_id: String,
    pub relay_instance_id: String,
    pub browser_id: String,
    pub start_url: String,
    steps: Mutex<Vec<MacroStep>>,
    incomplete: Mutex<Vec<String>>,
    state: Mutex<SessionState>,
    in_flight: AtomicUsize,
    overflow: AtomicBool,
}

impl Session {
    fn new(relay_instance_id: &str, browser_id: &str, start_url: &str) -> Arc<Self> {
        Arc::new(Self {
            session_id: random_uuid(), relay_instance_id: relay_instance_id.into(), browser_id: browser_id.into(), start_url: start_url.into(),
            steps: Mutex::new(Vec::new()), incomplete: Mutex::new(Vec::new()), state: Mutex::new(SessionState::Active),
            in_flight: AtomicUsize::new(0), overflow: AtomicBool::new(false),
        })
    }
    fn enter(&self) -> bool {
        let state = self.state.lock().unwrap();
        if *state != SessionState::Active { return false; }
        self.in_flight.fetch_add(1, Ordering::SeqCst);
        true
    }
    fn leave(&self) { self.in_flight.fetch_sub(1, Ordering::SeqCst); }
    fn capture(&self, steps: Vec<MacroStep>) {
        let mut buffered = self.steps.lock().unwrap();
        if self.overflow.load(Ordering::SeqCst) { self.note_incomplete("recording stopped after 500 steps; later actions were not recorded".into()); return; }
        for step in steps {
            if buffered.len() >= STEP_CAP {
                self.overflow.store(true, Ordering::SeqCst);
                self.note_incomplete("recording stopped after 500 steps; later actions were not recorded".into());
                break;
            }
            buffered.push(step);
        }
    }
    fn note_incomplete(&self, reason: String) {
        let mut reasons = self.incomplete.lock().unwrap();
        if !reasons.contains(&reason) {
            if reasons.len() < 50 { reasons.push(reason); }
            else if !reasons.last().is_some_and(|last| last == "+ more unmatched actions") { reasons.push("+ more unmatched actions".into()); }
        }
    }
    pub fn state(&self) -> SessionState { *self.state.lock().unwrap() }
    pub fn step_count(&self) -> usize { self.steps.lock().unwrap().len() }
    pub fn snapshot_steps(&self) -> Vec<MacroStep> { self.steps.lock().unwrap().clone() }
    pub fn snapshot_incomplete(&self) -> Vec<String> { self.incomplete.lock().unwrap().clone() }
    /// Record-off linearizes by closing the gate, then asynchronously drains calls which entered before it. A second
    /// concurrent record-off also waits for that same drain instead of returning a premature count.
    pub async fn stop(&self) -> (usize, usize) {
        *self.state.lock().unwrap() = SessionState::Stopped;
        while self.in_flight.load(Ordering::SeqCst) > 0 { tokio::time::sleep(Duration::from_millis(20)).await; }
        (self.step_count(), self.snapshot_incomplete().len())
    }
}

#[derive(Default)]
pub struct RecordStore { session: Mutex<Option<Arc<Session>>> }
impl RecordStore {
    pub fn new() -> Arc<Self> { Arc::new(Self::default()) }
    pub fn begin(self: &Arc<Self>, instance: &str, browser: &str, start_url: &str) -> (Arc<Session>, Option<usize>) {
        let mut current = self.session.lock().unwrap();
        let replaced = current.as_ref().filter(|s| s.step_count() > 0).map(|s| s.step_count());
        let session = Session::new(instance, browser, start_url);
        *current = Some(session.clone());
        (session, replaced)
    }
    fn active(self: &Arc<Self>) -> Option<Arc<Session>> {
        let session = self.session.lock().unwrap().clone()?;
        (session.state() == SessionState::Active).then_some(session)
    }
    pub fn current(&self) -> Option<Arc<Session>> { self.session.lock().unwrap().clone() }
}

pub fn recording() -> Arc<RecordStore> {
    static STORE: OnceLock<Arc<RecordStore>> = OnceLock::new();
    STORE.get_or_init(RecordStore::new).clone()
}

/// Status returned to the extension on reconnect and by `browse.macros({action:"status"})`. An active session
/// whose selected extension is temporarily offline remains `disconnected`; a relay restart has no matching session
/// and reports `lost`, so the extension never pretends the previous buffer survived.
pub fn status_for_relay(relay: &Arc<crate::relay::Relay>) -> Value {
    status_for_store(relay, &recording())
}

pub fn status_for_store(relay: &Arc<crate::relay::Relay>, store: &RecordStore) -> Value {
    let session = store.current();
    let (session_id, browser_id, state, step_count) = match session {
        Some(session) if session.relay_instance_id != relay.instance_id => (Some(session.session_id.clone()), Some(session.browser_id.clone()), "lost", session.step_count()),
        Some(session) if session.state() == SessionState::Stopped => (Some(session.session_id.clone()), Some(session.browser_id.clone()), "stopped", session.step_count()),
        Some(session) => {
            let connected = relay.st().link_by_name(&session.browser_id).is_some_and(|link| link.connected());
            (Some(session.session_id.clone()), Some(session.browser_id.clone()), if connected { "active" } else { "disconnected" }, session.step_count())
        }
        None => (None, None, "lost", 0),
    };
    json!({ "relayInstanceId": relay.instance_id, "sessionId": session_id, "browserId": browser_id, "state": state, "stepCount": step_count })
}

fn random_uuid() -> String {
    let mut chars: Vec<char> = browse_core::rand::random_hex(16).chars().collect();
    chars[12] = '4'; chars[16] = '8';
    let hex: String = chars.into_iter().collect();
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Class { Captured, Incomplete, Observational }
fn classify(name: &str) -> Class {
    match name {
        "navigate" | "click" | "fill" | "press" | "select" | "wait_for" => Class::Captured,
        "type" | "hover" | "scroll" | "drag" | "eval" | "upload" | "dialog" | "emulate" | "webmcp" | "handoff" | "demonstrate" | "recording" => Class::Incomplete,
        "snapshot" | "ariaSnapshot" | "aria_snapshot" | "screenshot" | "screenshot_diff" | "network" | "console" | "tabs" | "status" | "settings" | "pdf" | "macros" | "execute" => Class::Observational,
        // An unknown tool can mutate the page, so fail closed rather than silently omitting its effect.
        _ => Class::Incomplete,
    }
}
fn incomplete_reason(name: &str) -> String {
    match name {
        "type" => "type only appends text and its final field value is unknown; it is not recorded as fill".into(),
        "hover" => "hover is not replayable in MVP: the pointer state can't be reproduced".into(),
        "scroll" => "scroll is not replayable in MVP: the resulting position isn't reliable".into(),
        "drag" => "drag is not replayable in MVP".into(),
        "eval" => "eval may have arbitrary side effects and cannot be represented by macro steps".into(),
        "upload" => "upload is not replayable: it depends on local files".into(),
        "dialog" => "dialog handling depends on live page state and is not replayable".into(),
        "emulate" => "emulate changes device state and is not replayable".into(),
        "webmcp" => "webmcp invokes page-side tools and is not replayable".into(),
        "handoff" => "handoff lets the user change page state; its action is not captured by this recording session".into(),
        "demonstrate" => "demonstrate is a separate recording source; save its returned steps explicitly".into(),
        "recording" => "recording captures media state but has no replayable macro step".into(),
        other => format!("unknown tool {other} may change page state and has no macro mapping"),
    }
}

fn output_value(output: &ToolOutput) -> Option<Value> {
    if let Some(value) = &output.structured_content { return Some(value.clone()); }
    output.content.iter().find_map(|content| match content {
        browse_core::Content::Text { text } => serde_json::from_str(text).ok(),
        _ => None,
    })
}

enum Mapped { Steps(Vec<MacroStep>), Incomplete(String) }
fn selector(args: &Value) -> Result<String, String> {
    if args.get("x").is_some() || args.get("y").is_some() { return Err("coordinate-only target has no selector".into()); }
    let selector = args["selector"].as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or("only snapshot refs or no target were provided; a stable selector is needed")?;
    if selector.contains(">> frame >>") || selector.contains("internal:control=enter-frame") { return Err("iframe action is not replayable in MVP".into()); }
    Ok(selector.into())
}
fn css(args: &Value) -> Result<Vec<SelectorCandidate>, String> {
    let value = selector(args)?;
    // The replay matcher compares a Text candidate's value to the element's text verbatim, so the `text=` input
    // prefix is grammar, not content: strip it or the candidate can never match anything.
    if let Some(text) = value.strip_prefix("text=") { return Ok(vec![SelectorCandidate { kind: CandidateKind::Text, value: text.into() }]); }
    let kind = if value.starts_with("role=") { CandidateKind::Role } else { CandidateKind::Css };
    Ok(vec![SelectorCandidate { kind, value }])
}
fn map_action(name: &str, args: &Value, output: Option<&Value>) -> Mapped {
    let incomplete = |why: String| Mapped::Incomplete(why);
    match name {
        "navigate" => {
            if args["action"].as_str().is_some_and(|action| action != "goto") { return incomplete(format!("navigate {} isn't a goto step", args["action"])); }
            match args["url"].as_str().filter(|url| !url.trim().is_empty()) {
                Some(url) => Mapped::Steps(vec![MacroStep::Navigation { mode:"goto".into(), url:url.into(), frame:MAIN.into() }]),
                None => incomplete("navigate needs a URL to make a goto step".into()),
            }
        }
        "click" => match css(args) {
            Ok(selector_candidates) => {
                let mut steps = vec![MacroStep::Click { selector_candidates, frame:MAIN.into() }];
                // The action result is the only causal evidence that this click navigated. Record that URL as an
                // assertion after the click instead of replaying the destination independently as a goto.
                if let Some(result) = output.filter(|result| result["navigated"] == true || result["urlChanged"].is_object()) {
                    if let Some(url) = result["url"].as_str().filter(|url| !url.is_empty()) {
                        steps.push(MacroStep::Navigation { mode:"assert".into(), url:url.into(), frame:MAIN.into() });
                    }
                }
                Mapped::Steps(steps)
            }
            Err(e) => incomplete(format!("click {e}")),
        },
        "fill" => {
            if let Some(fields) = args["fields"].as_array() {
                if fields.len() != 1 { return incomplete("fill.fields with multiple fields isn't replayable in MVP".into()); }
                let mut one = fields[0].clone();
                if args["submit"] == true { one["submit"] = json!(true); }
                return map_action("fill", &one, output);
            }
            let step = if let Some(checked) = args["checked"].as_bool() {
                match css(args) { Ok(selector_candidates) => MacroStep::Check { selector_candidates, checked, frame:MAIN.into() }, Err(e) => return incomplete(format!("fill {e}")) }
            } else if let Some(value) = args["value"].as_str() {
                match css(args) { Ok(selector_candidates) => MacroStep::Fill { selector_candidates, value:value.into(), redacted:None, frame:MAIN.into() }, Err(e) => return incomplete(format!("fill {e}")) }
            } else { return incomplete("fill needs value or checked".into()) };
            let mut steps = vec![step];
            if args["submit"] == true { steps.push(MacroStep::Press { key:"Enter".into(), frame:MAIN.into() }); }
            Mapped::Steps(steps)
        }
        "press" => {
            let key = match &args["key"] { Value::String(key) => vec![key.clone()], Value::Array(keys) if !keys.is_empty() => keys.iter().filter_map(Value::as_str).map(str::to_string).collect(), _ => return incomplete("press needs a string or non-empty list of keys".into()) };
            let count = args["count"].as_u64().unwrap_or(1).clamp(1,100) as usize;
            Mapped::Steps(key.into_iter().cycle().take(count * match &args["key"] { Value::Array(keys) => keys.len(), _ => 1 }).map(|key| MacroStep::Press { key, frame:MAIN.into() }).collect())
        }
        "select" => {
            let value = match &args["values"] { Value::String(value) => value.clone(), Value::Array(values) if values.len() == 1 => match &values[0] { Value::String(s) => s.clone(), Value::Number(n) => n.to_string(), _ => return incomplete("select value must be a string or integer".into()) }, Value::Array(values) if values.len() > 1 => return incomplete("select multiple not replayable in MVP".into()), _ => return incomplete("select needs one value".into()) };
            match css(args) { Ok(selector_candidates) => Mapped::Steps(vec![MacroStep::Select { selector_candidates, value, frame:MAIN.into() }]), Err(e) => incomplete(format!("select {e}")) }
        }
        "wait_for" => {
            let unsupported = ["text", "textGone", "urlRegex", "state", "load", "ms"].iter().any(|key| !args[*key].is_null());
            if unsupported { return incomplete("wait_for condition can't be replayed by the macro schema".into()); }
            let timeout_ms = args["timeout"].as_u64().unwrap_or(10_000);
            if timeout_ms == 0 { return incomplete("wait_for timeout must be greater than zero".into()); }
            if let Some(url) = args["url"].as_str().filter(|url| !url.is_empty()) { return Mapped::Steps(vec![MacroStep::Wait { condition:"url".into(), value:url.into(), timeout_ms, frame:MAIN.into() }]); }
            match css(args) { Ok(candidates) => Mapped::Steps(vec![MacroStep::Wait { condition:"selector".into(), value:candidates[0].value.clone(), timeout_ms, frame:MAIN.into() }]), Err(e) => incomplete(format!("wait_for {e}")) }
        }
        _ => incomplete(format!("{name} has no macro mapping")),
    }
}

fn call_browser_id(ctx: &ToolContext, args: &Value) -> Option<String> {
    crate::serve::RELAY.try_with(|relay| {
        let st = relay.st();
        if let Some(tab_value) = args.get("tab").filter(|tab| !tab.is_null()) {
            let tab = ctx.browser.resolve_tab(tab_value).ok()?;
            st.tabs.get(&tab).and_then(|entry| st.browser_id_of(entry))
        } else {
            st.default_link().map(|link| link.id.clone())
        }
    }).ok().flatten()
}

pub struct RecordingTool { inner: Arc<dyn Tool>, name: String, store: Arc<RecordStore> }
impl RecordingTool {
    pub fn wrap_all(tools: Vec<Arc<dyn Tool>>, store: &Arc<RecordStore>) -> Vec<Arc<dyn Tool>> {
        tools.into_iter().map(|inner| {
            let name = inner.spec().name;
            Arc::new(Self { inner, name, store:store.clone() }) as Arc<dyn Tool>
        }).collect()
    }
}
#[async_trait]
impl Tool for RecordingTool {
    fn spec(&self) -> ToolSpec { self.inner.spec() }
    async fn call(&self, ctx: ToolContext, args: Value) -> anyhow::Result<ToolOutput> {
        let class = classify(&self.name);
        let session = if class == Class::Observational { None } else { self.store.active() };
        let session = session.filter(|session| {
            if let Some(browser_id) = call_browser_id(&ctx, &args) {
                if browser_id != session.browser_id {
                    session.note_incomplete("action targeted a different browser than this recording session".into());
                    return false;
                }
            }
            session.enter()
        });
        if let (Some(session), Class::Incomplete) = (&session, class) { session.note_incomplete(incomplete_reason(&self.name)); }
        let result = self.inner.call(ctx, args.clone()).await;
        if let Some(session) = session {
            // A call admitted before record-off still commits its captured step before decrementing in_flight.
            if class == Class::Captured && matches!(&result, Ok(output) if !output.is_error) {
                let output = output_value(result.as_ref().expect("success checked above"));
                match map_action(&self.name, &args, output.as_ref()) { Mapped::Steps(steps) => session.capture(steps), Mapped::Incomplete(reason) => session.note_incomplete(reason) }
            }
            session.leave();
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn steps(value: Mapped) -> Vec<MacroStep> { match value { Mapped::Steps(s) => s, Mapped::Incomplete(e) => panic!("expected steps, got {e}") } }
    fn reason(value: Mapped) -> String { match value { Mapped::Incomplete(e) => e, Mapped::Steps(_) => panic!("expected incomplete") } }

    #[test] fn goto_and_non_goto_mapping() {
        assert_eq!(steps(map_action("navigate", &json!({"url":"https://example.com"}), None))[0].kind(), "navigation");
        assert!(reason(map_action("navigate", &json!({"action":"reload"}), None)).contains("reload"));
    }
    #[test] fn text_prefix_is_grammar_not_content() {
        let candidates = css(&json!({"selector":"text=\u{110}\u{103}ng nh\u{e2}p"})).unwrap();
        assert_eq!(candidates[0].kind, CandidateKind::Text);
        assert_eq!(candidates[0].value, "\u{110}\u{103}ng nh\u{e2}p");
    }
    #[test] fn stable_selector_only_and_iframe_fail_closed() {
        assert_eq!(steps(map_action("click", &json!({"selector":"#save"}), None))[0].kind(), "click");
        assert!(reason(map_action("click", &json!({"ref":"e2"}), None)).contains("snapshot refs"));
        assert!(reason(map_action("click", &json!({"x":1,"y":2}), None)).contains("coordinate"));
        assert!(reason(map_action("click", &json!({"selector":"iframe >> frame >> #pay"}), None)).contains("iframe"));
    }
    #[test] fn fill_check_submit_and_multi_fields() {
        let mapped = steps(map_action("fill", &json!({"selector":"#name","value":"Q","submit":true}), None));
        assert_eq!(mapped.iter().map(MacroStep::kind).collect::<Vec<_>>(), ["fill","press"]);
        assert_eq!(steps(map_action("fill", &json!({"selector":"#ok","checked":false}), None))[0].kind(), "check");
        assert_eq!(steps(map_action("fill", &json!({"fields":[{"selector":"#a","value":"a"}]}), None))[0].kind(), "fill");
        assert!(reason(map_action("fill", &json!({"fields":[{"selector":"#a","value":"a"},{"selector":"#b","value":"b"}]}), None)).contains("fields"));
    }
    #[test] fn classification_is_closed_and_only_known_observational_tools_pass_through() {
        assert_eq!(classify("click"), Class::Captured);
        assert_eq!(classify("snapshot"), Class::Observational);
        assert_eq!(classify("unknown_mutator"), Class::Incomplete);
        assert_eq!(classify("demonstrate"), Class::Incomplete);
    }
    #[test] fn press_key_lists_expand_in_order_and_count_repeats() {
        let pressed = steps(map_action("press", &json!({"key":["Control+A","Delete"],"count":2}), None));
        let keys: Vec<&str> = pressed.iter().map(|step| match step { MacroStep::Press { key, .. } => key.as_str(), _ => "" }).collect();
        assert_eq!(keys, ["Control+A", "Delete", "Control+A", "Delete"]);
    }
    #[test] fn type_multi_select_and_side_effects_fail_closed() {
        assert!(incomplete_reason("type").contains("appends"));
        assert!(reason(map_action("select", &json!({"selector":"#tags","values":["a","b"]}), None)).contains("multiple"));
        for tool in ["eval","hover","scroll","drag","upload","dialog","emulate","webmcp"] { assert!(!incomplete_reason(tool).is_empty()); }
    }
    #[test] fn wait_for_maps_one_supported_condition() {
        assert_eq!(steps(map_action("wait_for", &json!({"url":"/checkout"}), None))[0].kind(), "wait");
        assert!(reason(map_action("wait_for", &json!({"text":"done"}), None)).contains("condition"));
    }
    #[test] fn strict_step_schema_and_frame_validation() {
        let valid = json!({"kind":"fill","selectorCandidates":[{"type":"css","value":"#name"}],"value":"Q","frame":"main"});
        let step = MacroStep::from_json(&valid).unwrap();
        assert_eq!(MacroStep::from_json(&step.to_json()).unwrap(), step);
        let iframe = json!({"kind":"click","selectorCandidates":[{"type":"css","value":"#same"}],"frame":"iframe"});
        assert!(MacroStep::from_json(&iframe).unwrap_err().contains("main-frame"));
        let bad = json!({"kind":"wait","condition":"text","value":"done","timeoutMs":10,"frame":"main"});
        assert!(MacroStep::from_json(&bad).unwrap_err().contains("condition"));
    }
    #[tokio::test] async fn cap_and_record_off_linearization() {
        let store = RecordStore::new();
        let (session, _) = store.begin("instance", "browser", "https://example.com/");
        let mut many = Vec::new();
        for i in 0..501 { many.push(MacroStep::Press { key:format!("K{i}"), frame:MAIN.into() }); }
        session.capture(many);
        assert_eq!(session.step_count(), 500);
        assert!(session.snapshot_incomplete().iter().any(|s| s.contains("500")));
        let (count, _) = session.stop().await;
        assert_eq!(count, 500);
        assert!(!session.enter());
    }
    #[tokio::test] async fn record_off_waits_for_a_previously_entered_action_to_commit() {
        let store = RecordStore::new();
        let (session, _) = store.begin("instance", "browser", "https://example.com/");
        assert!(session.enter());
        let stopping = session.clone();
        let off = tokio::spawn(async move { stopping.stop().await });
        tokio::time::sleep(Duration::from_millis(40)).await;
        session.capture(vec![MacroStep::Press { key:"Enter".into(), frame:MAIN.into() }]);
        session.leave();
        let (steps, incomplete) = off.await.unwrap();
        assert_eq!(steps, 1);
        assert_eq!(incomplete, 0);
        assert!(!session.enter(), "record-off closed the admission gate");
    }
}
