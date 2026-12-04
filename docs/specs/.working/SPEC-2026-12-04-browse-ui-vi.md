# SPEC-2026-12-04 — browse: icon flow + Vietnamese UI

Status: v2 — đã qua review 2 lens (wiring + vi-scope), findings đã patch, chờ owner OK để implement
Owner: quoc (decisions recorded below)
Date: 2026-12-04

## Context Snapshot

- Repo `D:\pcloud\workspace\code\extension\browse`, branch `feat/browse-macro`, HEAD `d875fe8`, tree clean, **không push**.
- Fork `browse-fork.exe` 0.1.6 là lane browser hằng ngày (CWS Browse disabled, rollback: backup pairing `backup-20261204-003210`). Extension dist đang chạy stamp 0.1.5 (protocol-compatible).
- Macro record/replay đã UAT pass trên Kaneo thật (card #409, commit chuỗi `c7f69e4`→`d875fe8`).
- Icon nguồn (owner cung cấp): `C:\Users\quocn\AppData\Local\Temp\Ditto-X\Handoff\dtxF154.txt` — SVG Tabler (hexagon + cube, `stroke="currentColor"`, `stroke-width="1"`, viewBox 24).
- Mục tiêu owner đưa kèm 2 screenshot: (1) trang Manage macros + sidepanel Macros, (2) trang Settings/sidepanel.

## Objective

1. **Đổi flow nút toolbar:** click icon = bật/tắt side panel (không còn "cho agent dùng tab"); chuột phải icon có mục bật/tắt agent cho tab (lend/take-back) + mục mở panel.
2. **Đổi icon extension** sang SVG owner cung cấp (toolbar + header trang + notification).
3. **Việt hoá** 3 surface: sidepanel, trang Settings, trang Manage macros — gồm cả status prose (`describe.ts`), error/replay strings render trong các surface đó (`macro-replay`, `macro-store`, `macro-runner` — literals only).

## Facts đã kiểm chứng

- `src/background/index.ts:16` đặt `openPanelOnActionClick: false`; `action.onClicked` (line 22) → `agents.attachTab(tab.id)` = **toggle lend/take-back** (`agent-relay.ts:718`, có hủy pending lend).
- API `chrome.sidePanel.setPanelBehavior({openPanelOnActionClick: true})` (Chrome 116+, manifest min 125, Brave/Chromium hiện hành OK) làm click icon **toggle** panel; khi bật behavior này `action.onClicked` **không còn fire**.
- Context menu `"action"` đã tồn tại ("Macro Panel", `onInstalled`), permission `contextMenus` đã có trong manifest.
- Icon: `public/icons/icon-{16,32,48,128}.png`; header trang dùng `/icons/icon-48.png` (`ui.tsx:110`); notification dùng `icon-48.png` (`background/index.ts:101`). `logo.svg` không được tham chiếu (legacy, giữ nguyên). `release-check.ts` không kiểm tra icon.
- Không test nào pin `action.onClicked` wiring hay copy UI tiếng Anh; test toolbar (`test/isolated/toolbar-queue.ts`, `agent-relay-grouping.ts`) gọi `attachTab` trực tiếp — không ảnh hưởng.
- Volume dịch: `sidepanel.tsx` 245 + `settings.tsx` 479 + `macros.tsx` 308 + `ui.tsx` 127 + `relay-form.tsx` 93 dòng (~1252), vài trăm chuỗi user-visible.

- Facts bổ sung (review wiring): `updateBadges()` (`index.ts:196`) đặt per-tab title English cho mọi tab qua `badgesChanged`/`tabs.onUpdated` → manifest `default_title` gần như không bao giờ hiển thị; badge titles khác cũng English (`agent-relay/wire.ts:84` `ATTACHED_TITLE`, `agent-relay.ts:133-139` `queuedBadge` — bị pin nguyên văn trong `test/isolated/toolbar-queue.ts:23-31`). `attachTab` trả void; toggle = `!relayTabs.has(tabId) && !pendingAttach.has(tabId)` (`agent-relay.ts:724`); badge "…" không phân biệt lend/take-back. Version: `bun scripts/version.ts set <v>` là đường chuẩn (`scripts/version.ts:57` VERSION_FILES = cli/package.json, package.json, manifest.json, rust/Cargo.toml, rust/Cargo.lock); zip lấy version từ **cli/package.json** (`scripts/package.ts:20`); `release-check` parseArgs chỉ nhận `--tag/--require-changelog/--versions-only` — positional bị bỏ qua; dist stamp là ISO timestamp lúc build (`vite.config.ts:13`), không phải version.

## Decisions (owner-confirmed)

- D1: Click icon → side panel. Vì agent tự bật/tắt tab khi cần, owner không cần click-to-lend.
- D2: Right-click icon giữ 2 mục: cho/tắt agent dùng tab (lend toggle) + mở panel.
- D3: Icon mới từ SVG owner; giữ nguyên `stroke` style Tabler.
- D4: Việt hoá 3 surface nêu trên; onboarding/first-run **giữ tiếng Anh** (ít mở, backlog riêng). File dùng chung (`describe.ts`, `relay-form.tsx`, `ui.tsx`) dịch theo surface chính → onboarding chấp nhận lẫn một phần vi (R6).
- D6: Error literals user-facing trong `macro-replay.ts`, `macro-store.ts`, `macro-runner.ts` dịch theo (render ngay trong panel/manager khi replay lỗi); test assertion trúng chuỗi được cập nhật cùng change. Trước khi dịch: grep `rust/` bảo đảm không có code nào khớp chuỗi tiếng Anh này.
- D7: Unpaired/untrusted/incompatible khi click mục lend → replicate guard cũ (mở onboarding) trong menu handler, giữ đúng UX trước đây của click-to-lend.
- D8: **Tooltip/badge/notification giữ tiếng Anh** (không thuộc 3 surface owner yêu cầu; test pin `queuedBadge`; tránh dịch nửa vời) — backlog riêng. `default_title` manifest giữ English, chỉ đổi text mô tả hành vi mới. Notification fallback panel đổi text để không nhắc đúng tên menu item vi.
- D9 (UAT follow-up): Kết quả replay `complete`/`failed` có nút × để đóng khỏi Side Panel; đóng chỉ xoá marker kết quả, không đóng replay tab. Run `running`/`waiting-input`/`interrupted` không được dismiss — giữ Stop/Continue và fail-safe.
- D10 (UAT follow-up): Side Panel không render `replay` progress khi `{ idle: true }`; chuẩn hoá trước khi publish state để trạng thái rảnh không nháy thành một card rỗng mỗi chu kỳ poll.
- D11 (UAT follow-up): Macro card trong Side Panel chỉ giữ tên, số bước và action Chạy (cộng warning nếu incomplete); bỏ URL start dài và lời nhắc synthetic-input lặp lại. Trang Manager vẫn giữ URL để người dùng kiểm macro.
- D5: Vẫn fork local, không push/release public.

## Approach

### T1 — Flow + icon + context menu (wiring)

- `background/index.ts`: đổi `setPanelBehavior({openPanelOnActionClick: true})`; **xoá handler `action.onClicked`** (không còn fire — giữ lại gây hiểu nhầm).
- Context menu (`onInstalled`):
  - `browse-lend-tab` — title động "Dùng tab này cho agent" ↔ "Dừng cho agent dùng tab này": click → nếu unpaired/untrusted/incompatible thì mở onboarding (D7); ngược lại đọc lend-state **trước click** qua helper `isLent(tabId)` mới expose từ `createAgentRelay` (≈ `relayTabs.has(tabId) || pendingAttach.get(tabId) === true`, thêm `agent-relay.ts` vào Writes — chọn phương án (b) sạch của review), rồi `agents.attachTab(tab.id)` (toggle có sẵn) và `contextMenus.update` flip title theo pre-click state. Click xử lý khi tab đang được agent giữ vẫn hoạt động (attachTab giữ nguyên hành vi "button must stay able to stop that agent").
  - `browse-macro-panel` — giữ nguyên, đổi title vi "Mở bảng điều khiển".
  - Giới hạn API: title menu là global per-extension (không per-tab); drift có thể sống qua browser restart — chấp nhận cosmetic, tự sửa ở lần click sau.
- `manifest.json`: `default_title` → "browse — click to toggle the side panel; right-click to lend this tab to agents" (English, D8); icon files thay mới (giữ tên file).
- Rasterize icon: `magick` (ImageMagick scoop, có sẵn) render SVG → 16/32/48/128 PNG, `stroke` đậm hoá màu ink hiện tại (#1a1a1a), background trong suốt; 16px nếu mảnh quá thì bump `stroke-width` 1.5 (chỉ bản 16px). Visual check 16/32/48; render xấu → fallback `npx sharp-cli` cùng tham số.
- Test hook `__opencodeBrowserTest.toolbarClick` giữ nguyên (cấp relay, harness không đụng browser UI).
- Badge amber/blue theo agent state: **không đổi**.

### T2 — Việt hoá (sidepanel, Settings, Manage macros)

- Dịch in-place các chuỗi user-visible trong `sidepanel.tsx`, `settings.tsx`, `macros.tsx`, `ui.tsx` (label/button chung, `Copy/Copied` ở `ui.tsx:90`), `relay-form.tsx` (nhúng trong Settings advanced), **`describe.ts`** (status prose + relay notices + `cliUpdateText` — Settings render trực tiếp).
- Error literals user-facing — chỉ dịch chuỗi trong `throw new Error`/reason, **không đổi logic/control flow**: `src/background/macro-replay.ts` (~13), `src/background/macro-store.ts` (~8), `src/content/macro-runner.ts` (~19); cập nhật test assertion trúng chuỗi (`macro-replay.test.ts`, `macro-store.test.ts`, `macro-runner.test.ts`). Gate trước khi dịch: `rg "<chuỗi>" rust/` phải sạch.
- Ghi chú copy: bỏ hẳn nhánh plural khi dịch ("2 tab", không "tab(s)"); dịch cả `window.confirm` trong `macros.tsx`; các fragment nối `.join(" ")` (`updateFacts`, "In effect: X…") dịch nguyên câu từng fragment; status value nhất quán sidepanel ↔ manager (Đã kết nối / Đã ngắt kết nối). Terms giữ English: agent, macro, relay, tab, handoff, replay, Side Panel, JSON, PDF, tên tool/commands trong code span.
- Nguyên tắc từ ngữ: giữ technical terms (agent, macro, relay, tab, PDF, JSON); dịch UI chrome + câu mô tả; status "Connected" → "Đã kết nối", "Run" → "Chạy", "Delete" → "Xoá", "Save" → "Lưu", "Export/Import JSON" → "Xuất/Nhập JSON", "Manage" → "Quản lý", "Settings" → "Cài đặt"… Headline product "browse" giữ nguyên.
- Không đổi cấu trúc component/props, không đổi key storage, không đụng logic.
- Ghi file UTF-8 tường minh; sau ghi kiểm tra dấu (không mojibake) — rule §1.1.

### T3 — Version + changelog + gates

- Bump version bằng đường chuẩn: `bun scripts/version.ts set 0.1.7` (tự cập nhật `cli/package.json`, `package.json`, `public/manifest.json`, `rust/Cargo.toml`, `rust/Cargo.lock`); thêm `changelog/0.1.7.md` theo convention frontmatter `date` + `summary` (3 mục: flow, icon, Việt hoá). Rebuild sau bump làm dist stamp (ISO build time) mới.
- Gates: `bun run typecheck` + `bun run build` + `bun test` (258 ext) + `bun run release:check --require-changelog --tag v0.1.7` + relay tests không cần (không đụng Rust source — chỉ Cargo.toml/lock metadata).

## Tasks

| # | Việc | Writes | Acceptance |
| - | ---- | ------ | ---------- |
| T1 | Flow + menu + icon | `src/background/index.ts`, `src/background/agent-relay.ts` (expose `isLent`), `public/manifest.json`, `public/icons/*` | Click icon mở/đóng panel; chuột phải có lend toggle (flip theo pre-click state, guard unpaired) + mở panel; icon mới ở toolbar/header/notification (gồm 3 notification icon-128: handoff/debugging-bar/toolbar-notice); tooltip/badge/notification giữ English (D8) |
| T2 | Việt hoá UI + error strings + đóng kết quả replay | `src/status/{sidepanel,settings,macros,ui}.tsx`, `src/status/{relay-form,describe}.ts(x)`, `src/background/{macro-replay,macro-store}.ts`, `src/content/macro-runner.ts`, test assertions trúng chuỗi | 3 surface tiếng Việt; nút × xoá marker terminal nhưng giữ replay tab; không thể dismiss run active/interrupted; không mojibake |
| T3 | Version + changelog + gates | `scripts/version.ts set 0.1.7` (5 file version), `changelog/0.1.7.md` | typecheck/build/test/release-check (`--require-changelog --tag v0.1.7`) PASS |

## Assumptions

- A1: `openPanelOnActionClick` toggle-đóng hoạt động trên Brave hiện hành (docs Chrome nói click lần nữa đóng panel). UAT verify; nếu Brave không toggle-đóng thì fallback "chỉ mở" + panel tự có nút đóng — vẫn đạt D1 ở mức thực dụng.
- A2: Dịch không phá snapshot/test nào (đã rg, không có test pin copy UI).
- A3: Icon stroke-based render tốt ở 16px với bump stroke-width.

## Risks / Trade-offs

- R1 — Toggle-close có thể khác trên Brave → UAT check đầu tiên; fallback chấp nhận open-only.
- R2 — Mất discoverability click-to-lend → bù bằng `default_title` + mục chuột phải; hành vi lend nguyên vẹn.
- R3 — Fork lệch upstream thêm (wiring + copy) → sync upstream sau này sẽ conflict ở 5 file UI + `background/index.ts`; chấp nhận (fork là lane chính, ghi Maintenance Context khi archive).
- R4 — ImageMagick render SVG khác thiết kế (antialias/stroke) → visual verify từng size, fallback sharp.
- R5 — Encode tiếng Việt → ghi UTF-8 + byte check sau ghi.
- R6 — File dùng chung dịch theo surface chính → onboarding (giữ tiếng Anh) lẫn một phần vi ở form relay/update notice — chấp nhận.
- R7 — Text sinh từ CLI ngoài repo (update summary, `macro.incomplete.reasons`, recording step reasons) giữ tiếng Anh — UAT #4 trừ ngoại lệ này.
- R8 — Tooltip/badge/notification English (D8): hover icon vẫn English; owner muốn vi sau này làm riêng (phải cập nhật test pin `toolbar-queue`).
- R9 — Menu title global per-extension, không per-tab; drift có thể sống qua browser restart — cosmetic, tự sửa lần click sau.
- R10 — Replay result marker vốn được giữ qua panel/service-worker reload để phục hồi trạng thái; nếu không có dismiss sẽ để kết quả terminal nằm dai trong panel. Thêm dismiss chỉ cho complete/failed; không đụng tab và không cho ẩn running/waiting-input/interrupted.
- R11 — `MacroReplay.progress()` trả object `{ idle: true }`; object truthy nên phải chuyển thành `undefined` trước khi render, nếu không Solid sẽ lóe card rỗng theo poll.
- R12 — Side Panel là launcher gọn; URL vẫn xem/sửa được trong Manager, còn cảnh báo synthetic-input không cần lặp lại trên mọi macro card.

## Verify

- Tự động: `bun run typecheck && bun run build && bun test && bun run release:check --require-changelog --tag v0.1.7`.
- UAT (owner, Brave thật):
  1. Click icon → panel mở; click lần nữa → panel đóng (A1).
  2. Chuột phải icon → thấy 2 mục; "Dùng tab này cho agent" lend/take-back đúng như click cũ (kể cả unpaired → onboarding); badge amber/blue nguyên trạng.
  3. Icon mới hiển thị đúng ở toolbar, header trang Manage/Settings, panel, và các notification (handoff/debugging-bar/toolbar) đều dùng icon mới.
  4. Đọc 3 surface: tiếng Việt tự nhiên, không chữ dư tiếng Anh (trừ terms giữ và text sinh từ CLI — R7), không lỗi dấu.
  5. Run macro Kaneo daily vẫn pass (regression flow cũ).
  6. Khi replay Complete hoặc Failed, nút × đóng kết quả và nó không xuất hiện lại khi mở panel; replay tab vẫn mở. Running/Waiting/Interrupted không có nút ×. Với interrupted, phải bấm Dừng để giữ fail-safe và giải phóng replay.
  7. Khi không có replay, panel giữ nguyên trạng thái Rảnh qua nhiều chu kỳ poll; không hiện chớp card "Chạy lại macro".
  8. Macro card trong Side Panel không còn URL dài hoặc lời nhắc replay lặp lại; Manager vẫn hiển thị URL.

## Out of scope

- Onboarding/first-run page (tiếng Anh giữ nguyên — backlog).
- Tooltip/badge/notification tiếng Anh (D8/R8 — backlog riêng nếu owner muốn).
- Đổi tên extension/branding, README, CLI/Rust strings, manifest description.
- Push/Release public.
