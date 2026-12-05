---
artifact_type: "completed-spec"
spec_id: "SPEC-2026-12-05-browse-onboarding-vi"
status: "archived"
title: "SPEC-2026-12-05-browse-onboarding-vi — browse: việt hoá trang onboarding"
archived_at: "2026-12-05T16:30:20+07:00"
source_file: "SPEC-2026-12-05-browse-onboarding-vi.md"
source_sha256: "6471b1deb1f5e2799f9b939961b6bb645b1f29cf1ffcc2e8a7f80cc67ba26f0d"
implementation_ref: "c824e264aba2caecd44dcfaca41356892c20dae1"
working_tree: "dirty"
related_paths: ["src/status/onboarding.tsx", "src/status/install.ts", "src/status/describe.ts", "src/agent-relay/protocol.ts"]
---

# Spec: SPEC-2026-12-05-browse-onboarding-vi — browse: việt hoá trang onboarding

Status: v2 DONE — review 1 lens (findings F1/F2/protocol-parity đã patch); implemented ở `c824e26`; gates pha 1 + pha 2 PASS (typecheck, 315/315 tests, build, release:check v0.1.8); owner xác nhận onboarding hiển thị tiếng Việt trên Brave thật (2026-12-05).
Owner: quoc
Date: 2026-12-05

## Context Snapshot

- Repo `D:\pcloud\workspace\code\extension\browse`, branch `feat/browse-macro`, HEAD `599994c`, tree sạch, **7 commit local chưa push** (không push).
- Spec ui-vi 0.1.7 đã ship (`ea52284`): Side Panel + Settings + Manage macros đã việt hoá; **D4 cũ giữ onboarding tiếng Anh (backlog)**. Owner 2026-12-05 quyết định mở backlog: **việt hoá onboarding luôn** — spec này thu hẹp gap đó, không sửa spec cũ.
- UAT direct-recording (SPEC-2026-12-04-browse-direct-user-recording) **đang chạy** trên extension unpacked load từ `dist/`. Vì MV3 service worker re-read `dist/background.js` mỗi lần restart, **cấm chạy `bun run build` / release:check (ghi đè dist) cho tới khi owner xác nhận UAT xong**. `typecheck` + `bun test` không ghi dist, chạy bình thường.

## Objective

Toàn bộ chữ user-visible trên trang onboarding (`onboarding.html`) sang tiếng Việt tự nhiên, thuật ngữ khớp các surface đã việt hoá; giữ nguyên nội dung agent-facing (prompt/lệnh dán vào agent). Kèm 2 chuỗi lân cận render trên cùng trang (`install.ts` method titles, `unpackedReloadAdvice` — chuỗi này Settings cũng render nên sửa luôn cho nhất quán).

## Facts đã kiểm chứng

- `src/status/onboarding.tsx` (584 dòng) chứa toàn bộ copy EN: heading "Connect your agent"/"Connect an agent on another computer", tabs "Ask your agent"/"Do it yourself", steps "Paste this into your agent"/"Try it"/"On that computer, run"/"Enter its address and code", AgentStep notes cho mọi `FirstRunStep` (checking/install/finishing/pair/waiting/connecting/update-cli/update-extension/mismatch/conflict), CodeForm (invalid-code note, "Pair"/"Pairing…", aria "Pairing code"), AgentDone ("Paired and connected"/"Connected"/"This browser is"), MethodMenu aria "Install method", Command labels "Copy prompt"/"Copy command", footers ("Agent on another computer? Connect to it", "You're set. Run saved flows from the Macro Panel…", "Open settings"), linkNote "Already paired with the relay…", cùng "Your agent opened a tab…", "Watching for your agent's first tab…", "This page checks each step as it happens.", "On that computer, run", " on the relay at ", "Open the extensions page", note connecting của CodeForm.
- `onboarding.html:6` có `<title>Connect your agent · browse</title>` — user-visible (title tab) nhưng **0.1.7 giữ nguyên title cả 4 trang** (settings.html "Settings · browse", sidepanel.html "Macros · browse", macros.html "Manage Macros · browse").
- `src/status/welcome.ts` chỉ là redirect 3 dòng — không có UI text, không đụng.
- `src/status/install.ts`: `InstallMethod.title` ("Run this in your terminal" / "Run this in PowerShell") hiển thị làm step title tab "Do it yourself"; `label` (curl/PowerShell/npm) là tên công cụ — giữ nguyên.
- `src/agent-relay/protocol.ts:22` `unpackedReloadAdvice` = "Reload browse on your browser's extensions page (↻)." — **protocol constant parity-pinned với Rust `UNPACKED_RELOAD_ADVICE`** (`rust/crates/browse-relay/src/protocol.rs:54`, Rust dùng nó ghép thông điệp agent-facing tiếng Anh; `test/protocol-parity.test.ts` bắt buộc 2 bên khớp chữ). Dịch hằng này làm vỡ parity test → **giữ EN**, UI render chuỗi vi riêng (xem D1).
- `describe.ts` (đã việt hoá) **đã có câu vi cho đúng các trạng thái onboarding render** (unpaired/untrusted/invalid-code/waiting-code/conflict/mismatch/update-cli) → tái dùng nguyên văn câu chữ để nhất quán, chỉ đổi ngôi/chỗ cần.
- Thuật ngữ chuẩn đã dùng ở các surface việt hoá: "ghép nối", "mã ghép nối", "Đã kết nối", "Kết nối lại", "Nâng cao", "Sao chép"/"Đã sao chép" (`ui.tsx:90`), "Mở bảng điều khiển" (`background/index.ts:102`).
- Test: `test/checklist.test.ts` chỉ pin logic checklist + `describe.relayResultText` (đã việt). **rg toàn `test/` không có assertion nào pin copy EN của onboarding → 0 test cần sửa.**
- `TRY_PROMPT` nằm ở `checklist.ts` (logic file), `AGENT_PROMPT` ghép `installCommand` — cả hai là nội dung dán vào agent.
- ARIA text cần dịch: tabs `aria-label="How to set it up"`, `aria-label="Install method"`, `aria-label="Pairing code"`.

## Decisions

- D1: Dịch in-place text trong `onboarding.tsx` + `install.ts` (titles). `describe.ts` thêm export mới `unpackedReloadHint` (tiếng Việt) và render nó thay cho hằng protocol ở nhánh update-extension unpacked; `onboarding.tsx` dùng cùng hint đó. `src/agent-relay/protocol.ts` **không đụng** — hằng `unpackedReloadAdvice` giữ English vì parity với Rust (đã verify: protocol-parity test FAIL nếu dịch). Comment code giữ tiếng Anh.
- D2: **Giữ English** mọi nội dung agent-facing: `AGENT_PROMPT`, `TRY_PROMPT`, các install command (curl/powershell/npx), placeholder pattern `XXXX-XXXX`, browser id, tên sản phẩm/công cụ (browse, OpenCode, Claude Code, Codex, Cursor, curl, PowerShell, npm), và **title HTML của cả 4 trang** (`onboarding/settings/sidepanel/macros.html` — precedent 0.1.7, giữ đồng bộ giữa các trang; muốn dịch title làm theo scope riêng). Lý do: payload dán vào agent hoặc chrome nhất quán với các trang đã ship.
- D3: Thuật ngữ theo D3-list ở Facts; câu trạng thái tái dùng chữ `describe.ts` đã có. Bỏ helper `capitalized()` (tiếng Việt không cần hoa đầu theo kiểu đó), viết câu tự nhiên.
- D4: Quyết định này **thay thế D4 của spec ui-vi** đối với onboarding (trang đó hết backlog, việt hoá toàn phần). Không sửa file spec cũ.
- D5: Không đổi cấu trúc component, class, DOM, logic (`first-run.ts`, `checklist.ts`, `pairing-link.ts` không đụng — chỉ text trong tsx + 2 file chuỗi). Không đổi key storage, không đụng Rust/CLI strings.
- D6: Gates tách 2 pha vì UAT đang chạy trên dist: **pha 1** `bun run typecheck` + `bun test` (không ghi dist) chạy ngay sau implement; **pha 2** `bun run build` + `bun run release:check --require-changelog --tag v0.1.8` + reload extension chỉ chạy sau khi owner xác nhận UAT direct-recording xong. **Cấm mọi script ghi dist trong lúc UAT**: `bun run build`, `bun run dev` (= `vite build --watch`, ghi dist liên tục), và bất kỳ lệnh nào chạy vite build.
- D7: Ghi file UTF-8 tường minh; sau ghi byte-check không mojibake (§1.1).

## Tasks

| # | Việc | Writes | Acceptance |
| - | ---- | ------ | ---------- |
| T1 | Việt hoá onboarding + chuỗi UI lân cận | `src/status/onboarding.tsx`, `src/status/install.ts`, `src/status/describe.ts` (thêm `unpackedReloadHint`) | Không còn chuỗi UI EN trên onboarding trừ whitelist D2; thuật ngữ khớp D3; không mojibake; protocol-parity test vẫn PASS |
| T2 | Gates pha 1 + pha 2 (defer) | — | Pha 1: typecheck + full `bun test` PASS. Pha 2 (sau UAT): build + release-check PASS, reload extension, smoke onboarding bằng screenshot |

## Acceptance (đo được)

1. `rg` audit **nhắm string literal/user-visible, không đụng comment code**: các cụm EN gốc ("Connect your agent", "Ask your agent", "Do it yourself", "Paste this into your agent", "Try it", "Pair", "Pairing…", "Connected", "Reconnect", "Open settings", "Copy prompt", "Copy command", "Run this in your terminal", "Reload browse on your browser's extensions page", …) không còn trong chuỗi render của 3 file scope (trừ whitelist D2).
2. Mọi trạng thái `FirstRunStep` render câu tiếng Việt, câu chữ nhất quán với `describe.ts` (cùng trạng thái cùng nghĩa cùng chữ gốc có thể dùng lại nguyên câu).
3. `bun run typecheck` PASS; `bun test` full PASS (315+ test, 0 fail).
4. Không mojibake: byte-check sau ghi (grep `\?`-storm / invalid UTF-8).
5. (Deferred tới sau UAT) `bun run build` + `release:check v0.1.8` PASS; onboarding mở thật hiển thị tiếng Việt (screenshot owner).

## Risks / Trade-offs

- R1: Câu trạng thái viết lại có thể lệch nhẹ ý gốc → mitigated bằng tái dùng câu `describe.ts` đã review.
- R2: `unpackedReloadAdvice` (protocol) giữ English — UI render `unpackedReloadHint` vi riêng ở cả onboarding lẫn Settings (describe.ts) nên 2 mặt nhất quán; parity test phải PASS.
- R3: Build giữa chừng UAT sẽ swap service worker → D6 hoãn build; nếu quên, worker UAT có thể load code mới giữa flow.
- R4: aria-label đổi text không ảnh hưởng a11y structure; contrast/skeleton không đụng.

## Out of scope

- Tooltip/badge/notification (backlog D8 cũ), text sinh từ CLI ngoài repo.
- Settings/Side Panel/Manage macros (đã xong ở 0.1.7), Rust/CLI strings.
- Push / release public.
