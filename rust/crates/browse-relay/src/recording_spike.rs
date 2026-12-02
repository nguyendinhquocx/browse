//! [browse-macro][SPIKE] Task T2 recon (SPEC-2026-12-02-browse-macro): proves that wrapping the assembled tool set
//! once — at browse/src/relay.rs `local_tools`, before `browse_script::tools` clones the same Arcs into the execute
//! tool's map — makes every lane (relay HTTP / MCP plain, QuickJS execute) see each successful semantic action
//! exactly once, and failed actions never. Production home (T3): a real record-session buffer behind a `macros`
//! tool; this spike only establishes the wiring and is not merged beyond `recon/t2-mapping`.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use browse_core::{Tool, ToolContext, ToolOutput, ToolSpec};
use serde_json::{Value, json};

/// The semantic actions exercised by this spike. T3 expands this to the full spec boundary.
const SPIKE_CAPTURED: &[&str] = &["navigate", "click", "fill"];
const SPIKE_NON_MAPPABLE: &[&str] = &["eval"];

/// Shared append-only log standing in for the T3 record-session buffer.
#[derive(Clone, Default)]
pub struct CaptureLog(pub Arc<Mutex<Vec<Value>>>);

impl CaptureLog {
    pub fn snapshot(&self) -> Vec<Value> {
        self.0.lock().unwrap().clone()
    }

    pub fn count(&self, tool: &str) -> usize {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter(|entry| entry["tool"] == json!(tool) && entry["captured"] == true)
            .count()
    }

    pub fn incomplete_reasons(&self) -> Vec<String> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter_map(|entry| entry["incomplete"].as_str().map(str::to_string))
            .collect()
    }

    fn append(&self, entry: Value) {
        self.0.lock().unwrap().push(entry);
    }
}

/// Wraps one tool: a successful captured action appends to the log exactly once, everything else never does.
/// `spec` delegates unchanged, so tool listing is untouched by the wrapper.
pub struct RecordingTool {
    inner: Arc<dyn Tool>,
    name: String,
    log: CaptureLog,
}

impl RecordingTool {
    /// Wraps every tool once. Call at the assembly point, before `browse_script::tools` clones the same Arcs,
    /// so the execute tool's map holds the wrapped instances and scripts capture through them.
    pub fn wrap_all(tools: Vec<Arc<dyn Tool>>, log: &CaptureLog) -> Vec<Arc<dyn Tool>> {
        tools
            .into_iter()
            .map(|inner| {
                let name = inner.spec().name;
                Arc::new(RecordingTool {
                    inner,
                    name,
                    log: log.clone(),
                }) as Arc<dyn Tool>
            })
            .collect()
    }
}

#[async_trait]
impl Tool for RecordingTool {
    fn spec(&self) -> ToolSpec {
        self.inner.spec()
    }

    async fn call(&self, ctx: ToolContext, args: Value) -> anyhow::Result<ToolOutput> {
        // eval can mutate the page even when it returns an error, so the active record is incomplete as soon as the
        // call enters the wrapper; never pretend it is safe to replay or silently drop it.
        if SPIKE_NON_MAPPABLE.contains(&self.name.as_str()) {
            self.log.append(json!({ "tool": self.name, "incomplete": "eval may have side effects and cannot be represented by the macro step schema" }));
        }
        let result = self.inner.call(ctx, args).await;
        if SPIKE_CAPTURED.contains(&self.name.as_str())
            && matches!(&result, Ok(output) if !output.is_error)
        {
            self.log
                .append(json!({ "tool": self.name, "captured": true }));
        }
        result
    }
}
