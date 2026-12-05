// The onboarding page (onboarding.html): opened on install, and by the toolbar button while this browser isn't paired.
// One card, laid out like Console's Connect OpenCode guide: a tab for an agent on this computer and one for an agent on
// another computer, each a few numbered steps that check themselves off from the worker's state and the first agent
// tab.
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { Tabs } from "@kobalte/core/tabs"
import { Button } from "@opencode/ui/button"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Menu } from "@opencode/ui/menu"
import { TextInput } from "@opencode/ui/text-input"
import { relayPorts, unpackedExtensionId } from "../agent-relay/protocol"
import { probeRelayPort, type RelayProbe } from "../agent-relay/probe"
import { cliUpdateCommand, cliUpdateNotice } from "../shared/protocol"
import { cliUpdateText, unpackedReloadHint } from "./describe"
import { firstRunStep, shouldProbe, type FirstRunStep } from "./first-run"
import { pairingLink } from "./pairing-link"
import { TRY_PROMPT, checklist } from "./checklist"
import { installCommand, installMethod, installMethods, remoteInstallMethod, remoteInstallMethods, type InstallMethod } from "./install"
import { RelayForm } from "./relay-form"
import { applyColorScheme, Brand, createFlash, createRelay, Note, Rich, type Relay } from "./ui"
import "./onboarding.css"

// `browse install` opens the setup page with a one-time code in the fragment (welcome.html#code=…, which forwards
// here), plus the relay's port when it isn't 19988, for a store build (cli/src/setup.ts pairStoreExtension). Take
// them, then drop the whole fragment from the URL (address bar and history) before anything else.
const link = pairingLink(location.hash)
let fragmentCode = link?.code
const fragmentPort = link?.port
const installTab = !!fragmentCode
if (link !== undefined || /^#(code|ticket|pair)=/.test(location.hash))
  history.replaceState(null, "", location.pathname + location.search)

const settingsUrl = () => chrome.runtime.getURL("settings.html")
const AGENT_PROMPT = `Set up browse so you can use my Chrome: run ${installCommand}`

type Where = "here" | "remote"
type How = "agent" | "manual"

function Onboarding() {
  const relay = createRelay()
  const [probe, setProbe] = createSignal<RelayProbe>("unknown")
  const [installWaiting, setInstallWaiting] = createSignal(installTab)
  const [wasConnected, setWasConnected] = createSignal(false)
  const [tried, setTried] = createSignal(false)
  const [pairedBy, setPairedBy] = createSignal<"link" | "code">()
  const [linkNote, setLinkNote] = createSignal<string>()
  const [where, setWhere] = createSignal<Where>()
  const [how, setHow] = createSignal<How>("agent")
  const [pickedMethod, setPickedMethod] = createSignal(installMethod.id)
  const [pickedRemoteMethod, setPickedRemoteMethod] = createSignal(remoteInstallMethod.id)

  const step = createMemo(() => firstRunStep(relay.state(), installWaiting() ? "install-waiting" : probe()))
  const list = createMemo(() => checklist({ state: relay.state(), wasConnected: wasConnected(), tried: tried() }))
  const connected = () => list().agent === "done"
  const method = createMemo(() => installMethods.find((option) => option.id === pickedMethod()) ?? installMethod)
  const remoteMethod = createMemo(() => remoteInstallMethods.find((option) => option.id === pickedRemoteMethod()) ?? remoteInstallMethod)
  // Until the user picks, it follows where the extension already points.
  const remote = () => (where() ?? (relay.state()?.relay.remote ? "remote" : "here")) === "remote"

  createEffect(() => {
    const state = relay.state()
    if (!state) return
    if (state.status === "connected") setWasConnected(true)
    if (state.status === "connected" && state.tabs.length > 0) setTried(true)
    if (installWaiting() && state.status === "connected") {
      setInstallWaiting(false)
      void returnToFirstRunTab().catch(() => {})
    }
    // The code from install's URL, used once, and only when this extension isn't paired with the relay (no token, or
    // one the relay refused). A working pairing is never replaced; the page says it ignored the link instead. While
    // it's still connecting (or the relay is starting), wait for a status that tells.
    if (fragmentCode && state.status !== "offline" && state.status !== "connecting") {
      if (state.status === "unpaired" || state.status === "untrusted")
        relay.send({
          type: "pairing.link",
          code: fragmentCode,
          ...(fragmentPort !== undefined ? { port: fragmentPort } : {}),
        })
      else setLinkNote("Đã ghép nối với relay trước đó nên liên kết ghép nối từ bản cài đặt bị bỏ qua.")
      fragmentCode = undefined
    }
    if (shouldProbe(state)) void probeRelay()
  })
  relay.onMessage((message) => {
    if (message?.type !== "pairing.link.result") return
    if (message.ok) setPairedBy("link")
    else setLinkNote("Đã ghép nối với relay trước đó nên liên kết ghép nối từ bản cài đặt bị bỏ qua.")
  })

  /**
   * Asks the port the worker is using whether a browse relay answers (its /version is open), while the extension has
   * no token or code to connect with. One probe at a time, and again while the page stays in that state. When the
   * worker finds the relay on another port (a fallback relay), the probe follows it right away.
   */
  let probing = false
  let probedPort: number | undefined
  let probeTimer: ReturnType<typeof setTimeout> | undefined
  async function probeRelay() {
    if (probing) return
    const port = Number(/:(\d+)$/.exec(relay.state()?.relay.address ?? "")?.[1]) || undefined
    if (port !== probedPort) {
      clearTimeout(probeTimer)
      probeTimer = undefined
    } else if (probeTimer !== undefined) return
    probing = true
    probedPort = port
    const result = port === undefined ? "absent" : await probeRelayPort(port)
    // A relay on a fallback port isn't pre-filled in the form (it may not be this browser's), but it still tells the
    // step apart: "pair with it" rather than "install browse".
    const elsewhere = result === "absent"
      ? (await Promise.all(relayPorts.filter((candidate) => candidate !== port).map((candidate) => probeRelayPort(candidate))))
        .find((answer) => answer !== "absent")
      : undefined
    probing = false
    setProbe(result === "absent" ? elsewhere ?? "absent" : result)
    probeTimer = setTimeout(() => {
      probeTimer = undefined
      if (shouldProbe(relay.state())) void probeRelay()
    }, 3_000)
  }
  onCleanup(() => clearTimeout(probeTimer))

  const tryIt = (number: number) => (
    <Step
      number={number}
      title="Thử luôn"
      done={list().tryIt === "done"}
      description={list().tryIt === "done" ? "Agent của bạn đã mở một tab. browse chạy rồi." : "Hỏi agent của bạn đại kiểu như:"}
    >
      <Show when={list().tryIt !== "done"}>
        <Command text={TRY_PROMPT} label="Sao chép prompt" />
        <Show when={connected()}>
          <Waiting>Đang chờ tab đầu tiên mà agent của bạn mở…</Waiting>
        </Show>
      </Show>
    </Step>
  )

  const installStep = (how: How) => (
    <Step
      number={1}
      title={how === "agent" ? "Dán đoạn này vào agent của bạn" : method().title}
      done={connected()}
      description={
        connected() ? (
          <AgentDone relay={relay} pairedBy={pairedBy()} />
        ) : how === "agent" ? (
          "OpenCode, Claude Code, Codex, Cursor hoặc bất kỳ agent nào chạy được lệnh. Nó cài browse, tự thêm browse vào rồi kết nối tới trình duyệt này."
        ) : (
          "Tải browse về, thêm vào các agent tìm thấy trên máy này và kết nối tới trình duyệt này."
        )
      }
    >
      <Show when={!connected()}>
        <AgentStep
          relay={relay}
          step={step()}
          command={
            how === "agent" ? (
              <Command text={AGENT_PROMPT} label="Sao chép prompt" />
            ) : (
              <Command
                text={method().command}
                label="Sao chép lệnh"
                picker={<MethodMenu methods={installMethods} value={method()} onChange={(option) => setPickedMethod(option.id)} />}
              />
            )
          }
          linkNote={linkNote()}
          onPaired={() => setPairedBy("code")}
        />
      </Show>
    </Step>
  )

  return (
    <main class="page">
      <Brand />

      <section class="guide" aria-labelledby="guide-title">
        <header class="guide-head">
          <h1 id="guide-title" class="guide-title">
            {remote() ? "Kết nối agent trên máy khác" : "Kết nối agent của bạn"}
            <Show when={connected()}>
              <span class="guide-connected">
                <span aria-hidden="true">·</span>
                <span class="ok">Đã kết nối</span>
              </span>
            </Show>
          </h1>
          <p class="guide-sub">
            <Show when={remote()} fallback="Trang này tự đối chiếu từng bước ngay khi bạn làm.">
              Dành cho agent chạy trên server, dev box hoặc laptop khác.{" "}
              <button type="button" class="link" onClick={() => setWhere("here")}>
                Agent chạy trên máy này?
              </button>
            </Show>
          </p>
        </header>

        <Show when={connected() ? cliUpdateNotice(relay.state()?.autoUpdate) : undefined}>
          {(notice) => (
            <div class="guide-notice">
              <Note tone="warn">
                <Rich text={cliUpdateText(notice())} />
              </Note>
            </div>
          )}
        </Show>

        <Show
          when={remote()}
          fallback={
            <Tabs value={how()} onChange={(value) => setHow(value as How)}>
              <Tabs.List class="tabs" aria-label="Cách thiết lập">
                <Tabs.Trigger class="tab" value="agent">
                  <span>Nhờ agent làm</span>
                </Tabs.Trigger>
                <Tabs.Trigger class="tab" value="manual">
                  <span>Tự làm</span>
                </Tabs.Trigger>
                <Tabs.Indicator class="tab-indicator" />
              </Tabs.List>
              <div class="hr" />
              <Tabs.Content class="guide-body" value="agent">
                <div class="steps">
                  {installStep("agent")}
                  {tryIt(2)}
                </div>
              </Tabs.Content>
              <Tabs.Content class="guide-body" value="manual">
                <div class="steps">
                  {installStep("manual")}
                  {tryIt(2)}
                </div>
              </Tabs.Content>
            </Tabs>
          }
        >
          <div class="hr" />
          <div class="guide-body">
            <div class="steps">
              <Step
                number={1}
                title="Trên máy đó, chạy"
                done={connected()}
                description="Cài browse trên máy đó, mở relay cho máy khác và in ra địa chỉ kèm mã ghép nối."
              >
                <Show when={!connected()}>
                  <Command
                    text={remoteMethod().command}
                    label="Sao chép lệnh"
                    picker={
                      <MethodMenu
                        methods={remoteInstallMethods}
                        value={remoteMethod()}
                        onChange={(option) => setPickedRemoteMethod(option.id)}
                      />
                    }
                  />
                </Show>
              </Step>
              <Step
                number={2}
                title="Nhập địa chỉ và mã của máy đó"
                done={connected()}
                description={connected() ? <AgentDone relay={relay} pairedBy={pairedBy()} /> : "Mã dùng được một lần, trong vòng 10 phút."}
              >
                <Show when={!connected()}>
                  <RelayForm relay={relay} remote />
                </Show>
              </Step>
              {tryIt(3)}
            </div>
          </div>
        </Show>

        <Show when={!remote() && !list().finished}>
          <div class="hr" />
          <footer class="guide-foot">
            <span class="muted">
              Agent chạy trên máy khác?{" "}
              <button type="button" class="link" onClick={() => setWhere("remote")}>
                Kết nối tới máy đó
              </button>
            </span>
          </footer>
        </Show>

        <Show when={list().finished}>
          <div class="hr" />
          <footer class="guide-foot">
            <Button variant="neutral" size="large" onClick={() => location.assign(settingsUrl())}>
              Mở cài đặt
            </Button>
            <span class="sep" aria-hidden="true" />
            <span class="muted">
              Xong rồi. Chạy các macro đã lưu từ bảng điều khiển (chuột phải icon browse trên toolbar). Khi agent cần bạn đăng nhập, trang sẽ hiện thẻ thông báo. Nút trên thanh debug (Cancel
              hoặc OK) ngắt browse khỏi mọi tab; bấm nút browse trên tab để cho agent dùng lại.
            </span>
          </footer>
        </Show>
      </section>
    </main>
  )
}

/** One numbered step on the rail: the number turns into a check once it's done. */
function Step(props: { number: number; title: string; description?: JSX.Element; done?: boolean; children?: JSX.Element }) {
  return (
    <div class="step" data-done={props.done ? "" : undefined}>
      <div class="rail" aria-hidden="true">
        <span class="num">
          <Show when={props.done} fallback={props.number}>
            <Icon name="check" size="small" />
          </Show>
        </span>
        <span class="line" />
      </div>
      <div class="step-body">
        <div class="step-text">
          <h2 class="step-title">{props.title}</h2>
          <Show when={props.description}>
            <p class="step-desc">{props.description}</p>
          </Show>
        </div>
        {props.children}
      </div>
    </div>
  )
}

/** A command or prompt to copy: [picker ▾ | text ⧉]. */
function Command(props: { text: string; label: string; picker?: JSX.Element }) {
  const [copied, flash] = createFlash("copy", "check")
  return (
    <div class="cmd">
      <Show when={props.picker}>
        {(picker) => (
          <>
            {picker()}
            <span class="cmd-sep" />
          </>
        )}
      </Show>
      <div class="cmd-text">
        <code>{props.text}</code>
        <IconButton
          variant="ghost-muted"
          size="small"
          aria-label={props.label}
          icon={<Icon name={copied() === "check" ? "check" : "copy"} size="small" />}
          onClick={() => void navigator.clipboard.writeText(props.text).then(flash)}
        />
      </div>
    </div>
  )
}

/** The install method picker that sits on the left of a command box. */
function MethodMenu(props: { methods: InstallMethod[]; value: InstallMethod; onChange: (method: InstallMethod) => void }) {
  return (
    <Menu placement="bottom-start" gutter={4}>
      <Menu.Trigger class="cmd-menu" aria-label="Cách cài đặt">
        {props.value.label}
        <Icon name="chevron-down" size="small" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content>
          <Menu.RadioGroup
            value={props.value.id}
            onChange={(id) => {
              const picked = props.methods.find((option) => option.id === id)
              if (picked) props.onChange(picked)
            }}
          >
            <For each={props.methods}>{(method) => <Menu.RadioItem value={method.id} closeOnSelect>{method.label}</Menu.RadioItem>}</For>
          </Menu.RadioGroup>
        </Menu.Content>
      </Menu.Portal>
    </Menu>
  )
}

function Waiting(props: { children: JSX.Element }) {
  return (
    <p class="waiting" aria-live="polite">
      <span class="pulse" aria-hidden="true" />
      <span>{props.children}</span>
    </p>
  )
}

function AgentDone(props: { relay: Relay; pairedBy: "link" | "code" | undefined }) {
  const state = () => props.relay.state()
  const remote = () => (state()?.relay.remote ? state()?.relay.address : undefined)
  return (
    <>
      {props.pairedBy ? "Đã ghép nối và kết nối" : "Đã kết nối"}
      <Show when={state()?.browser}>
        {(browser) => (
          <>
            {". Trình duyệt này là "}
            <span class="kbd">{browser().id}</span>
          </>
        )}
      </Show>
      <Show when={remote()}>{(address) => <>{" trên relay tại "}<span class="kbd">{address()}</span></>}</Show>
      .
    </>
  )
}

/** Step 1 on this computer: the prompt or command that installs browse, and whatever the connection says to do next. */
function AgentStep(props: {
  relay: Relay
  step: FirstRunStep
  command: JSX.Element
  linkNote: string | undefined
  onPaired: () => void
}) {
  const here = (remote: string | undefined) => (remote ? `relay tại ${remote}` : "relay trên máy này")
  const kind = () => props.step.kind
  const remote = () => ("remote" in props.step ? props.step.remote : undefined)
  const unpacked = () => (props.step.kind === "update-extension" ? props.step.unpacked || chrome.runtime.id === unpackedExtensionId : false)
  const showInstall = () => kind() === "install" || (kind() === "pair" && !remote()) || kind() === "mismatch"

  return (
    <>
      <Show when={showInstall()}>{props.command}</Show>

      <Switch>
        <Match when={kind() === "checking"}>
          <Waiting>Đang kiểm tra…</Waiting>
        </Match>
        <Match when={kind() === "install"}>
          <Waiting>Đang chờ agent của bạn kết nối…</Waiting>
        </Match>
        <Match when={kind() === "finishing"}>
          <Waiting>Đang hoàn tất thiết lập từ terminal của bạn. Giữ lệnh install chạy nhé.</Waiting>
        </Match>
        <Match when={props.step.kind === "pair" && props.step}>
          {(pair) => (
            <>
              <Note tone="warn">
                {pair().reason === "code-rejected"
                  ? `${here(pair().remote)} không nhận mã ghép nối này: mã bị gõ sai, đã dùng rồi hoặc hết hạn.`
                  : pair().reason === "refused"
                    ? `${here(pair().remote)} đã từ chối ghép nối với trình duyệt này: trình duyệt này bị huỷ ghép nối ở đó, hoặc relay đó mới cài.`
                    : `browse tìm thấy ${here(pair().remote)}, nhưng trình duyệt này chưa ghép nối với nó.`}{" "}
                {pair().remote ? "" : "Chạy lại lệnh install: nó tự ghép nối, hoặc in ra mã để nhập bên dưới."}
              </Note>
              <CodeForm
                relay={props.relay}
                label={pair().remote ? "Chạy `browse pair` trên máy đó rồi nhập mã được in ra:" : "Hoặc nhập mã mà `browse pair` in ra:"}
                onPaired={props.onPaired}
              />
            </>
          )}
        </Match>
        <Match when={props.step.kind === "waiting" && props.step}>
          {(waiting) =>
            waiting().pairing === "code" ? (
              <Waiting>
                Đã lưu mã. Sẽ ghép nối ngay khi {here(waiting().remote)} chạy, trong vòng 10 phút kể từ <code>pair</code>.
              </Waiting>
            ) : (
              <Waiting>Đã ghép nối với {here(waiting().remote)}. Relay sẽ chạy khi agent của bạn dùng các tool của browse.</Waiting>
            )
          }
        </Match>
        <Match when={props.step.kind === "connecting" && props.step}>
          {(connecting) => <Waiting>Đang {connecting().pairing ? "ghép nối" : "kết nối"} với {here(connecting().remote)}…</Waiting>}
        </Match>
        <Match when={kind() === "update-cli"}>
          <Note tone="warn">
            Extension này mới hơn browse CLI trên máy này. Chạy lệnh này rồi khởi động lại agent của bạn. (Bật tự động
            cập nhật thì CLI tự bắt kịp trong vòng một ngày.)
          </Note>
          <Command text={props.relay.state()?.autoUpdate ? cliUpdateCommand(props.relay.state()!.autoUpdate!) : installCommand} label="Sao chép lệnh" />
        </Match>
        <Match when={kind() === "update-extension"}>
          <Show
            when={!unpacked()}
            fallback={
              <Note tone="warn">
                <Rich text={unpackedReloadHint} />
              </Note>
            }
          >
            <Note tone="warn">
              Extension này cũ hơn browse CLI trên máy này. Chrome sẽ tự cập nhật trong vài giờ; muốn cập nhật ngay thì
              mở trang tiện ích, bật Developer mode rồi bấm Update.
            </Note>
            <div class="actions">
              <Button variant="neutral" onClick={() => void chrome.tabs.create({ url: "chrome://extensions" })}>
                Mở trang tiện ích
              </Button>
            </div>
          </Show>
        </Match>
        <Match when={kind() === "mismatch"}>
          <Note tone="warn">Extension này và browse CLI trên máy này không khớp nhau. Chạy lại lệnh cài đặt, rồi bấm Kết nối lại.</Note>
          <div class="actions">
            <Button variant="neutral" icon="refresh" onClick={() => props.relay.send({ type: "agents.reconnect" })}>
              Kết nối lại
            </Button>
          </div>
        </Match>
        <Match when={kind() === "conflict"}>
          <Note tone="warn">
            browse trong trình duyệt hoặc profile khác đang giữ kết nối relay. Đóng nó ở đó (hoặc thoát hẳn trình duyệt
            đó), rồi bấm Kết nối lại.
          </Note>
          <div class="actions">
            <Button variant="neutral" icon="refresh" onClick={() => props.relay.send({ type: "agents.reconnect" })}>
              Kết nối lại
            </Button>
          </div>
        </Match>
      </Switch>

      <Show when={props.linkNote}>{(text) => <Note>{text()}</Note>}</Show>
    </>
  )
}

/** A pairing code for the relay the extension already points at. */
function CodeForm(props: { relay: Relay; label: string; onPaired: () => void }) {
  const [code, setCode] = createSignal("")
  const [pending, setPending] = createSignal(false)
  const [note, setNote] = createSignal<string>()
  props.relay.onMessage((message) => {
    if (message === undefined) return setPending(false)
    if (message.type !== "relay.result" || !pending()) return
    setPending(false)
    if (message.status === "connected") props.onPaired()
    if (message.status === "invalid-code") return setNote("Mã ghép nối chưa đúng. Nhập 8 ký tự mà `browse pair` in ra (dạng XXXX-XXXX).")
    setCode("")
    const address = message.address ?? ""
    setNote(message.status === "connecting" ? `Relay ${address.startsWith("localhost:") ? "trên máy này" : `tại ${address}`} chưa trả lời. Có phản hồi thì dòng này tự cập nhật.` : undefined)
  })
  return (
    <form
      class="code-form"
      onSubmit={(event) => {
        event.preventDefault()
        if (!code().trim()) return
        setPending(true)
        setNote(undefined)
        // connectTo treats the shown port submitted unchanged as automatic, not as a typed hint.
        props.relay.send({ type: "relay.connect", address: props.relay.state()?.relay.address ?? "", code: code() })
      }}
    >
      <p class="hint">
        <Rich text={props.label} />
      </p>
      <div class="inline-form">
        <TextInput value={code()} onInput={(event) => setCode(event.currentTarget.value)} placeholder="XXXX-XXXX" aria-label="Mã ghép nối" autocomplete="off" spellcheck={false} />
        <Button type="submit" variant="contrast" disabled={pending()}>
          {pending() ? "Đang ghép nối…" : "Ghép nối"}
        </Button>
      </div>
      <Show when={note()}>{(text) => <Note tone="warn"><Rich text={text()} /></Note>}</Show>
    </form>
  )
}

// Only remove this install-created code tab, after success, if the original first-run tab still exists in its window.
async function returnToFirstRunTab() {
  const self = await chrome.tabs.getCurrent()
  if (self?.id === undefined) return
  const firstRun = new Set(["onboarding.html?first-run", "welcome.html?first-run"].map((page) => chrome.runtime.getURL(page)))
  const original = (await chrome.tabs.query({ windowId: self.windowId })).find((tab) => tab.url !== undefined && firstRun.has(tab.url))
  if (original?.id === undefined || original.id === self.id) return
  if (self.active) await chrome.tabs.update(original.id, { active: true })
  await chrome.tabs.remove(self.id)
}

applyColorScheme()
render(() => <Onboarding />, document.getElementById("root")!)
