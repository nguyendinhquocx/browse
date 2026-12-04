// The settings page (settings.html, the extension's options page). One card: the connection's state at the top, then a
// row per setting (this browser's name, where agent tabs open and how they're grouped, collapsed, muted and closed,
// human-like input and handoff notifications, labs, updates), then an Advanced section for the relay's address and pairing
// code, reconnect and diagnostics. Each row is a chrome.storage.local key the background reads when it needs it (or
// sends to the relay, for input); a setting the relay's environment fixes is shown as such.
import { createSignal, Show, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { SegmentedControl, SegmentedControlItem } from "@opencode/ui/segmented-control"
import { Switch } from "@opencode/ui/switch"
import { TextInput } from "@opencode/ui/text-input"
import { showToast, Toast } from "@opencode/ui/toast"
import {
  AGENT_DIAGNOSTICS,
  AGENT_GROUPING_KEY,
  AGENT_GROUP_COLLAPSE_KEY,
  AGENT_WINDOW_KEY,
  BROWSER_NAME_KEY,
  HANDOFF_NOTIFICATIONS_KEY,
  HUMAN_INPUT_KEY,
  IDLE_MINUTES_KEY,
  LABS_PDF_KEY,
  MUTE_TABS_KEY,
  agentGroupCollapse,
  agentGrouping,
  agentWindowPlacement,
  cliUpdateNotice,
  handoffNotifications,
  humanInput,
  idleMinutesSetting,
  labToggle,
  muteTabs,
  selfUpdatingInstall,
  type AgentGroupCollapse,
  type AgentGrouping,
  type AgentRelayState,
  type AgentWindowPlacement,
  type AutoUpdateMode,
  type RelayOverrides,
} from "../shared/protocol"
import { unpackedExtensionId } from "../agent-relay/protocol"
import { cliUpdateText, describeStatus } from "./describe"
import { RelayForm } from "./relay-form"
import { applyColorScheme, Brand, CopyBox, createRelay, createStored, Note, Rich } from "./ui"
import "./settings.css"

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

function Settings() {
  const relay = createRelay()
  const state = relay.state
  // Resolve this ahead of a click so sidePanel.open() itself stays in the user-gesture handler.
  let settingsWindowId: number | undefined
  void chrome.tabs.getCurrent().then((tab) => { settingsWindowId = tab?.windowId })

  const [agentWindow, setAgentWindow] = createStored(AGENT_WINDOW_KEY, agentWindowPlacement)
  const [grouping, setGrouping] = createStored(AGENT_GROUPING_KEY, agentGrouping)
  const [collapse, setCollapse] = createStored(AGENT_GROUP_COLLAPSE_KEY, agentGroupCollapse)
  const [idle, setIdle] = createStored(IDLE_MINUTES_KEY, idleMinutesSetting)
  const [muted, setMuted] = createStored(MUTE_TABS_KEY, muteTabs)
  const [human, setHuman] = createStored(HUMAN_INPUT_KEY, humanInput)
  const [notifications, setNotifications] = createStored(HANDOFF_NOTIFICATIONS_KEY, handoffNotifications)
  const [labsPdf, setLabsPdf] = createStored(LABS_PDF_KEY, labToggle)
  const [storedName] = createStored(BROWSER_NAME_KEY, (value) => (typeof value === "string" ? value : ""))

  const [name, setName] = createSignal<string>()
  const saveName = (event: SubmitEvent) => {
    event.preventDefault()
    const next = (name() ?? storedName()).trim().slice(0, 60)
    // The background reconnects on the change, and the relay names the browser afresh.
    void (next ? chrome.storage.local.set({ [BROWSER_NAME_KEY]: next }) : chrome.storage.local.remove(BROWSER_NAME_KEY)).then(() => {
      setName(undefined)
      showToast({ title: next ? "Đã lưu tên" : "Đã reset tên", description: "browse kết nối lại để agent thấy.", variant: "success" })
    })
  }

  const reconnect = () => relay.send({ type: "agents.reconnect" })
  const action = () => primaryAction(state())

  // The pairing code fields live in Advanced; the pair action brings them into view.
  let advanced!: HTMLDetailsElement
  const openAdvanced = () => {
    advanced.open = true
    advanced.scrollIntoView({ block: "nearest", behavior: "smooth" })
  }

  const copyDiagnostics = () =>
    void chrome.runtime
      .sendMessage({ action: AGENT_DIAGNOSTICS })
      .then((response: { text?: string } | undefined) => navigator.clipboard.writeText(response?.text ?? "Không có chẩn đoán."))
      .then(() => showToast({ title: "Đã sao chép chẩn đoán", description: "Dán vào báo cáo lỗi.", variant: "success" }))

  return (
    <main class="settings">
      <Brand
        end={
          <a class="link" href={chrome.runtime.getURL("onboarding.html")}>
            Hướng dẫn cài đặt
          </a>
        }
      />
      <div class="macro-settings-action">
        <Button
          variant="neutral"
          onClick={() => {
            if (settingsWindowId === undefined) {
              showToast({ title: "Không mở được bảng điều khiển", description: "Dùng menu chuột phải của icon extension.", variant: "error" })
              return
            }
            // Do not await or message the worker first: Chrome requires the opening call in this click gesture.
            void chrome.sidePanel.open({ windowId: settingsWindowId }).catch(() =>
              showToast({ title: "Không mở được bảng điều khiển", description: "Dùng menu chuột phải của icon extension.", variant: "error" }),
            )
          }}
        >
          Mở bảng điều khiển
        </Button>
      </div>

      <section class="card">
        <header class="card-head" data-state={state()?.status ?? "connecting"}>
          <div class="head-line">
            <span class="dot" aria-hidden="true" />
            <h1 class="head-status">{statusText(state())}</h1>
            <Show when={action()}>
              {(kind) => (
                <Button
                  class="head-action"
                  variant="neutral"
                  size="small"
                  icon={kind() === "reconnect" ? "refresh" : undefined}
                  onClick={kind() === "pair" ? openAdvanced : reconnect}
                >
                  {kind() === "pair" ? "Ghép nối bằng mã" : "Kết nối lại"}
                </Button>
              )}
            </Show>
          </div>
          <Show when={statusDetail(state())}>
            {(detail) => (
              <p class="head-sub">
                <Rich text={detail()} />
              </p>
            )}
          </Show>
        </header>

        <Show when={cliUpdateNotice(state()?.autoUpdate)}>
          {(notice) => (
            <div class="head-notice">
              <Note tone="warn">
                <Rich text={cliUpdateText(notice())} />
              </Note>
            </div>
          )}
        </Show>

        <Show when={state()?.update}>
          {(update) => (
            <Section title="cập nhật">
              <p class="row-desc">{capitalized(update().summary)} (CLI). Chạy trong terminal, hoặc bảo agent cập nhật browse:</p>
              <CopyBox text={update().command} />
            </Section>
          )}
        </Show>

        <Section title="trình duyệt này">
          <Row
            label="Tên cho agent gọi"
            description="Khi nhiều trình duyệt kết nối tới một relay, agent chọn theo tên này. Trình duyệt kết nối trước là mặc định."
          >
            <form class="name-form" onSubmit={saveName}>
              <TextInput
                value={name() ?? storedName()}
                onInput={(event) => setName(event.currentTarget.value)}
                maxlength={60}
                placeholder="Trình duyệt và máy"
                aria-label="Tên cho agent gọi"
                autocomplete="off"
                spellcheck={false}
              />
              <Button type="submit" variant="neutral">
                Lưu
              </Button>
            </form>
          </Row>
        </Section>

        <Section title="tab của agent">
          <Row label="Agent mở tab ở đâu" description="Ở nền cửa sổ của bạn, hoặc trong cửa sổ riêng của chúng.">
            <SegmentedControl
              class="seg-window"
              value={agentWindow()}
              onChange={(value) => value && setAgentWindow(value as AgentWindowPlacement)}
            >
              <SegmentedControlItem value="current">Cửa sổ của bạn</SegmentedControlItem>
              <SegmentedControlItem value="separate">Cửa sổ riêng</SegmentedControlItem>
            </SegmentedControl>
          </Row>
          <Override overrides={state()?.overrides} setting="agentWindow" />
          <Row label="Gộp tab" description="Một nhóm dùng chung, hoặc mỗi việc một nhóm (tên nhóm do agent đặt cho tab của nó).">
            <SegmentedControl
              class="seg-group"
              value={grouping()}
              onChange={(value) => value && setGrouping(value as AgentGrouping)}
            >
              <SegmentedControlItem value="shared">Chung một nhóm</SegmentedControlItem>
              <SegmentedControlItem value="session">Mỗi việc một nhóm</SegmentedControlItem>
              <SegmentedControlItem value="none">Không gộp</SegmentedControlItem>
            </SegmentedControl>
          </Row>
          <Row
            label="Thu gọn nhóm agent"
            description="Tự thu gọn trừ khi bạn đang ở tab thuộc nhóm đó (Tự động), hoặc giữ nguyên như bạn đặt trên thanh tab (Không bao giờ). Handoff vẫn mở nhóm để bạn tìm ra tab."
          >
            <SegmentedControl
              class="seg-collapse"
              value={collapse()}
              onChange={(value) => value && setCollapse(value as AgentGroupCollapse)}
            >
              <SegmentedControlItem value="auto">Tự động</SegmentedControlItem>
              <SegmentedControlItem value="off">Không bao giờ</SegmentedControlItem>
            </SegmentedControl>
          </Row>
          <Row
            label="Đóng tab rảnh sau"
            description="Giữ mở trong lúc script hoặc phiên ghi đang chạy, hoặc handoff đang chờ."
          >
            <SegmentedControl class="seg-idle" value={String(idle())} onChange={(value) => value !== null && setIdle(Number(value))}>
              <SegmentedControlItem value="10">10 phút</SegmentedControlItem>
              <SegmentedControlItem value="30">30 phút</SegmentedControlItem>
              <SegmentedControlItem value="60">1 giờ</SegmentedControlItem>
              <SegmentedControlItem value="0">Không bao giờ</SegmentedControlItem>
            </SegmentedControl>
          </Row>
          <Row
            label="Tắt tiếng tab agent"
            description="Im lặng khi agent mở tab, để không thứ gì phát tiếng từ tab bạn không nhìn."
          >
            <Switch hideLabel checked={muted() === "on"} onChange={(on) => setMuted(on ? "on" : "off")}>
              Tắt tiếng tab agent
            </Switch>
          </Row>
        </Section>

        <Section title="thao tác của agent">
          <Row
            label="Thao tác giống người thật"
            description="Chuột đi đường cong, gõ chữ và cuộn có nhịp. Tắt thì nhanh hơn, nhưng dễ bị trang đánh dấu là bot."
          >
            <Switch hideLabel checked={human() === "on"} onChange={(on) => setHuman(on ? "on" : "off")}>
              Thao tác giống người thật
            </Switch>
          </Row>
          <Override overrides={state()?.overrides} setting="humanInput" />
        </Section>

        <Section title="handoff">
          <Row
            label="Báo tôi ở mọi handoff"
            description="Thông báo hệ thống kèm thẻ trên trang. Tắt: chỉ trên tab đã ghi, nơi không có thẻ."
          >
            <Switch hideLabel checked={notifications() === "always"} onChange={(on) => setNotifications(on ? "always" : "recording")}>
              Báo tôi ở mọi handoff
            </Switch>
          </Row>
        </Section>

        <Section title="thử nghiệm">
          <Row
            label="Lưu trang thành PDF"
            description="Thử nghiệm. Cho agent lưu tab thành file PDF, đúng bố cục trình duyệt in ra. Khởi động lại agent sau khi bật."
          >
            <Switch hideLabel checked={labsPdf() === "on"} onChange={(on) => setLabsPdf(on ? "on" : "off")}>
              Lưu trang thành PDF
            </Switch>
          </Row>
        </Section>

        <Show when={selfUpdatingInstall(state()?.autoUpdate) && state()?.autoUpdate}>
          {(autoUpdate) => (
            <Section title="cập nhật">
              <Row label="Khi có phiên bản mới" description={updateFacts(autoUpdate())}>
                <SegmentedControl
                  class="seg-update"
                  value={autoUpdate().mode}
                  onChange={(value) => {
                    if (value === "on" || value === "notify" || value === "off") relay.send({ type: "autoUpdate.set", mode: value })
                  }}
                >
                  <SegmentedControlItem value="on">Cài luôn</SegmentedControlItem>
                  <SegmentedControlItem value="notify">Báo tôi</SegmentedControlItem>
                  <SegmentedControlItem value="off">Tắt</SegmentedControlItem>
                </SegmentedControl>
              </Row>
              <Show when={autoUpdate().overriddenBy}>
                {(variable) => (
                  <Note tone="warn">
                    Đang áp dụng:{" "}
                    {({ on: "tự động", notify: "chỉ báo tôi", off: "tắt" } satisfies Record<AutoUpdateMode, string>)[autoUpdate().effective]}. Đặt
                    bởi <code>{variable()}</code> ở relay.
                  </Note>
                )}
              </Show>
            </Section>
          )}
        </Show>

        <div class="hr" />
        <details class="advanced" ref={advanced}>
          <summary class="advanced-summary">
            <span class="advanced-title">nâng cao</span>
            <span class="advanced-hint">địa chỉ relay, mã ghép nối, chẩn đoán</span>
            <Icon class="advanced-chevron" name="chevron-down" size="small" />
          </summary>
          <div class="advanced-body">
            <Show when={state()}>
              {(current) => (
                <p class="advanced-status" data-state={state()?.status}>
                  <span class="dot" aria-hidden="true" />
                  <span>
                    <Rich text={describeStatus(current(), chrome.runtime.id === unpackedExtensionId)} />
                  </span>
                </p>
              )}
            </Show>
            <RelayForm relay={relay} />
            <p class="row-desc">
              <Rich text="Relay chạy trên máy này trừ khi agent của bạn chạy trên máy khác: hãy chạy `browse set hostname 0.0.0.0` ở đó, rồi nhập IP hoặc tên Tailscale của máy đó. Mã ghép nối chỉ cần cho relay mới, hoặc sau khi trình duyệt này bị huỷ ghép nối: chạy `browse pair` trên máy chạy relay. Mã dùng được một lần, trong vòng 10 phút." />
            </p>
            <div class="actions">
              <Button variant="neutral" icon="refresh" onClick={reconnect}>
                Kết nối lại
              </Button>
              <Button
                variant="neutral"
                onClick={() => {
                  relay.send({ type: "tabs.cleanup" })
                  showToast({ title: "Đã đóng tab agent", variant: "success" })
                }}
              >
                Đóng tab agent
              </Button>
              <Button variant="neutral" icon="copy" onClick={copyDiagnostics}>
                Sao chép chẩn đoán
              </Button>
            </div>
            <p class="advanced-id">
              ID extension <code>{chrome.runtime.id}</code>
            </p>
          </div>
        </details>
      </section>

      <footer class="settings-foot">
        Agent tự mở tab riêng của nó. Muốn chia sẻ một tab của bạn, bấm nút browse trên tab đó. Nút trên thanh debug
        (Cancel hoặc OK) ngắt browse khỏi mọi tab; bấm lại nút browse trên tab đó để cho agent dùng tiếp.
      </footer>
      <Toast.Region />
    </main>
  )
}

/** A section of the card, under a hairline: a small heading, then a row per setting. */
function Section(props: { title: string; children: JSX.Element }) {
  return (
    <>
      <div class="hr" />
      <section class="section">
        <h2 class="section-title">{props.title}</h2>
        <div class="section-body">{props.children}</div>
      </section>
    </>
  )
}

/** A setting on one line: what it is (and a sentence on it) on the left, the control on the right; a narrow page stacks them. */
function Row(props: { label: string; description?: string; children: JSX.Element }) {
  return (
    <div class="row">
      <div class="row-text">
        <span class="row-label">{props.label}</span>
        <Show when={props.description}>
          {(description) => (
            <span class="row-desc">
              <Rich text={description()} />
            </span>
          )}
        </Show>
      </div>
      <div class="row-control">{props.children}</div>
    </div>
  )
}

/** The connection in a few words, for the top of the card; Advanced has the long version. */
function statusText(state: AgentRelayState | undefined) {
  if (state === undefined) return "Đang kết nối tới relay…"
  const remote = state.relay.remote ? state.relay.address : undefined
  switch (state.status) {
    case "connected":
      return remote ? `Đã kết nối relay tại ${remote}` : "Đã kết nối relay trên máy này"
    case "connecting":
      return "Đang kết nối tới relay…"
    case "conflict":
      return "Trình duyệt khác đang dùng relay"
    case "incompatible":
      return "Extension này và relay không khớp nhau"
    case "unpaired":
      return "Chưa ghép nối với relay"
    case "untrusted":
      return "Relay không chấp nhận trình duyệt này"
    default:
      return remote ? `Đang chờ relay tại ${remote}` : "Đang chờ agent"
  }
}

/** The line under the status: where this browser stands, or the one thing to do next. Text in backticks shows as code. */
function statusDetail(state: AgentRelayState | undefined) {
  if (state === undefined) return undefined
  const remote = state.relay.remote ? state.relay.address : undefined
  switch (state.status) {
    case "connected":
      return state.browser ? `\`${state.browser.id}\` là tên agent gọi trình duyệt này.` : "Chưa agent nào dùng tab."
    case "offline":
      return remote
        ? "Relay khởi động lần đầu khi một agent ở đó dùng công cụ browse."
        : "Relay khởi động lần đầu khi một agent dùng công cụ browse."
    case "conflict":
      return "Đóng browse trong trình duyệt hoặc profile kia, rồi kết nối lại."
    case "incompatible":
      return "Cập nhật extension này và browse CLI trên máy này."
    case "unpaired":
      return "Trước khi ghép nối, không agent nào dùng được trình duyệt này."
    case "untrusted":
      return "Nhập mã mới từ `browse pair` trên máy chạy relay."
    default:
      return undefined
  }
}

/** The one action the state calls for, if any. */
const primaryAction = (state: AgentRelayState | undefined) =>
  state?.status === "unpaired" || state?.status === "untrusted" ? "pair" : state?.status === "conflict" || state?.status === "incompatible" ? "reconnect" : undefined

// A setting the relay's environment fixes wins over the page's; say so, with the value in effect.
const overrideNotes: { [Key in keyof RelayOverrides]-?: { variable: string; labels: Record<NonNullable<RelayOverrides[Key]>, string> } } = {
  agentWindow: { variable: "OPENCODE_BROWSER_AGENT_WINDOW", labels: { current: "trong cửa sổ của bạn", separate: "trong cửa sổ riêng" } },
  humanInput: { variable: "OPENCODE_BROWSER_HUMAN_INPUT", labels: { on: "bật", off: "tắt" } },
}
function Override(props: { overrides: RelayOverrides | undefined; setting: keyof RelayOverrides }) {
  const value = () => props.overrides?.[props.setting]
  return (
    <Show when={value()}>
      {(current) => (
        <Note tone="warn">
          Đang áp dụng: {(overrideNotes[props.setting].labels as Record<string, string>)[current()]}. Đặt bởi{" "}
          <code>{overrideNotes[props.setting].variable}</code> ở relay.
        </Note>
      )}
    </Show>
  )
}

/** The relay's update state, in a sentence or two. */
function updateFacts(autoUpdate: NonNullable<AgentRelayState["autoUpdate"]>) {
  return [
    autoUpdate.version ? `Đã cài: ${autoUpdate.version}${autoUpdate.channel === "dev" ? " (kênh dev)" : ""}.` : "",
    autoUpdate.pending ? `${autoUpdate.pending} đã sẵn sàng và sẽ áp dụng khi không còn agent nào dùng trình duyệt.` : "",
    !autoUpdate.pending && autoUpdate.latest && autoUpdate.latest !== autoUpdate.version ? `Mới nhất: ${autoUpdate.latest}.` : "",
    autoUpdate.checkFailed ? `Lần kiểm tra cập nhật cuối thất bại: ${autoUpdate.checkFailed.replace(/[.!?]+$/, "")}.` : "",
  ]
    .filter(Boolean)
    .join(" ")
}

applyColorScheme()
render(() => <Settings />, document.getElementById("root")!)
