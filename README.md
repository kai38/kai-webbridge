# Kai WebBridge

[![CI](https://github.com/kai38/kai-webbridge/actions/workflows/ci.yml/badge.svg)](https://github.com/kai38/kai-webbridge/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/kai-webbridge.svg)](https://www.npmjs.com/package/kai-webbridge)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Open-source browser bridge for local AI agents.** Let an agent drive your real Chromium browser — your tabs, your cookies, your logins — through a small local daemon and a Manifest V3 extension.

No cloud service, no headless browser, no telemetry. The agent talks HTTP to `127.0.0.1`; the extension executes commands with `chrome.debugger`.

```
Local agent or script
  │  POST http://127.0.0.1:10087/command   {"action","args","session"}
  ▼
Kai WebBridge daemon (Node.js)  ──  sessions, output files, optional token
  │  WebSocket ws://127.0.0.1:10087/ws     hello / tool_call / tool_result
  ▼
Chrome extension (MV3)  ──  chrome.debugger → CDP → your real tab
```

## Install

Requirements: **Node.js 20+**, **a Chromium-based browser 120+** (Chrome, Edge, Brave, Opera, or Vivaldi).

### npm (recommended)

```bash
npx -y kai-webbridge setup
```

Or install the CLI globally:

```bash
npm install -g kai-webbridge
kai-webbridge setup
```

`setup` downloads nothing else: the npm package already contains the extension and skill. If you use `npx` without installing globally, prefix later commands with `npx -y kai-webbridge` (for example `npx -y kai-webbridge status`).

### From a checkout

```bash
git clone https://github.com/kai38/kai-webbridge.git
cd kai-webbridge
npm install
node bin/kai-webbridge.js setup
```

Release tarballs are also attached to every GitHub release for offline installs.

### What `setup` does

1. Copies the agent skill into detected runtimes and `~/.kai-webbridge/skills`.
2. Copies the extension to a **stable path**, `~/.kai-webbridge/extension`, so Chrome keeps the same extension ID across upgrades.
3. Starts the daemon on `127.0.0.1:10087`.
4. Prints the extension folder to load.

Flags: `--no-start` (configure only), `--no-skill` (skip agent runtimes), `--port`, `--token`, `--home`. `setup` saves `--port`, `--token`, `--host`, `--output-dir`, and `--log-level` to `config.json`, so later `start` and `restart` runs keep them.

### Load the extension (one manual step)

The browser only allows unpacked extensions to be loaded from its own UI:

1. Open the extension manager in the browser where you want the bridge:
   - Chrome: `chrome://extensions`
   - Edge: `edge://extensions`
   - Brave: `brave://extensions`
   - Opera: `opera://extensions`
   - Vivaldi: `vivaldi://extensions`
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select `~/.kai-webbridge/extension` (the exact path is printed by `setup`).

### Verify

```bash
curl -s http://127.0.0.1:10087/status
```

`extension_connected: true` means the daemon and browser are talking. `extension_browser` names the browser that holds the extension (for example Chrome 153.0.8010.36). If the CLI is installed globally, `kai-webbridge status` prints the same JSON. If the extension shows an error, open its **Options** page and confirm the WebSocket URL is `ws://127.0.0.1:10087/ws` (or the port you configured).

To update, run setup again (`npx -y kai-webbridge@latest setup`, or `npm install -g kai-webbridge && kai-webbridge setup`), then reload the extension in `chrome://extensions`.

## Try it

`setup` installs a small dependency-free helper next to the skill. It finds the daemon's port and token itself and prints compact, agent-friendly text:

```bash
KWB="node $HOME/.kai-webbridge/skills/kai-webbridge/kwb.mjs"
$KWB navigate https://example.com newTab=true group_title="Example" -s demo
# {"url":"https://example.com/","title":"Example Domain","tabId":812}
# page: 1 of 1 interactive elements
# @1 link "Learn more"
$KWB click @1 -s demo
# {"tag":"a","text":"Learn more","navigated":true,"url":"https://www.iana.org/…","title":"…"}
$KWB read_page -s demo
$KWB screenshot format=jpeg quality=70 -s demo
# {"format":"jpeg","path":"/tmp/kai-webbridge-screenshots/…jpg","sizeBytes":…}
$KWB close_session -s demo
```

The same calls over plain HTTP:

```bash
curl -s -X POST http://127.0.0.1:10087/command \
  -H 'Content-Type: application/json' \
  -d '{"action":"navigate","args":{"url":"https://example.com","newTab":true,"group_title":"Example"},"session":"demo"}'

curl -s -X POST http://127.0.0.1:10087/command \
  -H 'Content-Type: application/json' \
  -d '{"action":"click","args":{"target":"@1"},"session":"demo"}'
```

## Tools

| Category | Tools |
|---|---|
| Tabs | `navigate`, `find_tab`, `list_tabs`, `list_browser_tabs`, `attach_tab`, `close_tab`, `close_session` |
| Observe | `snapshot`, `inspect`, `read_page`, `wait` |
| Act | `click`, `mouse_click`, `fill`, `select`, `press_key`, `check`, `hover`, `batch`, `scroll`, `upload`, `dialog` |
| Run | `evaluate`, `cdp` |
| Capture | `screenshot`, `save_as_pdf`, `network` |

Full request/response reference: [docs/protocol.md](docs/protocol.md). The agent-facing contract is [skill/kai-webbridge/SKILL.md](skill/kai-webbridge/SKILL.md).

## Sessions

One task = one session, with one Chrome tab group for the tabs it opens. The `session` field goes at the **top level** of the request body:

```json
{"action":"navigate","args":{"url":"https://example.com","group_title":"Research"},"session":"research"}
```

The daemon remembers the session's current tab and injects internal `_session`, `_tabId`, and `_ownedTabIds` fields. The extension groups the tabs visibly under the group title, and `close_session` closes the whole group.

Sessions persist to `~/.kai-webbridge/sessions.json`, so they resume after a daemon restart. After a browser restart, the extension's tab-group binding and `list_tabs` re-establish the session's tabs.

To work on a page the user already has open:

```json
{"action":"find_tab","args":{"url":"https://example.com","borrow":true},"session":"research"}
```

Or inspect all open pages with `list_browser_tabs`, then `attach_tab` a `tabId`. Borrowed tabs are **not** moved into the session group and are not closed by `close_session`. `close_tab` requires `force:true` to close one; `navigate` requires `newTab:true` or `adopt:true` to reuse one.

## Page briefs and batch actions

When a page is opened, attached, or resumed, the response includes a **page brief**: the
visible interactive elements, numbered, one per line. Elements inside open shadow roots
are included; in-view elements come first.

```json
{
  "page": {
    "total": 4,
    "shown": 4,
    "elements": "@1 link \"Home\"\n@2 textbox:email \"Email\" required\n@3 textbox:password \"Password\"\n@4 button \"Sign in\""
  }
}
```

Any element tool takes `@N` as its `target`. Numbers stay valid until the page navigates
or the next `inspect`; a stale number fails with a clear error and never hits a different
element. `inspect` with `filter:"words"` finds elements beyond the first 160 without
renumbering. Briefs take no screenshot unless you pass `screenshot:true`.

Fill and click several elements in one call:

```json
{"action":"batch","args":{"commands":"2:t:\"ada@example.com\",3:t:\"secret\",4:c"},"session":"research"}
```

`batch` supports `c`/click, `t`/type, `s`/select, `k`/key, `h`/hover, `u`/upload,
`x`/check, `o`/uncheck. After each step it waits for the requests and DOM updates the step
caused, so the brief it returns shows the result (search results, a city list filled in after
a country was picked). It stops at the first failure or when the page navigates. Full syntax:
[docs/protocol.md](docs/protocol.md).

## Configuration

`~/.kai-webbridge/config.json` (all keys optional):

```json
{
  "host": "127.0.0.1",
  "port": 10087,
  "token": "optional-shared-secret",
  "commandTimeoutMs": 120000,
  "extensionWaitMs": 29000,
  "outputDir": "/tmp",
  "outputRetentionHours": 24,
  "logLevel": "info"
}
```

Screenshots the daemon names itself are deleted after `outputRetentionHours` (0 keeps
them). Files saved to a `path` you choose, and PDFs, are never deleted.

CLI flags override the file: `--host`, `--port`, `--token`, `--output-dir`, `--log-level`, `--home`.

If `token` is set, commands must send `Authorization: Bearer <token>` and the extension must be configured with the same token.

## Security, in one paragraph

The extension can read and control every tab (it needs the `debugger` permission). The daemon accepts only local connections, ignores any `/command` request that carries an `Origin` header (so web pages cannot drive it), and optionally requires a bearer token. It has no telemetry. Treat the agent exactly as you would treat a person at your keyboard. Details: [SECURITY.md](SECURITY.md) · [privacy policy](PRIVACY.md).

## Development

```bash
npm install
npm test          # unit tests
npm run test:e2e  # real Chrome + extension + daemon round trip, on a private port
```

The e2e test needs [Chrome for Testing](https://developer.chrome.com/blog/chrome-for-testing/) because Google Chrome 137+ ignores `--load-extension`:

```bash
npm run fetch-chrome
npm run test:e2e
```

See [CONTRIBUTING.md](CONTRIBUTING.md) before sending a pull request.

## Project layout

```
bin/            CLI entry
src/            daemon (config, sessions, hub, HTTP, outputs, persistence, CLI)
extension/      Manifest V3 extension (no build step)
skill/          agent skill installed by `setup` / `install-skill`
test/unit/      fast tests without a browser
test/e2e/       headless Chrome integration test
docs/           protocol reference
.github/        CI workflow
```

More: [protocol](docs/protocol.md) · [security](SECURITY.md).

## Limitations

- Top frame only: briefs, `snapshot`, `click`, `fill`, and `evaluate` do not reach into iframes (use `cdp` or navigate the frame URL). Open shadow roots are covered; closed ones are not.
- Briefs and snapshots compute roles and names in the page with a practical subset of the ARIA rules; for exact accessibility-tree data use `cdp` with `Accessibility.getFullAXTree`.
- `click`/`fill` dispatch DOM-level events, so pages that strictly require `isTrusted` may ignore them; `mouse_click` and `cdp` use real CDP input for those cases.
- One browser per daemon. A second extension connection is refused with WebSocket close code `4409`.
- No multi-agent isolation: sessions are names, not security boundaries.
- Borrowed tabs are protected: `close_tab` needs `force:true`, and `navigate` needs `newTab:true` or `adopt:true`.
- HTTP/HTTPS only; `file://` and `chrome://` navigation is refused.
- Chromium browsers block extensions from scripting their Web Store domains (`chrome.google.com/webstore`, `chromewebstore.google.com`). `navigate` can open and group those tabs, but they cannot be snapshotted, clicked, or typed into.
- Cross-platform code exists, but automated e2e is currently verified on Linux.

## Independence and trademarks

This is an independent, from-scratch implementation. It is **not affiliated with, endorsed by, or sponsored by Moonshot AI**, and it contains no code, skill text, icons, or other assets from the Kimi WebBridge product. The names "Kimi", "Kimi WebBridge", and "Chrome" are trademarks of their respective owners, used only to describe prior art or the runtime this project talks to.

## License

MIT — see [LICENSE](LICENSE). Third-party notices are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
