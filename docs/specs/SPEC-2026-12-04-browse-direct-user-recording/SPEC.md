---
artifact_type: "completed-spec"
spec_id: "SPEC-2026-12-04-browse-direct-user-recording"
status: "archived"
title: "SPEC-2026-12-04-browse-direct-user-recording — Browse: ghi macro trực tiếp từ Side Panel"
archived_at: "2026-12-05T16:30:19+07:00"
source_file: "SPEC-2026-12-04-browse-direct-user-recording.md"
source_sha256: "27eb5a1c5494d1c444b403803d58ad8354f59a8957c3123a176a5934da41871c"
implementation_ref: "c824e264aba2caecd44dcfaca41356892c20dae1"
working_tree: "dirty"
related_paths: ["src/background/macro", "src/content/macro-recorder.ts", "src/status/recording-ui.ts", "src/status/sidepanel.tsx", "src/background/index.ts", "test"]
---

# Spec: SPEC-2026-12-04-browse-direct-user-recording — Browse: ghi macro trực tiếp từ Side Panel

Status: v4 DONE — owner đã duyệt direction/spec và privacy shared-store D1, sau đó ủy quyền implementation qua `/implement`; code T1/T2/T3 đã commit (`599994c`). Hai Terra reviewer lanes NEEDS REVISION; findings đã patch, corrective T1/T2 audits APPROVED. Parent gates PASS (typecheck/build, 315/315 tests, release:check v0.1.8, Rust builds). Brave Side Panel UAT PASS theo xác nhận owner (2026-12-05): ghi/dừng/lưu/chạy, fixed-target row, password redaction ở mức dữ liệu, partial refuse-to-run, zero-step guard — evidence trên Kaneo card #409.
Owner: quoc
Date: 2026-12-04

## Context Snapshot

- Repo `D:\pcloud\workspace\code\extension\browse`, branch `feat/browse-macro` @ `5fc9b5b`, đã push, working tree sạch.
- Stack: extension Chrome/Brave MV3, TypeScript + Solid + Vite; Side Panel và Manager giữ macro UI; macro store local.
- Spec nền: `docs/specs/SPEC-2026-12-02-browse-macro/SPEC.md`; UI hiện tại: `docs/specs/.working/SPEC-2026-12-04-browse-ui-vi.md`.
- Hiện có `MacroRecord` schema v1, `MacroStep` union và Run/replay trong extension. Macro đã Save nằm ở `chrome.storage.local` key `macroStore`; MCP `macros.list/get` trên cùng profile có thể đọc macro đã Save.
- Side Panel hiện liệt kê macro và Run nhưng không có Record control; empty state còn gợi ý nhờ agent gọi `demonstrate`, cần thay bằng nút ghi trực tiếp làm next action. Ảnh hiện trạng: `C:\Users\quocn\AppData\Local\Temp\pi-clipboard-d7356272-36f8-4838-b3bb-f2de79796677.png`.
- Source liên quan: `src/status/sidepanel.tsx`, `src/status/macros.css`, `src/background/index.ts`, `src/background/macro/store.ts`, `src/background/macro/replay.ts`, `src/content/macro-runner.ts`, `src/agent-relay/protocol.ts`, `public/manifest.json`, `vite.content.config.ts`, `store/permissions.json`.
- Knowledge lookup: không có Browse-specific profile trong catalog; lấy archived macro spec + source hiện tại làm evidence, không copy profile Pi-extension suite sang sản phẩm này.

## Objective

Owner tự ghi và lưu macro ngay trong Browse Side Panel, **không cần agent/MCP trong lúc ghi hoặc lưu**: bấm **Ghi macro** → thao tác trên tab đang mở → **Dừng** → đặt tên/kiểm cảnh báo → **Lưu**. Macro dùng schema hiện tại và replay bằng Run như cũ. Sau Save, macro vào store chung; MCP Browse trên cùng profile có thể đọc nó như macro khác.

## Shared language

- **Direct recording**: extension ghi thao tác thật của owner sau khi owner chủ động bấm Ghi; không phải agent semantic recording.
- **Agent recording**: MCP `macros.record-on/off`, chỉ ghi thao tác semantic mà agent thực hiện qua relay tools.
- **Demonstrate**: MCP tool hiện có; agent gọi, user thao tác, user bấm Continue để trả steps cho agent.
- **Draft**: recording đang chạy hoặc đã Stop nhưng chưa Save thành MacroRecord.

## Current flow and evidence

1. Side Panel hiện không có nút Ghi. “Ghi” trong status row lấy trạng thái recorder của relay và thường là unknown nếu agent chưa mở session.
2. Để ghi thao tác của owner, agent gọi MCP `demonstrate`; `rust/crates/browse-relay/src/demonstrate.rs` cài recorder qua browser debugger, chạy `run_handoff`, chờ user bấm Continue rồi trả steps. Agent gọi tiếp `macros.save`.
3. `macros.record-on/off` trong `rust/crates/browse-relay/src/macros.rs` bọc các relay tool calls thành steps; nó không nghe thao tác chuột/gõ của owner.
4. `demonstrate` đã từng chết recorder im lặng ở Brave protected-UI/debugger detach khi focus ô password trong UAT. Một nút panel chỉ gọi lại MCP `demonstrate` vẫn giữ agent/MCP dependency và failure mode này.
5. `MacroRecord`/`MacroStep` schema v1 đã có; extension replay, validate và persist macro trong local `macroStore`. Macro đã Save dùng chung store với MCP `macros.list/get` trên cùng profile. Manifest có `content-macro.js`; `scripting`, `storage`, `tabs`, `webNavigation`, `<all_urls>` đã được cấp.

Kết luận: agent không phải giới hạn kỹ thuật; agent hiện là bắt buộc vì recorder chỉ được expose qua MCP, chưa có UI/bridge extension-owned để start/stop/save.

## User journey

### Hiện tại

1. Owner nhờ agent ghi.
2. Agent gọi `demonstrate` và chờ handoff.
3. Owner làm flow, bấm Continue.
4. Agent nhận steps rồi gọi `macros.save`.
5. Owner mở Side Panel và Run.

### Mục tiêu

1. Owner mở Side Panel trên cửa sổ có tab cần ghi, bấm **Ghi macro**.
2. Browse bắt đầu ghi tab đang active; Side Panel hiện trạng thái và số bước cùng nút **Dừng**. Owner thao tác bình thường; đóng/mở lại panel không làm mất phiên ghi.
3. Bấm **Dừng** → draft inline hiện ra: tên mặc định từ title trang lúc Start (sửa được), số bước, warning privacy/incomplete; bản đầy đủ có **Lưu macro**, bản thiếu bước có **Lưu bản ghi thiếu bước**, luôn có **Bỏ bản ghi**.
4. Save tạo MacroRecord trong `macroStore`; macro xuất hiện ở list và chạy bằng **Chạy**. Không cần agent, MCP hay relay.

Default: ghi tab web đang active trong cửa sổ gắn với Side Panel; không mở tab mới, không tự lend tab, không hiện handoff/Continue card trên trang.

## Scope

### In scope

- Side Panel có một entry point **Ghi macro**, chuyển thành state **Đang ghi / Dừng**. Empty state hướng owner tới nút này; `demonstrate` chỉ là đường agent phụ, không phải cách duy nhất.
- Extension service worker điều phối content recorder; chỉ MacroStep schema v1 được lưu/replay.
- Capture trusted click, fill, checkbox/radio, select và top-level navigation. Không capture `MacroStep.press` riêng trong MVP vì schema không định danh focused target; keyboard activation chỉ ghi nếu browser phát trusted click. Merge fill chỉ khi cùng target/document, không qua action barrier; pointerdown/click dedupe theo cùng gesture id, không gộp hai click chủ ý.
- Giữ trigger trước navigation. Chỉ action mới nhất đã durable-ACK trên cùng document và trong cửa sổ tối đa 5s mới được cân nhắc làm trigger; `link`/`form_submit` cần trusted click, nên fill ACK không được biến Enter-submit thành macro hoàn chỉnh. Trigger không khớp transition/document/type/thời hạn → `incomplete.reasons` + unsupported sentinel tại boundary; không suy ra từ một click cũ. Direct recorder không tạo `goto` từ address bar. Iframe, popup/new-tab, file input, multi-select hoặc action không replayable cũng có incomplete reason + sentinel. Nếu event mất trước worker receive và vị trí không rõ, sentinel trước landing; `MacroReplay.start` fail-closed trước khi mở tab, partial không replay/báo Complete giả.
- Password field tự redacted (`value:""`, `redacted:true`). Giá trị input khác chỉ lưu local; draft cảnh báo trước Save.
- Active session/draft nằm ở `chrome.storage.local` key `macroRecordingDraft`, cap 1 MiB; chỉ sau explicit Save mới thêm MacroRecord vào shared `macroStore`. Draft giữ `macroId` + `createdAt` ổn định để retry idempotent. Draft chưa Save không có MCP/relay API; sau Save MCP `macros.list/get` trên cùng profile có thể đọc macro và non-redacted values như macro khác. Save lỗi giữ draft; Discard xoá draft/listeners. Không upload/cloud.
- Status `Ghi` trong Side Panel mô tả direct recorder local: idle là `Rảnh`; agent `record-on/off` là trạng thái riêng, không lấy `MacroRecordStatus.unknown` của relay làm lỗi direct recording.
- Shared `macro/activity.ts` coordinator has one global macro lease (`direct-recording` or `macro-replay`) plus a per-tab owner lock. Direct recording and replay are mutually exclusive globally; the replay tab is also reserved against toolbar lend/agent debugger attach/commands. Direct-recording target commands/lends are rejected while agents may still work on other tabs. Acquire reservations synchronously before await; Start/replay/lend races have one winner. Browser/extension/restricted or already-lent tab cannot start direct recording. Target close/permission loss → Interrupted partial; never retarget. Unresolved draft blocks a new direct Start. Direct recording works relay/MCP offline.
- Giữ nguyên `demonstrate`, MCP `macros.record-on/off`, schema, Manager và Run/replay cũ.

### Out of scope

- Agent tự suy luận/điền biến, if/else, loop, arbitrary JavaScript, nhiều tab/popup trong cùng macro.
- Ghi browser chrome, `chrome://`/extension pages, thao tác file/upload hoặc phát lại tương tác iframe.
- Upload/sync recording tới cloud hoặc relay; telemetry. Direct capture không tự gửi steps cho agent; sau explicit Save shared `macroStore` cho MCP `macros.list/get` cùng profile đọc được theo owner decision D1.
- Gỡ bỏ/đổi hành vi `demonstrate` hoặc agent semantic recording.

## UX Baseline

1. Keyboard: Tab theo thứ tự nhìn thấy qua Ghi/Dừng → tên macro → Lưu/Bỏ; Enter lưu draft hợp lệ; không modal nên Escape N/A.
2. Focus: dùng Button/TextInput sẵn có; `:focus-visible` theo Owner UI Baseline.
3. A11y: recording state dùng `role="status"` + polite announcement; lỗi dùng `role="alert"`; tên macro có label.
4. Viewport: panel hẹp/short không tràn ngang hoặc clip/trap; scroll dọc được, actions có thể wrap/stack nhưng luôn reachable bằng pointer/keyboard; focus tự scroll vào view.
5. States: idle, starting, recording, reconnecting, draft, saving, saved, no-steps, incomplete/interrupted, error đều có status + bước tiếp theo rõ.
6. Consistency: token/component hiện tại của `macros.css`/`@opencode/ui`; không dựng style/control family thứ hai.
7. Platform: Chrome/Brave Side Panel; giữ light/dark hiện tại.
8. Copy: tiếng Việt, label hành động ngắn; status `Ghi` mặc định là `Rảnh`, không để `unknown` của agent recorder thành lỗi cho direct recorder.

## Approach đề xuất

Dùng **extension-native recorder** thay vì thêm nút panel gọi MCP `demonstrate`:

- Content recorder riêng trong isolated world; listeners chỉ arm sau owner bấm Ghi. Content gửi trusted events có `recordSessionId`, document id, event id, sequence; service worker validate sender/tab/frame/session/schema, append tuần tự và ACK chỉ sau durable write. Outbox retry/dedupe chỉ bảo đảm event content đã enqueue; worker không thể biết event chưa từng tới trước document unload. `webNavigation` is an ordering barrier, not exactly-once transport. Nếu trigger không durable-ACK trước unload/navigation, thêm `incomplete.reasons` + unsupported sentinel tại boundary; không suy ra macro đầy đủ chỉ vì không thấy event, không hứa zero-loss. Test drop event trước background receive.
- Build `content-recorder.js` riêng, không đổi `content-macro.js` replay runner. Inject động bằng `chrome.scripting.executeScript` vào tab đã mở sau Start; không thêm static `content_scripts` entry, không inject/listen khi idle. Inject main frame trước và chỉ hiện Đang ghi sau Ready handshake; frame con inject lần lượt, lỗi restricted frame được đánh dấu coverage incomplete. Frame mới trong session re-inject theo `webNavigation`; nếu không thể arm frame/document mới trong timeout, Interrupted, không capture tiếp âm thầm. Dùng quyền `scripting`, `webNavigation`, `<all_urls>` đã có.
- Shared `macro/activity.ts` reserve mode/tab/session đồng bộ trước await; `MacroReplay.start`, `agents.attachTab` và mọi agent commands có target tab consult cùng lease. Replay lease bao gồm tab đích, cả khi replay đang `waiting-input`; worker wake phải hydrate lease/tab trước khi cho Continue hay automation khác. Recovery gate: worker startup là `recovery-pending`; hydrate draft/session/replay markers + relay ownership trước khi mở gate. Hydration thất bại/mismatch → fail-closed. Marker mất/mismatch → draft Interrupted, không auto-arm. UI Starting tới main-frame Ready; navigation → Reconnecting; timeout/loss → Interrupted. Stale messages sau Stop bị bỏ.
- Background serialize start/append/stop/save/discard qua một queue. Create-session marker trong `chrome.storage.session` trước rồi persist initial draft; orphan marker sau crash được clear và không arm. Mỗi append ACK chỉ sau local durable write. Worker startup giữ `recovery-pending` tới khi hydrate marker/draft/replay state; marker mất/mismatch → draft Interrupted. Stop revoke session trước, drain pending durable events bounded; Discard revoke trước khi clear draft. Save dùng stable macroId/createdAt; crash sau `MacroStore.save` trước draft cleanup thì retry replace cùng id, không duplicate. Side Panel đọc direct local state, không Rust relay làm source of truth.
- Save gọi `MacroStore.save` vào `macroStore`; không gọi MCP tool hay Rust code. Discard xoá draft key và tắt listeners.
- Tại browser restart/extension reload, không auto-arm capture lại. Nếu draft còn, mở trạng thái interrupted cho Save partial/Discard; không bao giờ giả là recording vẫn hoạt động.

### Privacy / safety contract

- Capture chỉ dynamic-inject sau click Ghi; idle không inject recorder/attach DOM event listeners hay serialize page data.
- Chỉ content script kiểm `Event.isTrusted`; background validate extension sender, `tabId`, `frameId`, document/session/event id, per-document sequence và MacroStep shape; không tuyên bố background xác minh lại `isTrusted`. `TRUSTED_CONTEXTS` là precondition bắt buộc: thiếu API hoặc lỗi setAccessLevel thì Start fail trước injection, không best-effort tiếp tục. Test content scripts hiện hữu không cần storage access và page-forged messages bị reject.
- Password fill redacted; selector candidates/accessible name không được đọc `value` hoặc `value` attribute của input, để secret không rò qua metadata. Draft unsaved ở local store và không có MCP/relay API. Sau explicit Save, macro dùng chung `macroStore` nên MCP `macros.list/get` cùng profile có thể trả non-redacted values. Warning trước Save nói rõ điều này; không render raw values trong panel/log/telemetry/network.
- Mọi direct partial Save giữ `incomplete.reasons` và `unsupported` sentinel tại boundary; existing MacroReplay từ chối Run trước khi mở tab. Action ghi rõ **Lưu bản ghi thiếu bước**; warning giữ sát macro/Run trong Side Panel và Manager; Run disabled với lý do. Không có partial nào được báo Complete giả.
- Stop/Discard revoke session trước khi chờ drain/removal; stale events sau Stop không được append. Stop drain các event đang bay trong giới hạn; event không durable-ACK được → incomplete + unsupported sentinel. Discard xoá draft/listeners, không đóng tab hay thay đổi page.
- Replay có thể thực hiện click đã ghi (kể cả submit); Run vẫn giữ hành vi hiện tại, không thêm confirm modal mỗi lần.

## Assumptions / Open Questions

- A1: Target là tab active của cửa sổ gắn Side Panel tại thời điểm bấm Ghi. Đổi tab/cửa sổ không đổi target; Side Panel luôn hiện target title/hostname. Tab bị đóng/mất quyền → Interrupted với draft partial, không tự chuyển sang tab mới.
- A2: Chỉ bắt đầu trên `http:`/`https:` và tab không bị lend/điều khiển bởi agent.
- A3: Draft `chrome.storage.local` bền qua worker suspend/Side Panel close; `chrome.storage.session` marker có sessionId/tabId/documentId để phân biệt worker restart. Marker mất/mismatch khi browser/extension restart → Interrupted, không tự arm. Lưu marker trước draft; orphan marker khi worker chết trước khi tạo draft được dọn khi recovery.
- A4: Direct capture chạy không cần relay/MCP; chỉ cần unpacked extension đang loaded.
- OQ1 (non-blocking): Không capture `MacroStep.press` riêng trong MVP; typing qua input/change, keyboard activation chỉ được ghi nếu browser phát trusted click. Shortcut/submit không có trigger đã ghi → unsupported sentinel.
- OQ2 (non-blocking): Tới 500 steps hoặc 1 MiB serialized UTF-8 draft (gồm session metadata/event IDs) thì stop capture, giữ phần durable đã nhận và thêm incomplete sentinel. Draft cap không đảm bảo Save: MacroStore giới hạn tổng 1 MiB/100 macro, nên trước Save tính serialized size toàn store và báo lỗi nếu vượt.
- D1 (owner-confirmed 2026-12-04): Sau explicit Save, direct macro nằm trong shared `macroStore`; MCP `macros.list/get` trên cùng profile được phép đọc non-redacted values. Draft chưa Save vẫn không expose qua MCP; privacy warning phải hiện trước Save.

## Flow-state contract

| State | Panel shows | Allowed action | Transition |
|---|---|---|---|
| Idle | Ghi macro; Ghi: Rảnh | Start | Start accepted → Starting |
| Starting | Đang kết nối recorder trên target tab | Chờ/Cancel | Main-frame Ready → Recording; injection fail → Error/Idle |
| Recording | Đang ghi · N bước + target tab + Dừng/Bỏ; target tab toolbar có badge `REC` | Stop/Discard | Stop → Draft; Discard → Idle; full navigation → Reconnecting |
| Reconnecting | Đang nối lại trên cùng target tab | Chờ/Stop | Ready → Recording; timeout/target loss → Interrupted |
| Draft | Tên editable, count, privacy/incomplete note | Đầy đủ: Lưu macro/Bỏ; thiếu bước: Lưu bản ghi thiếu bước/Bỏ; zero step: Ghi lại/Bỏ | Save success → Idle + macro list; save error giữ tên/steps hiện tại |
| Interrupted | Tên + số bước durable-ACK + nguyên nhân | Có replayable step: Lưu bản ghi thiếu bước/Bỏ; zero step: Ghi lại/Bỏ | Save → Idle + macro list; Discard → Idle; Start khác bị chặn đến khi xử lý draft |
| Saving | Đang lưu, chặn double click | Không duplicate action | Success/Error |
| Error | Lý do + cách phục hồi | Retry save/Bỏ | Draft giữ nguyên nếu storage lỗi |

## Tasks (spec-only plan; chưa implement)

| # | Task | Files | Acceptance / Verify |
|---|---|---|---|
| T1 | Local draft store + dynamic extension content capture + activity coordinator | `src/content/macro-recorder.ts` (new), `vite.content.config.ts`, `src/background/macro/recording.ts` (new), `src/background/macro/activity.ts` (new), `src/background/{index,agent-relay}.ts`, `src/background/macro/{replay,store}.ts`, `src/background/agent-relay/commands.ts`, `test/macro-recorder.test.ts` (new) | No relay/agent; dynamic inject after Start into open target; main Ready handshake; sender/tab/frame/document/session validation; TRUSTED_CONTEXTS; recovery-pending; global direct/replay mutex + per-tab lend/agent-command lock; MacroStep v1; unsupported sentinel + incomplete; durable ACK/loss fallback; cap/recovery. |
| T2 | Side Panel Ghi → Dừng → draft → Lưu/Bỏ + partial-run safety | `src/status/sidepanel.tsx`, `src/status/macros.tsx`, `src/status/macros.css`, `src/background/index.ts`, `test/macro-recording-ui.test.ts` (new) | Direct state distinct from agent `record-on`; idle/starting/recording/reconnecting/draft/interrupted/error; close/reopen; zero-step Ghi lại semantics; partial Save explicit + warning persists in Side Panel/Manager; Run disabled/refused; focus/recovery; low-height/narrow scroll/keyboard reachability; empty state points to Ghi. |
| T3 | README/listing/changelog, version/build/release integrity | `README.md`, `store/listing.md`, `cli/package.json`, `package.json`, `public/manifest.json`, `rust/Cargo.toml`, `rust/Cargo.lock`, `changelog/0.1.8.md` | README/listing mô tả direct flow + after-Save MCP visibility; không đổi permission/static content_scripts allowlist; version sync 0.1.8; typecheck/build/tests/release-check PASS; running relay executable local 0.1.8; không CWS publish. |

### T1 contract

- Reproduce: `cd "D:/pcloud/workspace/code/extension/browse" && bun test --timeout=20000 ./test/macro-recorder.test.ts`.
- Verify: unit/integration tests cover active tab lookup, no-relay start, extension-sender/tab/frame/session rejection, `storage.local` access-level restriction, trusted click/fill/check/select/navigation, redacted password, unsupported sentinel for iframe/new-tab/file/multi-select, partial replay blocked, event lost before worker receive, SPA/cross-origin/full-load ordering, durable ACK/sequence-gap fallback, event dedupe/retry, worker wake recovery-pending, Stop/Discard revocation, atomic start-vs-replay/lend/agent-command race, 500-step/1-MiB UTF-8 draft cap, total store 100-record/1-MiB cap, quota failure and idempotent Save retry.
- Files/patterns: `src/content/macro-recorder.ts` uses isolated-world approach from `src/content/macro-runner.ts`; `src/background/macro/recording.ts` serializes persistence like `src/background/macro/store.ts`; `src/background/macro/activity.ts` owns recovery-pending and the synchronous recording/replay lease; `src/background/agent-relay/commands.ts` blocks agent commands to a reserved tab; `vite.content.config.ts` builds separate IIFE content entries.
- Repo folder-shape gate requires the macro family under `src/background/macro/`; this only relocates source files, not behavior or schema.

### T2 contract

- Acceptance: one Ghi action; target fixed at Start/title shown; switching tabs does not retarget; open tab dynamically injected; relay-offline works; agent-lent/replay-active/recovery-pending blocked with recovery; Starting until main Ready; Stop creates draft; zero-step cannot Save; unresolved draft blocks Start; full Save creates valid MacroRecord; partial Save has incomplete + unsupported sentinel and existing engine refuses Run before tab open; stable-ID Save retry is idempotent; Discard revokes listeners/draft; quota failure retains latest durable ACKed steps; panel close/reopen restores state; `demonstrate` still works.
- UX Contract: Surface = Operate/Focus Utility. Entry is one visible **Ghi macro** button in the existing Side Panel above the macro list; empty state names it as the next action and `demonstrate` is the agent alternative. After click show Starting until target main-frame Ready; then **Dừng** + count + fixed target. Full navigation shows Reconnecting until re-arm or bounded timeout → Interrupted. Stop reveals one inline draft. Full Save says **Lưu macro**; partial Save says **Lưu bản ghi thiếu bước**, and the incomplete warning stays beside Run in Side Panel/Manager. Any direct partial has unsupported sentinel, so Run is disabled with a concise “Ghi lại macro để chạy” reason; backend still rejects defensively. Zero-step draft says “Chưa ghi được bước nào”; **Ghi lại** discards only this zero-step draft after new Start succeeds; if Start fails, keep the draft and explain. Save/Bỏ explicit and keyboard reachable.
- Skills: `flow`, `ui-design`, `implement`, `test`.
- Visual Ref: current Side Panel grammar in `src/status/sidepanel.tsx` and `src/status/macros.css`; owner screenshot at `C:\Users\quocn\AppData\Local\Temp\pi-clipboard-d7356272-36f8-4838-b3bb-f2de79796677.png` is for panel viewport/layout only (its repeated URL/helper copy was removed in commit `5fc9b5b`). Reuse the established visual world, no new art system.
- Reproduce: `cd "D:/pcloud/workspace/code/extension/browse" && bun run build && bun run typecheck`.
- Runtime verify: open actual unpacked Side Panel in Brave at narrow/wide width; capture idle/recording/draft/interrupted/error states. Missing screenshot evidence → UI acceptance is PARTIAL.

### T3 contract

- Mutation riêng: `cd "D:/pcloud/workspace/code/extension/browse" && bun scripts/version.ts set 0.1.8` — cập nhật CLI/extension/Rust versions. Sau mutation, verify: `cd "D:/pcloud/workspace/code/extension/browse" && bun run typecheck && bun run build && bun test --timeout=20000 ./test && bun run release:check --require-changelog --tag v0.1.8`.
- Update `README.md`, `store/listing.md`, `changelog/0.1.8.md`: direct recording, draft-local privacy và việc agent có thể đọc macro sau Save. Không thêm permission/static `content_scripts` allowlist; recorder inject động.
- Build command: `cd "D:/pcloud/workspace/code/extension/browse" && cargo build --release --locked --manifest-path rust/Cargo.toml --package browse`. Stage/verify binary 0.1.8; backup current 0.1.7; replace executable path trong `C:\Users\quocn\.pi\agent\mcp.json`; graceful restart.
- Runtime verify `pi mcp list` vẫn 4 tools; `mcp__browse__status` relay + extension 0.1.8 protocol-compatible; OS process image path/version trùng binary local mới; reload unpacked extension; no CWS publish.

## Checkpoints (future implementation)

- C1 — T1 recorder contract: unit/integration protocol tests pass for durable ACK, navigation ordering, session re-arm, recovery gate and activity-lease races; no UI implementation starts before this boundary passes.
- C2 — T2 end-to-end local fixture: record → stop → partial/full draft → save/discard → reopen panel → Run; capture actual Side Panel states at narrow/short and wide sizes.
- C3 — T3 release readiness: full verification/release-check, relay 0.1.8 local install/restart evidence, unpacked extension reload/version evidence; no CWS publish.

## UX Contract — T2

- Surface mode: Operate / Focus Utility; keep current Side Panel hierarchy, layout, theme and spacing. No Manager/Settings redesign.
- Status row `Ghi` describes owner direct recorder only: idle = Rảnh; active = Đang ghi + count + fixed target title. Agent `record-on/off` is separate; when active show `Agent đang ghi`, not the direct count. Never map relay unknown/offline into a direct error.
- Shared `recovery-pending`/activity guard blocks direct Start, MacroReplay.start, toolbar lend and agent commands to target until draft/session/replay/ownership hydrate. Reservation is acquired synchronously before await; every success/error/stop/recovery path releases or restores it. Direct recording and replay cannot run together.
- Target is the active web tab in the Side Panel's window at Start; switching tab/window never retargets. If target closes, access is revoked, or browser/extension restart loses session marker, stop to Interrupted with durable partial draft; never auto-arm. If draft survives restart, retain its edited name and durable steps.
- Recording can continue while panel is closed; target tab shows `REC` toolbar badge so capture is not silent. Re-open restores target/count and Stop. Stop is not a Save; owner explicitly Save/Bỏ. Existing draft must be resolved before another Start.
- Draft name defaults from starting page title and stays stable. Raw values never render in panel. Warning before Save states values stay local in this profile until Save/Bỏ and, after Save, MCP agents with Browse access can read them; show only if non-redacted fills exist.
- Start errors have specific recovery: no web tab → chọn tab web; agent-lent → chờ/trả tab hoặc chọn tab khác; replay/recovery pending → dừng replay/đợi phục hồi. Starting chỉ thành Recording sau Ready handshake.
- Reconnecting shows fixed target title + hostname and bounded wait; the same title/hostname identity stays visible in Recording, Draft and Interrupted so same-titled tabs remain distinguishable. Timeout becomes Interrupted with partial draft, never quietly continues on another tab.
- Sau Stop bằng keyboard, focus vào field tên; nếu zero-step thì focus Ghi lại/Bỏ. Ghi lại thành công focus vào control/status đang sống; ref đã unmount không được giữ làm đích focus. Sau Save/Bỏ quay focus về Ghi hoặc feedback accessible. Poll/reopen không cướp focus. Live announcement báo state/error transition; không đặt step count đang polling trong live region. Sau Stop/Interrupted, polite status báo chuyển sang draft và captured count đúng một lần. Cho phép scroll dọc; panel hẹp/thấp wrap/stack actions, không clip/trap; focus tự scroll vào view.
- Error/unsupported state retains latest durable steps; every known missing action creates unsupported sentinel + `incomplete.reasons`; unknown loss boundary gets sentinel before next landing. Partial Save says **Lưu bản ghi thiếu bước** and warning remains by Run; existing MacroReplay refuses Run before opening a tab. Zero steps: “Chưa ghi được bước nào” → Ghi lại/Bỏ, no Save. Ghi lại discards zero-step draft only after new Start succeeds; if Start fails, retain draft and explain recovery. Draft with steps must Save/Bỏ before Start. Blocked Start explains precise action.

## Owner decisions

- D1 — **Chia sẻ sau Save:** owner xác nhận agent MCP Browse trên cùng profile được đọc macro và giá trị non-redacted qua `macros.list/get`, vì macro nằm trong shared `macroStore`. Draft chưa Save chỉ extension UI đọc được; trước Save phải cảnh báo rõ. Quyết định này giữ một kho cho Manager, Run và MCP, không tách private store.
- D2 — Owner initially approved the spec direction, then explicitly authorized `/implement` for this scope. Implementation is committed; actual Side Panel UAT and screenshots remain pending.

## Skills

- `flow` — user journey, default path and recovery states.
- `ui-design` — Quick lane on existing Side Panel; no new visual world.
- `implement` + `test` — extension event capture, state lifecycle, privacy and replay regressions.
- `review-spec` — two fresh read-only Terra reviews per owner request.

## Visual Ref

- Existing component/style authority: `D:\pcloud\workspace\code\extension\browse\src\status\sidepanel.tsx`, `D:\pcloud\workspace\code\extension\browse\src\status\macros.css`.
- Owner screenshot: `C:\Users\quocn\AppData\Local\Temp\pi-clipboard-d7356272-36f8-4838-b3bb-f2de79796677.png`; use only for current panel sizing/hierarchy, not removed macro-card copy.
- Owner UI Baseline: `D:\pcloud\workspace\knowledge\DESIGN_PRINCIPLES.md` sections Controls and Status/feedback clarity.

## Verify / Completion Gates (future implementation)

- Technical: mutation riêng `bun scripts/version.ts set 0.1.8`; sau đó typecheck/build/full tests/release:check `--require-changelog --tag v0.1.8` PASS. Build/install local relay từ Rust source, giữ backup 0.1.7, restart graceful; verify process executable path + version. `pi mcp list` giữ 4 tool và `mcp__browse__status` xác nhận relay/extension 0.1.8 compatible. Không CWS publish.
- Privacy: draft unsaved không lộ qua MCP/relay, logs, telemetry hay network; `storage.local` chỉ trusted extension contexts đọc. Password luôn redacted. Sau explicit Save, MCP `macros.list/get` trên cùng profile có thể trả non-redacted values theo owner decision D1.
- Compatibility: extension protocol remains compatible với relay 0.1.8; `demonstrate`, `record-on/off`, MacroRecord v1 và Run/replay cũ vẫn pass. Direct partial luôn có unsupported sentinel; MacroReplay fail-closed trước khi mở tab.
- Regression: agent `demonstrate`→save and `record-on/off`; direct record relay-offline; Start/replay/lend/agent-command races; target fixed across tab/window switching/close; sender/frame/session spoof; trusted-event boundary; password redaction; click→full/cross-origin/SPA navigation ordering including an event lost before worker receive; content Ready/reconnect failure; service-worker suspend/recovery-pending/browser restart; unsupported sentinel blocks replay; zero-step and unresolved draft; storage access restriction; 500-step/1-MiB draft and shared 100-record/1-MiB store quota; quota/retry idempotency; stale Start/Stop/Discard messages; direct versus agent recorder status.
- UI evidence: actual Brave Side Panel captures for idle, Starting, recording, reconnecting, draft, partial-save warning, Interrupted/error at narrow/wide and short-height panel; keyboard Tab/Enter path and focus return; no runtime evidence → PARTIAL.
- UAT: use local fixture + dummy values. Start on tab A, switch to B, confirm only A is captured; close/reopen panel while recording and confirm same target/count; navigate full-document and confirm reconnect or visible Interrupted (never silent gap). Stop→name→Save→Run. Close target/deny injection and verify partial recovery. Save a partial and verify explicit label, persistent incomplete warning and Run disabled/refused before tab opens. Test zero-step Ghi lại/Bỏ, failed Start on browser page, agent-lent tab and replay-active state; each shows the exact recovery action. Test Save quota failure and retry without duplicate. Confirm no agent window/MCP call occurs during capture. Never demo on a live destructive form without owner opt-in.

## User Test (UI)

| Hành động | Kết quả kỳ vọng | Chuẩn nhìn |
|---|---|---|
| Mở Side Panel trên tab fixture, bấm Ghi macro khi relay/MCP offline | Sau Ready handshake, bắt đầu ghi tab active | Target title rõ; trước Ready còn Starting; không cần agent/handoff |
| Bắt đầu ở tab A, chuyển sang tab B/window khác rồi thao tác | Recorder tiếp tục gắn tab A | Target không đổi; thao tác ở B không được ghi |
| Đóng Side Panel trong lúc ghi | Direct session vẫn chạy trên tab đã chốt | Target tab giữ badge `REC`; capture không chạy âm thầm |
| Mở lại Side Panel khi đang ghi | Khôi phục cùng target/count, có thể Dừng | Không khởi động session thứ hai |
| Click, nhập field thường, điều hướng trong cùng tab rồi Dừng | Draft giữ thứ tự action→landing | Count đúng; full navigation có Starting/Reconnecting, không có gap bị giấu |
| Sửa tên rồi Lưu, mở lại Side Panel | Macro xuất hiện và Run được | Tên + số bước; không hiện raw field value |
| Với fixture dummy values, gọi MCP `macros.list` sau Save | Agent trên cùng profile thấy macro đã lưu | Draft chưa Save không xuất hiện qua MCP; chia sẻ chỉ bắt đầu sau Save |
| Gõ vào password rồi Stop | Step password redacted và replay chờ owner nhập | Không lộ password trong preview/store/log |
| Dừng khi chưa ghi bước nào | Không cho Save; có Ghi lại hoặc Bỏ | “Chưa ghi được bước nào”, không bị kẹt |
| Lưu partial có unsupported sentinel | Macro được gắn nhãn thiếu bước; Run không mở tab | Warning nằm sát macro/Run trong Side Panel và Manager |
| Bấm Ghi trên browser/internal page | Không start, bảo chọn tab web | Không mở/đổi trang |
| Bấm Ghi trên tab agent-lent | Không start, hướng trả tab hoặc chọn tab khác | Agent session không bị cướp |
| Bấm Ghi khi replay/recovery đang active | Không start, hướng dừng replay/chờ phục hồi | Không có hai automation cùng target |
| Target đóng/mất quyền hoặc recorder không Ready sau navigation | Interrupted giữ durable partial | Không tiếp tục ghi nhầm tab khác |
| Bấm Bỏ hoặc gặp lỗi quota rồi retry Save | Bỏ thì không có macro; lỗi giữ draft và retry không duplicate | State + next action rõ; không báo thành công giả |
| Lưu partial rồi xem macro list/Manager | Có nhãn thiếu bước; Run bị disable/refuse | Warning sát Run, không thể báo Complete |
| Side Panel thấp/hẹp, Tab tới tên/Lưu/Bỏ | Controls wrap/scroll, focus rõ | Không overflow ngang, clip hoặc focus trap |

Y/N sau UAT: (1) layout vừa panel hẹp/rộng/thấp, không clip? (2) Start/Stop/Save/Bỏ keyboard được, focus thấy rõ? (3) target + Đang ghi/Draft/Interrupted rõ? (4) lỗi/partial nói recovery, macro thiếu bước không Run? (5) visual còn đúng Browse Side Panel hiện tại?

## Risks / Trade-offs

- R1 — Dynamic injection vào all frames: chỉ xảy ra sau user Start và chỉ trong target tab; no injection/listeners khi idle; sender/tab/frame/session validation là security boundary.
- R2 — Click điều hướng có thể unload document trước khi worker nhận event; sequence/ACK chỉ bảo vệ event đã tới. Nếu navigation landing không có preceding trigger durable-ACK, thêm unsupported sentinel + incomplete tại boundary; không suy ra đầy đủ từ absence và không báo Run Complete.
- R3 — Input ngoài password có thể nhạy cảm; draft local tới Save/Bỏ và phải cảnh báo rõ. Draft chưa Save không expose qua MCP; sau Save shared macroStore cho MCP đọc theo owner decision D1. Không upload/log/telemetry; Discard phải xoá. Retry Save dùng stable macroId để không nhân bản.
- R4 — Iframe/new tab/file/multi-select không replayable; đánh dấu incomplete, không silently omit.
- R5 — Browser/extension restart mất session marker; không tự arm lại, không được nhầm stale draft với recording đang chạy.
- R6 — Recorder dynamic-inject bằng host/scripting permissions hiện có, không static content-script entry hay permission mới. README/store listing phải nói chỉ ghi khi user bật, draft local và saved macros có thể được MCP agent đọc trên cùng profile.
- R7 — Extension-native ghi thật sự no-agent nhưng tạo capture code song song với Rust recorder; tái dùng schema + selector candidate ordering, không tạo MacroStep v2. Direct recorder chỉ capture khi user bấm Ghi.
- R8 — Direct start, replay start, toolbar lend và agent command đều async; shared recovery/activity reservation phải acquire đồng bộ trước await, restored trước khi mở worker gate, release/restore đúng ở mọi terminal path; chỉ check `isLent` trước rồi await không đủ.

## External Review Brief

Reviewer chỉ cần spec + code paths sau, không cần chat cũ:

1. **Terra reviewer A — architecture/security/recovery**: `src/agent-relay/protocol.ts`, `src/background/macro/store.ts`, `src/background/index.ts`, `src/background/agent-relay.ts`, `src/content/macro-runner.ts`, `public/manifest.json`, `store/permissions.json`, `rust/crates/browse-relay/src/demonstrate.rs`, `rust/crates/browse-relay/src/tools.rs`. Challenge extension-native vs Rust RPC; validate dynamic injection/Ready handshake, no idle page listener, message/session boundary, trusted-event provenance, draft persistence, cross-navigation order, quota/privacy, shared replay/lend reservation. Output exact verdict and spec-only findings; no implementation.
2. **Terra reviewer B — dedicated UI/UX/flow/accessibility**: `src/status/sidepanel.tsx`, `src/status/macros.css`, screenshot/Visual Ref, `DESIGN_PRINCIPLES.md` Controls + Status feedback. Challenge entry/default target, no-agent journey, Status→Draft→Save/Bỏ states, recording vs agent status, keyboard/a11y/narrow panel, copy and visual clutter. Output exact verdict and bounded spec patches; no implementation.

Both use `openai-codex/gpt-6.1-terra`, fresh read-only sessions. Parent verifies and patches in-scope findings, at most one re-review if a material fix changes acceptance. This is spec-only; after reviews present the final spec and wait for owner approval before source changes.
