# T2 Rust mapping + RecordingTool spike

> Branch: `recon/t2-mapping` @ `2696eb2d2f3f01b5091aa03df10b064de436e777`
> Scope: evidence for T2 only. No production behavior is approved by this spike; do not merge it.

## Verdict / độ xác minh

- Rust assembly xác nhận chỉ cần wrap bộ `Arc<dyn Tool>` một lần tại `browse/src/relay.rs:373-383`, trước khi `browse_script::tools(&tools)` clone các Arc vào map execute.
- Harness test gọi tool `demonstrate` thật với fake extension, cho JSON navigation bên dưới. Nó kiểm tra đường Rust → recorder orchestration → output JSON cho **main-frame navigation**, không chạy JavaScript `INSTALL` trong browser.
- `click`, `fill`, `check`, `select` được suy ra từ recorder code; chưa có raw output runtime của các event này. Không được ghi chúng là runtime-verified.
- RecordingTool harness: 6/6 test pass. HTTP/MCP plain và execute-like lane mỗi capture đúng một lần; `Err` và `ToolOutput.is_error` không capture; `eval` đánh dấu incomplete.
- Gap cần parent chốt trước T3: recorder hiện không gắn frame provenance; macro union thiếu `type`; `select` multi-value và vài tool side-effect chưa được phân loại đủ.

### Labels dùng trong bảng

- **Harness-verified**: test chạy `demonstrate`/RecordingTool qua `browse-relay` fake-extension harness; không phải browser thật.
- **Code-derived**: field có nguồn trực tiếp trong source, chưa chạy browser thật.
- **Proposed transform**: quy tắc chuyển sang schema MacroStep; T1b/T3 cần implement + unit test.
- **Pending**: chưa có output/evidence đủ để chốt runtime.

## JSON thật từ harness

Test `tests::spike::demonstrate_tool_returns_code_derived_main_frame_navigation_json` gọi `demonstrate` qua `call_tool` trên harness, seed một `Page.frameNavigated` main-frame event, rồi complete handoff. Output thực tế:

```
{"endedUrl":"https://books.toscrape.com/catalogue/category/books/travel_2/index.html","outcome":"continued","startedUrl":"https://books.toscrape.com/","steps":[{"kind":"navigation","url":"https://books.toscrape.com/catalogue/category/books/travel_2/index.html"}],"summary":["navigated to https://books.toscrape.com/catalogue/category/books/travel_2/index.html"]}
```

**Harness-verified:** `outcome`, `startedUrl`, `endedUrl`, `steps[0].kind/url`, `summary[0]` được assert trong test. `fake_extension` trả số `42` cho `Runtime.evaluate`, nên trang không thực thi listener; đây không chứng minh click/fill/check/select hay Brave behavior.

## Field-by-field: demonstrate output → MacroStep

| Raw output / kind | Mapping sang MacroStep | Field mapping + evidence | Verification / caveat |
|---|---|---|---|
| `click {selector, role?, name?}` | `click {selectorCandidates, frame:"main"}` | `selector` → `{type:"css", value: selector}`. Nếu có cả `role` và `name`, thêm candidate role theo Browse selector grammar, ví dụ `{type:"role", value:"role=link[name=\"Travel\"]"}`. Role candidate trước, CSS sau để chịu được DOM reorder; CSS vẫn là exact fallback. | **Code-derived.** Recorder `onClick` chỉ bắt `button`, `a[href]`, `summary`, và role button/link/tab/menuitem; không phải mọi click. **Frame chưa xác minh:** current raw step không có `frame`, chưa được phép mặc định `main`. |
| `fill {selector, value, redacted?}` | `fill {selectorCandidates, value, redacted?, frame:"main"}` | `selector` → CSS candidate; `value` giữ nguyên; chỉ copy `redacted:true` khi có. `redacted:true` phải giữ `value:""`, không phục hồi từ tool args. | **Code-derived.** Text input/textarea/contenteditable ghi giá trị cuối; password input chỉ ghi rỗng + redacted. Password-only: OTP không được tự nhận diện. `frame` cần provenance fix trước khi set `main`. |
| `check {selector, checked}` | `check {selectorCandidates, checked, frame:"main"}` | `selector` → CSS candidate; `checked` copy boolean trực tiếp (true = checked, false = unchecked). | **Code-derived.** Recorder phát từ `change` của checkbox/radio. Tool lane `fill` có `checked` cũng phải map thành `check`, không thành `fill`. Frame provenance còn thiếu. |
| `select {selector, value}` | `select {selectorCandidates, value, frame:"main"}` | `selector` → CSS candidate; `value` copy string. | **Code-derived; multi-select gap.** Recorder chỉ đọc `HTMLSelectElement.value`, không `selectedOptions`; với `<select multiple>` có thể mất phần chọn hoặc phát nhiều step rời. T3 nên capture danh sách selected values hoặc mark incomplete; MacroStep hiện chỉ có `value`. |
| `navigation {url}` | `navigation {mode:"goto"|"assert", url}` | `url` copy trực tiếp. Tool `navigate(action="goto")` → `mode:"goto"`. Navigation event theo sau một click gây chuyển trang → `mode:"assert"` sau step click (đúng contract “expected redirect”), không chạy lại goto độc lập. Click output có `navigated/urlChanged/url` để hỗ trợ assert ở wrapper lane. | Main-frame `PageEvent::Committed` là **Harness-verified** ở test trên; recorder chỉ append main-frame navigation. Gán `assert` cho quan hệ click→navigation là **Proposed transform**, raw JSON chưa mang causal id. |
| `press` | `press {key}` | Wrapper lấy `args.key`/output `pressed`; nếu là key list thì phải expand theo thứ tự thành nhiều step hoặc chốt schema. | **Không có raw kind từ demonstrate**: listener không đăng ký `keydown`. Tool wrapper có thể thấy `press`, nhưng `count > 1` và key list không vừa schema `key` đơn nếu không expand. |
| `wait` | `wait {kind:"url"|"selector", value, timeoutMs}` | Không có field tương ứng trong demonstrate output. Chỉ sinh khi một API wait được capture/biến đổi có rule rõ. | **Pending.** Không tự suy từ thời gian giữa hai event. |

### `startedUrl` / `endedUrl`

- `startedUrl` đọc từ relay tab state trước khi lắp recorder (`demonstrate.rs:203`); **Proposed transform:** `macro.startUrl = startedUrl`.
- `endedUrl` đọc từ relay tab state sau handoff (`demonstrate.rs:237`); dùng làm evidence/summary, không thay `startUrl`.
- Nếu tab không có URL trong relay state, `startedUrl` hiện rơi về chuỗi rỗng; T3/extension cần validate startUrl, không âm thầm lưu macro không thể mở.
- Harness test xác minh `startedUrl` và `endedUrl` đúng với seeded page URL; chỉ là fake relay state, không browser thật.

## `selectorCandidates`: nguồn nào có thật, nguồn nào không

`cssPath()` (`demonstrate.rs:21-34`) tạo **một CSS selector** theo thứ tự: element id → unique `data-testid`/`data-test`/`name`/`aria-label` → path cha + `nth-of-type`. Candidate CSS là code-derived, chưa runtime-tested trong Brave.

- `roleFor()` + `nameFor()` (`:36-55`) chỉ gắn vào click output. Role lấy từ explicit `role` hoặc native tag; name ưu tiên `aria-label`, rồi `aria-labelledby`, rồi text content (cắt 120 ký tự).
- Role candidate có source cho click nếu có đủ role+name; serializer nên dùng selector grammar đã có `role=button[name="Save"]` (`browse-page/src/target.rs:416`). Escape `name` bằng JSON string escaping, tránh ghép chuỗi thô.
- Fill/check/select output hiện không có role/name, nên mapping chỉ tạo CSS candidate.
- **Không tự đổi `name` thành `text` candidate.** `name` có thể đến từ aria-label/labelledby chứ không phải text node. `text` candidate hiện không có nguồn raw riêng; cần recorder bổ sung field nếu muốn dùng.
- Ref snapshot ngắn hạn không có trong demonstrate output; không lưu `ref` làm selector candidate.

## Frame provenance / iframe fail-closed design

**Finding:** `Recorder::install(frame)` chạy trong từng frame (`demonstrate.rs:157-177`), `frames` chỉ được giữ để cleanup (`:153-155, 184-190`), còn listener gửi `{kind, selector, ...}` không kèm frame (`:57-87`). Vì vậy click/fill/check/select hiện tại không thể phân biệt main frame với iframe. `main_frame` chỉ dùng để lọc navigation event (`:213-230`), không áp vào input events. Không được dùng CSS uniqueness trong main frame để suy ra iframe action là main.

**Thiết kế T3 đề xuất:**

1. Rust xác định `frameKind = "main"` nếu `frame == main_frame`, ngược lại `"iframe"`; truyền giá trị vào `INSTALL(recorderId, frameKind)` tại lúc install.
2. Mọi event capture thêm `frame: frameKind` ngay tại nguồn; test riêng main + child frame.
3. Macro mapper chỉ tạo MacroStep khi `frame === "main"`.
4. `frame === "iframe"` tạo unsupported/incomplete reason rõ, ví dụ `iframe action is not replayable in MVP`; không cố replay CSS selector đó trong main frame. Output step unsupported là record diagnostic, **không phải** MacroStep union được lưu để replay.
5. Harness cần test selector giống nhau ở main và iframe; iframe phải làm macro incomplete chứ không được map sang main.

Hiện tại: **Pending implementation + runtime verification**. `frame:"main"` trong bảng là điều kiện sau provenance fix, không phải thuộc tính có sẵn của JSON hiện tại.

## `type` vs `fill`: spec gap cần xử trước T3

- User demo không phân biệt `type` với `fill`: mọi `input` event của text input/textarea/contenteditable ghi `kind:"fill"` với **giá trị hiện tại**, rồi `append_step` gộp các fill liên tiếp cùng selector thành giá trị cuối (`demonstrate.rs:65-75, 110-120`). Đây là **state-based** và code-derived.
- `browse-page` phân biệt rõ semantics: `fill` thay toàn bộ value, `type` gõ từng key và không clear field (`browse-page/src/tools.rs:453-490, 599-618`; descriptions/schema `:1840-1880`). `type` output chỉ có `target` + số ký tự, không trả text/value (`:1954-1980`).
- MacroStep union trong spec có `fill` nhưng không có `type`, trong khi Boundary yêu cầu capture cả `type`. Wrapper không thể map `type` thành `fill` bằng `ToolOutput` hiện tại; args `type.text` chỉ là đoạn text được append, không phải final field value và có thể không có target.
- **Khuyến nghị fail-closed cho T3:** tool `type` chỉ thành fill-step nếu wrapper có stable target + đọc được final value sau action (và redaction policy), nếu không đánh incomplete; không giả vờ `type` == `fill`. Nếu muốn giữ mọi type action thì parent cần chốt thêm MacroStep `type {selectorCandidates,text}`. T1b không nên finalize validation cho `type` trước quyết định này.

## Wrapper spike / capture boundary

### Vị trí wrapper

- `browse/src/relay.rs:373-383`: page tools ghép thành `Vec<Arc<dyn Tool>>`; wrapper đặt một lần sau khi ghép và trước `browse_script::tools(&tools)`.
- `browse-script/src/lib.rs:23-25`: execute clone cùng các Arc vào `HashMap`; `browse-script/src/host.rs:285` gọi `tool.call` trực tiếp. Vì vậy không wrap host lần hai.
- HTTP/MCP dispatch tìm tool trong cùng `relay.tools` (`browse-relay/src/serve.rs:675-695`). Plain MCP và `browse.<tool>()` từ execute cùng chạm wrapper.
- Spike `recording_spike.rs` hiện chỉ ghi tool name để chứng minh seam, chưa map args/output thành MacroStep; CaptureLog là stand-in test, không phải T3 session state.

### Test evidence

`cargo +1.96.0 test -p browse-relay spike -- --nocapture` → **6 passed, 0 failed**.

| Lane / behavior | Test evidence | Kết quả |
|---|---|---|
| Plain in-process MCP dispatch | `spike_a_plain_action_is_captured_exactly_once` | `navigate`: 1 call → 1 captured entry. |
| HTTP `/tools/call` | `spike_an_http_action_is_captured_exactly_once` | `navigate`: 1 request → 1 captured entry. |
| QuickJS execute lane | `spike_an_action_inside_execute_is_captured_exactly_once` | Test dùng `browse_script::tools(&wrapped)` thật + code `await page.click('button')`; fake inner `click` nhận đúng 1 call, wrapper ghi đúng 1 capture, outer `execute` → 0. |
| Rust error | `spike_a_failing_action_is_never_captured` | `Err` → 0 capture. |
| Tool error flag | `spike_tool_output_error_is_not_captured_and_eval_marks_incomplete` | `Ok(ToolOutput.is_error=true)` → 0 capture. |
| `eval` | cùng test trên | `eval` không tạo replay step; tạo incomplete reason trước khi gọi inner tool. |
| Demonstrate JSON | `demonstrate_tool_returns_code_derived_main_frame_navigation_json` | Test output thật ở mục JSON phía trên. |

**Giới hạn test:** QuickJS `execute`/`page.click()` thật đã chạy; inner page action là `FakeAction` trong relay harness, không thao tác DOM/browser thật. Fake extension chỉ dùng để có tab/session và gọi tool dispatch. T3 vẫn phải giữ capture test này thành regression test khi thay CaptureLog bằng record session thật.

### T3 classification khuyến nghị

- Captured: `navigate`, `click`, `fill`, `type`, `press`, `select` theo spec; chỉ append sau `Result::Ok` **và** `is_error == false`.
- Observational-safe: pass-through, không ghi: snapshot/ariaSnapshot/screenshot, network start/stop, console, tabs/status/settings.
- Incomplete: `eval`/page.evaluate, upload, dialog, emulate, webmcp, coordinate-only click, `fill.fields` multi-field; không bỏ qua im lặng.
- **Unclassified side effects:** `hover`, `scroll`, `drag` không nằm trong ba nhóm rõ của Boundary nhưng có thể tạo state mà replay cần. `demonstrate` cũng không capture hover/scroll. Đề nghị parent thêm chúng vào incomplete (hoặc explicitly prove observational-safe) trước T3.

## T3 integration points / phụ lục chính xác

| Việc T3 | Anchor hiện tại | Thay đổi cần có |
|---|---|---|
| RecordingTool seam (một lần) | `browse/src/relay.rs:373-383` | Giữ wrapping ở đây trước execute tool; thay CaptureLog spike bằng record-session-aware wrapper. Không wrap trong `host.rs`. |
| Execute clones wrapped Arc | `browse-script/src/lib.rs:23-25`; `browse-script/src/host.rs:285-290` | Không sửa luồng gọi; giữ integration test page tool trong execute. `host.rs` biến non-object args thành `{}`, bỏ null fields và sẽ báo `output.is_error`. |
| HTTP/MCP plain dispatch | `browse-relay/src/serve.rs:675-695` | Không cần hook riêng; tool list/call cùng dùng `relay.tools`. |
| Đăng ký `macros` | `browse-relay/src/tools.rs:431-439` | Thêm `MacrosTool` vào `tools()` registry; đây là tool mới cho relay, không phải page tool. |
| MCP execute surface | `browse-relay/src/surface.rs:10-12, 37-43` | Thêm `"macros"` vào `EXECUTE_SURFACE`; client execute mặc định chỉ thấy các tool trong hằng này. Test plain/execute/all + override. |
| QuickJS passthrough + no implicit tab | `browse-script/src/prelude.js:78-109` | `browse.macros({action})` đã được sinh từ tên tool và gọi passthrough function. Thêm `macros` vào `tabless` để không tự chèn `tab` từ `defaultPage`; args giữ object qua `clean()`. |
| Host arg normalization | `browse-script/src/host.rs:269-296` | `args` không phải object/null → `{}`; null property bị bỏ; tab string được resolve. Macro schema nên nhận object action args và không phụ thuộc implicit tab. |
| Capability handshake | `browse-relay/src/handshake.rs:267-278`; `browse-relay/src/link.rs:78, 151` | Extension announce capability `macros`; Rust đã parse `capabilities` vào Link và có `supports()`. |
| Check capability đúng browser | `browse-relay/src/relay.rs:428-436` (`browser_tab`), `:315-325` (link lookup) | Dựa vào link của tab/browser đích (`link_key`), không chỉ `default_link()` khi request có tab/browser khác. Direct BiDi driver không phải extension link; trả error rõ nếu RPC macro cần extension. |
| Record session identity | `browse-relay/src/relay.rs:565-570, 649` | `instance_id` đã có; session lưu `relayInstanceId` từ relay này. Không tự dùng instance id làm browser id. |

`browse.macros({action})` kỳ vọng sẽ hoạt động cả khi execute có `defaultPage`: chỉ nếu `macros` là `tabless` thì prelude gửi đúng args gốc, không thêm `tab`. Khi không có default page, nó cũng gọi tool trực tiếp. Thực tế `host.rs` vẫn chuẩn hóa top-level non-object/null thành `{}`; đây không phải lỗi passthrough.

## Procedure crash-test — Task 6 case 9

**Durable fixture:** host một trang local trong lane phụ; `#increment` gửi `POST /increment`, fixture server tăng counter trong file `counter.json` bằng write-temp → flush/fsync → atomic rename. `GET /count` đọc counter từ disk, không từ DOM/sessionStorage. Reset counter về 0 trước mỗi run. Macro có đúng một click step trỏ `#increment`.

**Test-only hook:** thêm hook chỉ trong build/test harness (không ship production), gửi event `{runId, stepIndex, phase}` và chờ test gate. Đặt hook tại:

1. `before-dispatch-persisted`: sau khi `phase=before-dispatch` đã ghi bền, trước khi ghi `dispatch-uncertain`.
2. `dispatch-uncertain-persisted`: sau khi uncertain marker bền, trước khi gửi click.
3. `side-effect-returned`: click đã trả về/counter đã tăng, trước khi persist `completed`.
4. `completed-persisted`: marker completed đã bền.

**Ba case:**

- (a) Gate ở `before-dispatch-persisted`, terminate worker. Mở lại panel/replay recovery: marker `before-dispatch` cho phép chạy step; `/count == 1`; step hoàn tất.
- (b) Gate ở `side-effect-returned`, terminate worker. Lúc này `dispatch-uncertain` đã bền; recovery phải `Interrupted`, không replay; `/count == 1`.
- (c) Stub/reject đúng lần `storage.local.set` ghi `dispatch-uncertain`; call phải dừng trước dispatch; `/count == 0`; error hiển thị và không có step completion.

**Mâu thuẫn cần sửa trong câu chữ case 9:** spec invariant yêu cầu ghi `dispatch-uncertain` thành công **trước** side effect. Vì vậy “kill sau dispatch nhưng trước marker uncertain” là trạng thái bất khả thi nếu invariant đúng. Case (b) ở trên kiểm tra “sau side effect, trước completed marker; marker còn uncertain”, phù hợp fail-safe. Không viết test kỳ vọng cho ordering bị cấm.

**Terminate service worker — Brave cài trên máy tại thời điểm recon:** `Brave Browser 158.1.100.59`.

1. Trong profile lane test, mở `brave://extensions/`, bật Developer mode nếu cần.
2. Tìm unpacked `OpenCode Browse`; bấm link `service worker` để mở DevTools của worker.
3. Trong DevTools chọn **Application → Service Workers → Stop** cho extension worker; đóng DevTools ngay sau đó để tránh inspector giữ worker sống. Reload panel/replay, chụp marker + `/count` trước khi release gate.
4. Nếu row không hiện Stop/worker tự wake khi inspect, dùng test hook ở mục trên để dừng đúng boundary bằng test runner và ghi rõ rằng đó là simulated worker termination, không báo live crash test PASS.

Không dùng `brave://serviceworker-internals` làm mặc định; UI/khả năng hỗ trợ phụ thuộc Chromium build.

## Commands / evidence / next gate

- `cargo build -p browse` trên toolchain mặc định `rustc 1.89.0` **fail** ở let-chain guard `browse-cdp/src/lib.rs:1726`; CI pin Rust `1.99.1` (`.github/workflows/ci.yml:21`). Máy có `1.96.0`, probe xác nhận cú pháp, và `cargo +1.96.0 build -p browse` **PASS** (~32s sau cache).
- `cargo +1.96.0 test -p browse-relay spike -- --nocapture` → **6 passed**; JSON harness ở trên.
- `Brave 158.1.100.59`, Bun `1.2.20` (chỉ ghi nhận; không chạy extension build cho task T2).
- Browser E2E demonstrate thật đã bị dừng theo resume directive. Handoff human `demonstrate` không thích hợp để worker tự click; các attempt trước trả timeout/steps rỗng, không dùng làm evidence. Isolated profile `t2-brave-lane` và relay port `19991` đã được đóng/dừng; không còn dùng lane đó.

**NEXT_ACTION:** parent review mapping này, chốt `type` representation + incomplete rule cho iframe/unclassified side effects + multi-select. Sau khi chốt mới mở T1b/T3; giữ lại test JSON harness navigation và promote wrapper tests thành regression tests thực sự.
