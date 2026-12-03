---
artifact_type: "completed-spec"
spec_id: "SPEC-2026-12-02-browse-macro"
status: "archived"
title: "browse fork — Macro record & replay trong extension (v4.1)"
archived_at: "2026-12-03T18:58:43+07:00"
source_file: "SPEC-2026-12-02-browse-macro.md"
source_sha256: "25fccabce4be5d7224c5a5c6266fbd4181b1e070bcd71258436f1bbf40270c49"
implementation_ref: "fd59850070d34596938990d725f6bf4e6c03a9ac"
working_tree: "dirty"
related_paths: ["src/background/macro-replay.ts", "src/background/macro-store.ts", "src/content/macro-runner.ts", "src/status/macros.tsx", "rust/crates/browse-relay/src/tools.rs", "rust/crates/browse-relay/src/demonstrate.rs"]
---

# Spec: browse fork — Macro record & replay trong extension (v4.1)

## Context Snapshot

- Project / module: fork `nguyendinhquocx/browse` (upstream `anomalyco/browse`), repo `D:\pcloud\workspace\code\extension\browse`
- Supersedes: v3 — v4.1 là bản chốt sau review vòng 3 (3 lens Terra) và vòng UAT planning. Lịch sử: v1 sai runtime → v2 re-anchor Rust → v3 chốt hook design/API/security → v4/v4.1 thêm evidence workflow + Decision 9 (primary-Brave UAT exception). Nội dung dưới giữ nhánh v3; Decision 9 ở mục Decisions là phần v4.1.
- Baseline SHA (pin): fork `dev` = `2696eb2d2f3f01b5091aa03df10b064de436e777`; upstream `dev` = `9bc4befe640c5f9da0ae81b844e1151c16d5732e`
- Stack / runtime (đã kiểm chứng qua 2 vòng review):
  - **Runtime ship = Rust**: `rust/crates/` — `browse` (CLI+MCP proxy), `browse-relay` (serve, tools registry, dispatch `serve.rs`), `browse-page` (semantic actions), `browse-script` (QuickJS execute shim)
  - **Tool assembly**: page tools ghép tại `browse/src/relay.rs:373-378` thành tập `Arc<dyn Tool>`; relay HTTP dispatch tại `browse-relay/src/serve.rs` (~675-708); QuickJS gọi trực tiếp `tool.call` tại `browse-script/src/host.rs:285`. **Mọi đường action agent đều chạm tập Tool này** — kể cả `page.click`/locator/mouse trong execute script (`prelude.js:478-489, 630-638` đều gọi plain tool qua host)
  - **MCP surface filter**: `serve.rs:489` lọc tool list qua `surface.rs` — execute clients (Pi) mặc định chỉ thấy `execute/status/tabs` (`surface.rs:11-12, 38-43`, `EXECUTE_SURFACE`)
  - **QuickJS passthrough**: `prelude.js:94-109` tạo `browse[name] = async (args) => ...` — function, không namespace; `tabless` list (`prelude.js:93`) gồm `tabs/status/settings`, tool khác bị tự chèn `tab` khi default page tồn tại
  - **Recorder user-demo**: tool `demonstrate` (`browse-relay/src/demonstrate.rs`) — che `input[type=password]` (`:69-70`), ghi raw step từ nhiều frame **không gắn frame identity** (`:157-178`)
  - **Handshake capability**: extension gửi `capabilities` (`src/background/agent-relay/handshake.ts:267-276`), Rust đọc vào link (`browse-relay/src/handshake.rs:264-291`)
  - Extension MV3 (`src/`, SolidJS + Vite, unpacked `dist/`); manifest hiện **không khai content_scripts** (`public/manifest.json:39` là host_permissions); theme qua `applyColorScheme()` (`src/status/ui.tsx:14-20`); settings page English hard-coded, không i18n framework
- Desired behavior: record (agent qua record session HOẶC user demo qua `demonstrate`) → macro tên lưu extension → Side Panel Run → replay tự chạy, không relay/agent/AI
- Relevant files to read: như v2 + `rust/crates/browse-relay/src/surface.rs`, `rust/crates/browse/src/relay.rs`, `rust/crates/browse-script/src/host.rs`
- Existing constraints: như v2 (MV3 bundle-hết, Rust giữ protocol extension, lane phụ trước lane chính, sync upstream riêng) + mới. Owner Decision 9 là ngoại lệ chỉ cho T5/T6 UAT, không phải release/switch lane.
  - **English-only MVP** — không thêm i18n framework
  - **Replay main-frame only** — step iframe/cross-origin: fail với thông báo rõ (phase 2 mở rộng)
  - Side Panel mở phải trong user gesture (gọi trực tiếp trong handler, không await trước)

## Objective

- Record flow → macro tên trong extension → Side Panel Run chạy lại 0-AI offline
- Success: login flow thật (demonstrate + nhập tay ở bước password khi replay dừng) → chạy lại đến cuối; restart browser vẫn Run được

## Scope

- In:
  - Extension: macro store + RPC `macros.*` + Side Panel + trang quản lý + replay engine (main-frame)
  - Rust: **RecordingTool wrapper chung** bao tập `Arc<dyn Tool>` (đặt tại nơi ghép tool set — T-R1 chốt chính xác), record session state, tool `macros` + thêm vào `EXECUTE_SURFACE`, QuickJS `browse.macros({action})` + `tabless`
  - Record nguồn A: `demonstrate` result → `browse.macros({action:"save"})`
  - Record nguồn B: mọi semantic tool invocation thành công trong record session qua wrapper (gồm cả page.click/locator từ execute script — trừ non-mappable, xem Boundary)
  - E2E local fixture + Rust binary/extension unpacked; T5/T6 UAT dùng primary Brave theo Owner Decision 9, chỉ mở trang test local và dummy data
- Boundary capture — **phân loại 3 lớp mọi invocation khi record active** (anchor review v3):
  - **Captured**: navigate/click/fill/type/press/select thành công (kể cả qua execute script — locator click/fill/type/press/check/select đều đi plain tools `prelude.js:265-288`)
  - **Observational-safe** (pass-through, không ghi): snapshot, ariaSnapshot, screenshot, network start/stop, console, tabs, status, settings — không side effect trang
  - **Non-mappable-incomplete** (buffer ghi flag incomplete + lý do): `eval`/`page.evaluate` (có thể side effect thật — `prelude.js:295-298, 458-462`), upload, dialog, emulate, webmcp, coordinate-only click, `fill.fields` multi-field
  - Macro save có `incomplete {reasons[]}` + UI cảnh báo; **không âm thầm bỏ qua bước nào**; wrapper không đánh dấu incomplete hai lần cho child calls đã xử lý
- Out: human-like replay input; sync upstream; tham số hoá biến; CLI subcommand; i18n; iframe replay

## Thuật ngữ

- **macro** = `{ schemaVersion: 1, id, name, createdAt, startUrl, steps[], incomplete?: {reasons[]} }` — key `macroStore` chrome.storage.local, cap 100 macro/1MB
- **MacroStep** = versioned discriminated union, mỗi kind định nghĩa đầy đủ (bảng ở T-R1 output):
  - `click {selectorCandidates, frame: "main"}`; `fill {selectorCandidates, value, redacted?}`; `check`; `select`; `press {key}`; `wait {kind: url|selector, value, timeoutMs}`; `navigation {mode: "goto"|"assert", url}` — **goto** = chủ động (record từ tool navigate); **assert** = expected-redirect gắn sau step gây chuyển trang
  - `selectorCandidates: [{type: "css"|"text"|"role", value}]`; mọi step `frame: "main"` (MVP); snapshot ref (ngắn hạn) **không lưu làm selector** — record phase resolve ref thành CSS/role bền trước khi ghi
- **record session** = `{sessionId, relayInstanceId, browserId, buffer, cap 500 steps, state: active|lost}` ở Rust relay; **1 session tại 1 thời điểm**; record-off đợi in-flight tool call xong (linearize); overflow 500 → ngưng ghi + đánh dấu incomplete
- **demonstrate** = tool Rust có sẵn; output steps chỉ che password — **OTP không được hứa**: record flow OTP → password-equivalent handling chỉ khi field `type=password`; còn lại user tự chịu khi record trang nhạy cảm (docs cảnh báo)
- **replay** = extension chạy lại; state machine **atomic per step** (xem T4)
- **redacted step** = `fill` có `redacted: true` (nguồn A: từ demonstrate) — replay dừng → state `waiting-input` → **user nhập tay trên tab replay → bấm Continue trong panel → replay tiếp step kế** (Continue = user xác nhận đã nhập; extension không đọc/lưu value; validate origin tab trước khi tiếp, lệch origin → Interrupted)
- **interrupted** = dispatch uncertain (worker chết giữa dispatch, navigation ngoài dự kiến sau step non-navigation, tab đóng, origin lệch) → fail-safe, **không tự chạy lại step nào**; marker bền để thức dậy đánh dấu đúng
- **lane phụ** = profile Brave riêng + port khác

## Assumptions

- `EXECUTE_SURFACE` thêm `macros` → Pi thấy tool trực tiếp qua MCP; đồng thời sandbox `browse.macros({action})` hoạt động (cả hai đường test)
- `sidePanel.open()` từ context-menu handler + Options click giữ user gesture (test thật trên Brave lane phụ; fail thì fallback đường "mở từ Options page" ghi rõ)
- `demonstrate.rs` output đủ kind click/fill/check/select/navigation (T-R1 xác nhận + chốt mapping từng field)
- Bun 1.2.20 build được repo hiện tại (T6 verify; packageManager ghi 1.4.4 — ghi lệch vào receipt)

## Open Questions

- (reviewer góp ý) tool action naming; ordering macro list: chốt createdAt desc, tie-break id, list cuộn được, test 21 + 100 mục

## Decisions parent sau duyệt mapping T2 (2026-12-02 — chốt, T1b/T3 theo đây)

1. **`type` fail-closed**: wrapper gặp tool `type` → chỉ map thành fill-step khi có stable target + đọc được final value sau action + qua redaction policy; nếu không → **incomplete reason**. KHÔNG thêm MacroStep kind `type` trong MVP (semantics type-append ≠ fill-replace — mapping.md mục "type vs fill")
2. **`select` multi-value**: T3 sửa recorder — nếu `select.multiple` → incomplete reason `select multiple not replayable in MVP`; MacroStep giữ `value: string` đơn
3. **`hover`/`scroll`/`drag` → incomplete** (không observational-safe — chúng tạo state replay cần; demonstrate cũng không capture). T3 classification dùng đúng 3 lớp của Boundary
4. **Candidate order click**: role candidate TRƯỚC CSS (chịu DOM reorder), CSS là exact fallback; không suy `text` candidate từ `name` (aria-label ≠ text node)
5. **Case 9 (b) re-word khớp write-ahead invariant**: kill **sau side effect, trước completed marker, khi marker vẫn uncertain** → Interrupted. Trạng thái "sau dispatch trước uncertain" là bất khả thi theo invariant — không viết test kỳ vọng cho ordering bị cấm
6. **Rust toolchain**: build/test dùng `cargo +1.96.0` (rustc mặc định 1.89 fail let-chain guard ở `browse-cdp/src/lib.rs:1726`; CI pin 1.99.1) — mọi command Rust trong T3/T6 dùng `cargo +1.96.0`
7. **`startUrl` rỗng → từ chối save** (không âm thầm lưu macro không mở được)
8. **Base branch T3**: `recon/t2-mapping` (giữ spike commits, promote spike tests thành regression tests thật khi thay CaptureLog bằng record session)
9. **Owner decision — primary Brave chỉ cho T5/T6 UAT (2026-12-03)**: dùng profile Brave chính cho browser UAT thay lane tạm; đây không phải production release hay permanent switch. CWS extension phải **disable, không uninstall** (giữ token/settings để rollback); load unpacked fork `dist/` (ID `afeafocngkodbmaipcngoamamfmekgfo`, khác CWS ID `mfnicocicmmlkpjnaffgihfjhdgjkdjg`). Dùng Rust binary fork từ commit `98940aa` với `OPENCODE_BROWSER_HOME` riêng và port `19991`, không đụng Anomaly auto-updating `browse.exe`/relay trên `19988`. Chỉ thao tác local fixture và dummy values; không dùng site/account/password thật. Sau UAT: disable unpacked fork, re-enable CWS; permanent switch vẫn chờ mọi gate + quyết định owner.

## Approach

- **RecordingTool wrapper chung**: một `Arc<dyn Tool>` wrapper wrap từng tool trong tập (tại `browse/src/relay.rs:373-378` nơi ghép + bất kỳ nơi browse_script lấy tool set — T-R1 chốt cả hai điểm), logic: record session active + tool name ∈ captured set → check `Result` **và** `ToolOutput.is_error` → thành công mới map args+output thành MacroStep append buffer. Wrapper là điểm hook duy nhất — không hook serve.rs (bỏ sót execute) hay tools.rs (chỉ relay tools)
- **Provenance**: không cần phân biệt caller — mọi semantic invocation cùng map; boundary xử non-mappable
- Store + replay + UI ở extension như v2; Side Panel qua context menu + Options (user gesture trực tiếp)
- Lý do: đúng code thật (2 vòng review); capture coverage max; single hook point dễ test + ít conflict upstream

## Diagram

```mermaid
flowchart TD
    subgraph Rust["Rust relay"]
        W["RecordingTool wrapper\nbao tập Arc dyn Tool\n(tại nơi ghép tool set)"] -->|"navigate/click/fill/type/\npress/select thành công"| B["record session buffer\nsessionId + relayInstanceId"]
        D["demonstrate tool"] -->|"steps"| S1["agent gọi\nbrowse.macros action save"]
        B --> S1
    end
    S1 -->|"tool macros\n(đã thêm EXECUTE_SURFACE)"| RPC["RPC macros.save\nvalidate + capability theo link"]
    RPC --> E["extension macroStore\nchrome.storage.local"]
    E --> SP["Side Panel\nlist / run / progress / Continue"]
    SP --> P["Replay engine\natomic per step\nbefore-dispatch → uncertain? → completed"]
    P --> T["Tab mới — main frame\nsynthetic events, 0 AI"]
```

## Mapping findings review v1+v2 → v3 (tóm tắt xử lý)

- v1 (3 blocker/major): runtime Rust ✅; hook point → **wrapper chung** (không tools.rs/serve.rs); schema MacroStep versioned đủ kind ✅; security → policy 2 nguồn chốt rõ (A: password-redact từ demonstrate, dừng+Continue; B: giá trị nguyên văn + docs cảnh báo + incomplete flag); navigation 2 mode goto/assert ✅; compatibility matrix 4 ô chuẩn ✅; MV3 interrupted fail-safe + durable marker ✅; record session identity ✅
- v2 impl: hook discovery → T-R1 khảo sát registry + dispatch + QuickJS + chốt wrapper, kèm **spike test nhỏ chứng minh capture 1 action mỗi lane** trước T3 ✅; redaction continuation → waiting-input + Continue contract ✅; matrix case 10 sai chiều → 4 ô chuẩn ✅; MV3 test thật trên Brave (ép terminate service worker sau step side-effect) ✅; receipt structure (SHA, build identity, versions, profile/port, steps, artifacts redact) ✅; restricted pages + user gesture → test chrome:// + file upload + unsupported message rõ ✅; test hạ tầng → dùng helper relay tests có sẵn (`browse-relay/src/tests.rs`), fixture mocked browser ✅
- v2 arch: MCP surface filter → thêm `macros` vào `EXECUTE_SURFACE` + test 3 mode override ✅; QuickJS namespace/tabless ✅; boundary mâu thuẫn → capture mọi semantic invocation + non-mappable incomplete ✅; session identity/reconnect protocol (sessionId + relayInstanceId so khi reconnect; disconnect tạm ≠ lost; relay restart = lost) ✅; cross-frame → main-frame only MVP, iframe fail rõ ✅; replay atomic state machine + manual Continue + expected navigation ✅; sidePanel user gesture ✅; file scope mở đúng (relay.rs, prelude.js, surface.rs, handshake extension+Rust, tests) ✅
- v2 UI: empty state 2 nguồn có bước cụ thể ✅; waiting-input/Continue ✅; deep-link manager (macro id + step index qua URL hash, validate tồn tại, fallback list, Save/Cancel/save-fail giữ draft, stale target fallback) ✅; first-run discovery (1 dòng trong onboarding + README) ✅; responsive resize + light/dark (applyColorScheme, test đổi theme khi panel mở) ✅; list ordering ✅; English-only + sửa chữ lạ ✅; parallel states (relay-status tách replay-status, không che progress, Run không khoá khi relay offline) ✅; screenshot gate thêm recording + relay-disconnected + cả 2 theme ✅

## Bỏ qua

- Human-like replay; sync upstream; biến tham số hoá; CLI subcommand; i18n; iframe replay; vision fallback

## Risks

- Selector fragile → candidates + sửa tay + fail rõ
- Secret: nguồn B lưu value nguyên văn — docs cảnh báo record trên trang nhạy cảm; export warning; không log value/URL vào relay log
- MV3 suspend → durable marker + Interrupted, không auto-resume
- Rust wrapper đụng nơi ghép tool — conflict upstream khi sync sau này → giữ diff nhỏ, comment đánh dấu `[browse-macro]`
- Extension handshake capability: `src/background/agent-relay/handshake.ts` cần thêm capability `macros` — file này trước giờ "read-only" trong hệ nhưng là fork code, đụng được

## Task List

### Task 1: Extension — macro store + protocol (chia 2 giai đoạn)

**T1a (chạy song song T2 — không phụ thuộc mapping):**
- Acceptance:
  - `src/agent-relay/protocol.ts` parse skeleton `macros.save/list/get/delete/status` + `macros.run` (nội bộ extension); `macro-store.ts` CRUD schema placeholder types (chưa validate per-kind), serialize mutation queue + quota error rõ, cap 100/1MB
  - `handshake.ts` thêm capability `macros` vào capabilities gửi đi
  - `macros.status` RPC path: extension hỏi relay qua WebSocket link hiện có; relay trả `{relayInstanceId, sessionId, state: active|lost, stepCount}`; extension lưu identity kỳ vọng vào chrome.storage để so sau reconnect
- Verify: `bun run typecheck` + test CRUD/concurrency (bun:test + storage stub riêng — không jsdom)

**T1b (gated: sau parent duyệt mapping T2):**
- Acceptance: validate per-kind MacroStep theo mapping đã duyệt (đủ field: checked, key, selectorCandidates type, redacted, frame provenance); per-kind unit test; method cũ không đổi
- Files: `src/agent-relay/protocol.ts`, `src/background/agent-relay/commands.ts` (pattern case settings.set), `src/background/macro-store.ts` (mới, pattern user-settings.ts), `src/background/agent-relay/handshake.ts`, `test/`

### Task 2 (Rust, recon + spike): mapping + hook design chứng minh
- Acceptance:
  - Chạy `demonstrate` thật trên lane phụ (flow 3 bước) → chốt JSON output thật → bảng mapping từng kind + field sang MacroStep (kể cả `checked`, `key`, role/name, type-vs-fill); `startedUrl` → `startUrl`
  - **iframe provenance**: xác nhận `demonstrate.rs` recorder chạy per-frame nhưng không gắn identity (`:157-178`) → chốt design sửa recorder gắn `frame: "main"|"iframe"` lúc capture; iframe → step `unsupported` → macro incomplete (fail-closed: selector trùng main-frame không nhầm vì step đã excluded); mở scope sửa `demonstrate.rs` trong T3
  - Bản đồ hook + spike: wrapper đặt **một lần** tại `relay.rs:373-378` **trước** `browse_script::tools(&tools)` (KHÔNG wrap host lần hai — tránh double-log) — spike chứng minh: 1 action qua MCP plain + 1 `page.click` qua execute đều thấy đúng 1 lần; action lỗi không append; `eval`/`page.evaluate` → incomplete (side effect thật)
  - Xác nhận `EXECUTE_SURFACE` (`surface.rs`) + `tabless` (`prelude.js:93`) + đăng ký tool trong `tools.rs:431-439` (điều kiện có mặt registry); điều tra `browse.macros({action})` passthrough khi default page có/không tab (host có thể loại null top-level / đổi non-object thành `{}` — schema chấp nhận)
  - Procedure crash-test cho T6 case 9: side-effect counter bền + test hook tại từng pha + cách terminate service worker trên Brave thực tế
  - Output: `docs/specs/SPEC-2026-12-02-browse-macro/evidence/mapping.md` + spike diff — **parent duyệt trước khi T3**
- Files: chỉ đọc + mapping.md + spike branch (không merge)

### Task 3 (Rust): RecordingTool wrapper + record session + tool macros
- Acceptance:
  - Wrapper **một lần** tại `relay.rs:373-378` trước `browse_script::tools(&tools)` — cả relay HTTP lẫn QuickJS dùng cùng tập Arc đã wrap (KHÔNG wrap thứ hai ở host — tránh double-log); classification 3 lớp theo Boundary; check `Result` + `ToolOutput.is_error`; buffer cap 500 + incomplete khi overflow; record session `{sessionId, relayInstanceId (từ relay state sẵn có — relay.rs:649), browserId}`, record-off linearize in-flight
  - Tool `macros` (save/list/get/delete/record-on/record-off/status) trong relay tools; **thêm `macros` vào `EXECUTE_SURFACE`**; `tabless` thêm `macros`; validate schema; capability check theo **link/browser đích** (extension cũ không capability → error rõ "extension does not support macros")
  - Security: nguồn A redacted giữ nguyên flag demonstrate; value/URL không vào relay log; save từ nguồn B cảnh báo qua tool result khi buffer có step fill non-redacted (user review trách nhiệm)
  - Reconnect protocol: extension reconnect → query `macros.status` trên WS link → so `relayInstanceId` + `sessionId` lưu trong chrome.storage → phân biệt **active** (cùng instance) / **disconnected-tạm** (cùng instance) / **lost** (instance khác — relay restart); status trả state + stepCount
  - `cargo build -p browse` + `cargo test --workspace` pass + test mới (dùng helper `browse-relay/src/tests.rs`): record-on/off, in-flight ordering, cap/overflow, capability matrix 2 chiều, wrapper capture (spike từ T2 thành test chính thức)
- Checkpoint nội bộ: (a) wrapper + session → (b) tool + surface + compat — parent review từng checkpoint
- Files: `rust/crates/browse/src/relay.rs` (nơi ghép), `rust/crates/browse-relay/src/{tools.rs (đăng ký tool), surface.rs, macros.rs (mới), demonstrate.rs (frame provenance), lib.rs}`, `rust/crates/browse-script/src/prelude.js (tabless)`, tests — comment `[browse-macro]` mọi điểm đụng

### Task 4: Extension — replay engine
- Acceptance:
  - **Write-ahead invariant (chốt review vòng 3)**: persist marker `dispatch-uncertain` THÀNH CÔNG (await storage write) **trước mọi dispatch có side effect**; write fail → KHÔNG dispatch, dừng run; sau dispatch, persist `completed` fail → giữ uncertain → Interrupted. Cam kết: **không tự replay khi kết quả chưa chắc** — không hứa exactly-once
  - Atomic per-step state machine, marker bền `chrome.storage` (`{runId, macroId, stepIndex, phase: before-dispatch|dispatch-uncertain|completed}`); recovery theo phase: before-dispatch → chạy lại step an toàn, dispatch-uncertain → Interrupted bắt user xác nhận, completed → tiếp step kế; worker chết → thức dậy đọc marker xử đúng
  - Thứ tự step: click/fill/check/select qua synthetic events (chờ actionable deadline 10s, thử selectorCandidates tuần tự); press gửi key; wait chờ url/selector; `navigation {mode:"goto"}` → location.href; sau step non-navigation, nếu URL đổi → so expected-assert: khớp → completed tiếp; lệch → dispatch-uncertain → Interrupted
  - Step iframe/cross-origin target → fail rõ "iframe not supported in MVP"; trang `chrome://`/restricted → fail rõ trước dispatch; `redacted` → waiting-input (state + Continue/Stop trong panel; Continue validate origin tab replay rồi chạy step kế; Stop → kết thúc run; tab đóng/origin lệch → Interrupted)
  - Progress qua `macros.run` nội bộ; `vite.content.config.ts` entry `macro-runner` + manifest content_scripts (main-frame only) — artifact build ra thật
  - Double-run: Run khi đang chạy → từ chối rõ; 2 macro 2 tab không hỗ trợ MVP (1 run tại 1 thời điểm, message rõ)
  - Unit test state machine (stub storage, fixture HTML string — không jsdom; browser-level behavior để T6) + matrix kill tại từng mốc: trước dispatch / giữa uncertain / sau completed / storage write rejection — expected riêng từng mốc
- Checkpoint nội bộ: (a) state machine + marker → (b) browser execution wiring
- Files: `src/background/macro-replay.ts` (mới, pattern tab-cleanup.ts), `src/content/macro-runner.ts` (mới, pattern page-status.ts), `vite.content.config.ts`, `public/manifest.json`, `src/background/agent-relay/commands.ts` (case macros.run/status)

### Task 5: UI — Side Panel + trang quản lý
- Acceptance:
  - Side Panel (sidepanel.html + src/status/sidepanel.tsx, SolidJS): list macro (createdAt desc, tie-break id, cuộn được) + Run + progress realtime + **3 lớp status tách biệt**: relay status (connected/disconnected/lost-recording) · recording status (idle/recording n steps) · replay status (idle/running/error/interrupted/waiting-input/complete) — không che lẫn nhau, Run không khoá khi relay offline
  - `waiting-input`: hiện macro + step n/N + nút **Continue**/**Stop**; Continue validate origin tab replay; hướng dẫn "nhập trực tiếp trên trang rồi bấm Continue"
  - Error: macro name + step n/N + action + lý do + candidates + "Open in manager" (deep-link `macros.html#macro=<id>&step=<n>`; validate tồn tại, stale → fallback list; focus + scroll tới step)
  - Manager: list, Run, Delete (confirm, focus về list), Export (warning sensitive), Import (sai schema/oversize/trùng id message riêng, thành công hiện confirm), xem steps bảng, sửa value/selector inline (Save cập nhật mới hiện, Cancel bỏ draft, save-fail giữ draft; sau save Run luôn từ đầu + cảnh báo side-effect lặp)
  - Panel mở: context menu chuột phải icon ("Macro Panel") + nút trong Options — **gọi `sidePanel.open()` trực tiếp trong handler, không await trước** (user gesture); test thật; fail → message + đường thay thế. Click icon giữ lend tab tuyệt đối
  - First-run discovery: 1 dòng giới thiệu panel trong onboarding/welcome hiện hữu + README
  - Empty state: 2 cách record (1-2 câu mỗi cách + ai save) + link docs; recording badge hiện khi record session active (từ macros.status)
  - Theme: dùng `applyColorScheme()` hiện có — light/dark + đổi system theme khi panel mở; responsive reflow khi resize panel trong khoảng browser cho phép, không overflow ngang, selector dài wrap an toàn
  - Copy English-only: Run/Delete/Export/Import/Save/Cancel/Continue/Stop; "Replay complete"; note "Replay uses synthetic input — some sites may reject it"; sửa mọi copy không nhất quán
  - Keyboard: Enter/Space kích hoạt button focus; Tab thứ tự tự nhiên; progress `role=status` (không spam từng step — throttle), lỗi `role=alert`; accessible names đủ; focus về list sau delete/confirm; keyboard cho Continue/Stop/confirm/import-export
- UX Contract: bám settings pattern (Pre-lock rút gọn — surface nội bộ có pattern); Visual Ref = settings.html hiện hữu
- Skills: không thêm (Quick lane)
- Reproduce: `bun run build` → load unpacked → chuột phải icon → Macro Panel
- Verify (Gate UI): screenshot panel đủ states (empty/list/recording/running/error/interrupted/waiting-input/relay-disconnected) **cả light + dark**, ở width hẹp + rộng hơn; keyboard walk toàn bộ đường (list/run/error/continue/delete/import/export/confirm); resize + overflow check thủ công
- Files: `sidepanel.html`, `src/status/sidepanel.tsx`, `macros.html`, `src/status/macros.tsx`, `src/status/macros.css` (mới — pattern settings.*), `public/manifest.json`, `vite.config.ts`, `src/background/index.ts` (context menu, KHÔNG đổi onClicked), onboarding/welcome (1 dòng)

### Task 6: E2E lane phụ
- Acceptance — commands cwd tường minh, mỗi lệnh chạy độc lập:
  - Mỗi lệnh absolute path + pin toolchain: `cargo +1.96.0 build -p browse --manifest-path D:\pcloud\workspace\code\extension\browse\rust\Cargo.toml` (rustc mặc định 1.89 FAIL let-chain guard — Decision 6) · `bun run typecheck` + `bun run build` + `bun test` với cwd `D:\pcloud\workspace\code\extension\browse` (cmd: `cd /d <path> && ...`) · `cargo +1.96.0 test --workspace --manifest-path ...\rust\Cargo.toml` — Bun 1.2.20 (packageManager 1.4.4), fail vì version → raise, không tự nâng Bun
  - Theo Owner Decision 9: primary Brave profile; disable CWS (không uninstall), load unpacked `dist/`, pair với fork relay build trên home riêng + port `19991`; tuyệt đối không dùng credentials/real websites. Receipt vẫn pin SHA fork/binary, build stamp, versions (bun/cargo/brave), profile/port, từng bước + expected/actual + artifacts (screenshot/log đã redact). Lane tạm chỉ là fallback nếu primary profile không khả dụng.
  - Matrix (mỗi case PASS mới kết thúc):
    1. demonstrate 3 bước → `browse.macros({action:"save"})` qua MCP → panel thấy
    2. record session: agent execute dùng `browse.click`/`browse.fill` 3-4 bước → save đủ steps đúng thứ tự; thử cả `page.click` trong script → vẫn capture (wrapper)
    3. Run + progress realtime khi chuyển tab; 2 lần Run liên tiếp → lần 2 từ chối rõ
    4. Selector vỡ → error chi tiết → deep-link mở đúng step → sửa → Run lại từ đầu OK
    5. Password flow (demonstrate redacted) → waiting-input → nhập tay trên tab → Continue → complete; Stop giữa chừng → kết thúc sạch
    6. Import sai schema / trùng id / oversize → message đúng; Export warning hiện
    7. Concurrent: save macro A + delete macro B (2 ID khác nhau) gần đồng thời qua panel + RPC → cả hai đúng, ghi thứ tự mutation queue kết quả
    8. Tắt relay process giữa replay → replay tiếp tục OK + panel relay-disconnected; **disconnect ngắn** (ngắt ws) → reconnect cùng instance → recording vẫn active; **restart relay** → instance mới → panel báo recording lost — phân biệt rõ 3 trạng thái
    9. Crash safety (procedure T2 — mapping.md mục crash-test): fixture counter bền (`#increment` POST + counter.json atomic rename) + test hook 4 mốc; (a) kill tại `before-dispatch-persisted` → recovery chạy lại step an toàn, `/count == 1`; (b) kill tại `side-effect-returned` (marker uncertain đã bền) → Interrupted, `/count == 1`, không replay; (c) storage write rejection tại `dispatch-uncertain` → không dispatch, `/count == 0`. (Restart browser vẫn test riêng: macro còn, Run OK)
    10. Compatibility 4 ô: (mới+mới) full; (mới relay + ext cũ) tool `macros` error unsupported; (relay cũ + ext mới) tool không discover, chức năng cũ OK; (cũ+cũ) baseline — pin binary + extension cũ cụ thể (version + checksum ghi receipt), profile riêng
    11. Restricted: macro trỏ `chrome://` → fail rõ trước dispatch; context menu trên trang thường OK, trên chrome:// dùng Options; iframe selector trùng main-frame → step unsupported từ recorder, không thao tác nhầm
    12. Click icon giữ lend tab; chuột phải → panel; screenshot cả light/dark
- Files: chỉ evidence `docs/specs/SPEC-2026-12-02-browse-macro/evidence/` (E2E receipt notes archived with the spec)

### Task 7: Docs + changelog
- Acceptance: README fork section "Macro record & replay": 2 nguồn record (bước cụ thể, ai save, qua MCP hay panel), replay + hạn chế (synthetic, redacted password-only, main-frame only, execute boundary), English-only note; changelog theo format `changelog/`; 1 dòng panel trong onboarding đã có ở T5 — docs nhắc lại
- Files: `README.md`, `changelog/`

## Checkpoints

- T1a ‖ T2 song song (không phụ thuộc mapping); **T1b gated sau parent duyệt T2**
- T3 checkpoint nội bộ: (a) wrapper + session → (b) tool + surface + compat
- T3 xong: E2E record tay thật trước T4
- T4 checkpoint: (a) state machine + marker → (b) browser execution wiring
- T5 checkpoint: (a) panel + run → (b) manager + import/export
- T6 xong + mọi gate: mới bàn permanent switch/release lane chính (Owner Decision 9 chỉ duyệt UAT tạm)

## External Review Brief

### Reviewer cần phán
- Wrapper design + capture boundary có trọn so với code thật không (đối chiếu relay.rs:373-378, host.rs, surface.rs)?
- Policy redacted/Continue/interrupted có đủ an toàn (không lưu secret, không lặp side effect)?
- MacroStep đủ kind/field chưa (đối chiếu mapping.md)?
- E2E 12-case + matrix 4 ô có chứng minh được các promise chính?
- Còn gap nào chưa thấy qua 2 vòng?

### Reviewer nên đọc trước
- `rust/crates/browse/src/relay.rs` (ghép tool), `rust/crates/browse-relay/src/{serve.rs, surface.rs, demonstrate.rs, handshake.rs}`, `rust/crates/browse-script/src/{prelude.js, host.rs}`
- `src/background/agent-relay/{commands.ts, handshake.ts}`, `src/status/settings.tsx`
- spec + mapping.md

### Reviewer không cần phán
- Sync upstream, release policy, i18n, iframe replay (phase 2)

## User Test

| Hành động | Kết quả kỳ vọng | Chuẩn nhìn |
|---|---|---|
| Cài mới, mở panel lần đầu (qua hướng dẫn onboarding) | Tìm được panel mà không biết trước chuột phải | Empty state chỉ rõ 2 cách record |
| Yêu cầu agent record + save | Macro hiện đúng tên + steps | List gọn, không trạng thái残留 |
| Run macro, chuyển tab khác | Tab mới tự chạy; panel progress cập nhật | Progress n/N realtime, panel persist |
| Macro chạy trên trang đổi UI | Dừng step lỗi, báo step + candidates | Error chi tiết, có "Open in manager" |
| Làm theo error → sửa → Run lại | Chạy lại từ đầu thành công | "Replay complete" |
| Password flow → replay dừng → nhập tay → Continue | Tiếp tục đến cuối | waiting-input rõ ràng, Continue chỉ bật sau xác nhận |
| Tắt relay giữa replay | Replay vẫn chạy xong | Panel hiện relay-disconnected, không khoá |
| Click icon thường | Lend tab như cũ | Không popup lạ; chuột phải có "Macro Panel" |
| Đổi system dark/light khi panel mở | Panel theo theme | Không vỡ layout |

5 câu Y/N:
1. Panel vừa viewport hẹp, không cắt nội dung?
2. Toàn bộ hành động (Run/Continue/Stop/Delete/Export) dùng được bằng Tab + Enter/Space?
3. Focus rõ ràng khi di chuyển list, sau delete, sau confirm?
4. Mọi state (empty/recording/running/error/interrupted/waiting-input/disconnected) nói rõ chuyện gì + cách xử?
5. Nhất quán theme với Settings, cả light và dark?

## Completion Gates

- [ ] Gate kỹ thuật: typecheck + bun test + cargo test --workspace + build sạch + `/verify` tổng
- [ ] Gate UI: screenshot panel đủ states cả light/dark + keyboard walk evidence
- [ ] Gate E2E: 12-case receipt PASS
- [ ] UAT: User Test + 5 Y/N
- [ ] Sau mọi gate: bàn permanent switch/release lane chính (decision owner); UAT tạm ở primary Brave theo Owner Decision 9 không đồng nghĩa approve release

## Maintenance Context

- Read first: `rust/crates/browse-relay/src/tools.rs` (macros tool + save/list/get/delete), `rust/crates/browse-relay/src/demonstrate.rs` (recorder + frame provenance), `src/background/macro-store.ts` + `src/background/macro-replay.ts` (extension storage + replay engine), `src/content/macro-runner.ts` (per-step runner), `src/status/macros.tsx` (Macro Panel) and the manager page.
- Invariants: password fills are stored redacted with an empty value; iframe steps never replay (saved as `incomplete.reasons`); demo navigation steps replay as `assert`, never `goto`; replay runs fully in the extension (no relay/agent/AI) and survives relay loss via the durable marker; only a real user click completes a handoff Continue.
- Tests: `bun test --timeout=20000 ./test` (253 tests); gates: `bun run typecheck`, `bun run build`, `git diff --check`, `bun run release:check -- --versions-only --require-changelog --tag v<version>`.
- Known limitations (live-proven during UAT): Brave/Chrome drops the CDP debugger when a protected surface (password-manager popup or extension UI) gains focus during a `demonstrate` handoff, so the recorder dies silently and later steps are missing — `demonstrate` currently returns `steps=[]` without warning (follow-up: surface a recorder-interrupted signal); keyboard focus on a password box triggers the same detach; human-typed password steps could not be captured in the same recording as the human Continue on Brave for this reason.
- Evidence: `evidence/t6-evidence.md` (T6 matrix, pairing, autodemo probes, protected-ui diagnosis, panel replay UAT), `evidence/mapping.md` (T2 recon).
