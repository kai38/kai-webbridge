# Protocol

Two protocols live side by side:

- **Agent → daemon:** HTTP+JSON on `127.0.0.1:10087` (the public contract).
- **Daemon ↔ extension:** WebSocket JSON on the same port (internal; may change).

## HTTP

### `GET /status`

Read-only, no auth required. Example:

```json
{
  "service": "kai-webbridge",
  "running": true,
  "version": "0.1.0",
  "protocol": 1,
  "host": "127.0.0.1",
  "port": 10087,
  "pid": 12345,
  "uptime_seconds": 42,
  "extension_connected": true,
  "extension_version": "0.1.0",
  "extension_id": "jnpmdcbhngphmloogomhigkkmgebjacd",
  "extension_browser": {
    "name": "Chrome",
    "version": "153.0.8010.36",
    "platform": "linux",
    "arch": "x64",
    "engine": "chromium",
    "headless": false
  },
  "extension_connected_at": "2026-11-03T16:00:00.000Z",
  "sessions": [
    {"name": "research", "tabs": 3, "current_tab": 123456, "borrowed": false,
     "updated_at": "2026-11-03T16:01:00.000Z"}
  ],
  "output_dir": "/tmp",
  "token_required": false
}
```

### `GET /health`

`{"ok":true,"service":"kai-webbridge","version":"0.1.0"}`.

### `POST /command`

Request body:

```json
{"action": "navigate", "args": {"url": "https://example.com"}, "session": "task-1"}
```

- `action` (required): tool name; `tool` is accepted as an alias.
- `args` (optional, default `{}`): tool arguments.
- `session` (optional, default `"default"`): 1–80 printable characters. Put it at the
  top level, not inside `args`.
- `timeout_ms` (optional): 1000–300000; overrides the daemon command timeout.

Headers:

- `Content-Type: application/json`
- **No `Origin` header.** If present, the daemon returns `200` with an empty body and
  does not execute anything. Browsers always attach `Origin` to cross-origin requests;
  local tools do not. This is the CSRF defense.
- If a token is configured: `Authorization: Bearer <token>`.

Success:

```json
{"ok": true, "data": { ... }}
```

Failure:

```json
{"ok": false, "error": {"code": "extension_error", "message": "navigate: url is required"}}
```

Error codes:

| Code | Meaning |
|---|---|
| `bad_request` | Invalid JSON/body/action/session/timeout. |
| `unauthorized` | Token missing or wrong. |
| `method_not_allowed` | Wrong HTTP method. |
| `not_found` | Unknown route. |
| `payload_too_large` | Body over the configured limit (2 MB default). |
| `extension_not_connected` | No extension attached within the wait window. |
| `extension_disconnected` | Extension dropped mid-request. |
| `extension_error` | The tool failed; message is tool-specific. |
| `timeout` | The tool exceeded the command timeout. |
| `output_error` | Screenshot/PDF decoding or writing failed. |
| `tab_not_owned` | The current tab was borrowed; pass `force:true` to close, or `newTab:true`/`adopt:true` to navigate. |

## Tools

Single-tab tools use the session's current tab unless the daemon passes `_tabId`.
All arguments below are inside `args`.

| Action | Arguments | Result |
|---|---|---|
| `navigate` | `url`, `newTab?`, `active?`, `adopt?`, `group_title?`, `wait_until?` (`load`/`domcontentloaded`/`commit`), `timeout_ms?`, brief options | `{success,url,title,tabId,page?,loading?,timed_out?,debugger_attached?}` |
| `find_tab` | `url?`, `active?`, `borrow?`, `tabId?`, brief options | `{success,url,title,tabId,borrowed,page?}` |
| `list_browser_tabs` | — | `{success,tabs:[{tabId,url,title,active,windowId}]}` |
| `attach_tab` | `tabId`, brief options | `{success,tabId,url,title,borrowed,page?}` |
| `list_tabs` | brief options | `{success,tabs:[{tabId,url,title,active,groupTitle,borrowed}],page?}` |
| `close_tab` | `force?` | `{success,closed,tabId}` |
| `close_session` | — | `{success,closed,failed?}` |
| `inspect` | `filter?`, `limit?` (default 160, max 500), `format?` (`text`/`json`), `screenshot?` (`true`/`"full"`) | `{url,title,page,screenshot_path?}` |
| `snapshot` | `format?` (`aria` default, `json`), `max_chars?` (default 30000), `interactive?`, `ref?` (`@eN`: only that element) | `{url,title,tree_text?,tree?,ref_policy,truncated?}` |
| `read_page` | `target?` (read one element), `max_chars?` (default 20000, 500–200000), `offset?` | `{url,title,text,total_chars,offset?,truncated?,next_offset?}` |
| `batch` | `commands`, brief options | `{success,executed,url,title,navigated?,loading?,timed_out?,page?}` |
| `click` | `target` | `{success,tag,text,navigated?,url?,title?,timed_out?}` |
| `mouse_click` | `target` | `{success,tag,x,y,navigated?,url?,title?}` |
| `fill` | `target`, `value` | `{success,tag,mode}` (`value` or `contenteditable`) |
| `select` | `target`, `value` | `{success,mode,value}` |
| `press_key` | `key`, `target?` | `{success,key,navigated?,url?,title?}` |
| `check` / `uncheck` | `target` | `{success,checked}` |
| `hover` | `target` | `{success,x,y}` |
| `scroll` | `target?` (scroll into view), or `direction?` (`up`/`down`) and `amount?` | `{success,x,y,height,viewport}` |
| `upload` | `target`, `files` | `{success,fileCount}` |
| `dialog` | `action` (`accept`/`dismiss`), `prompt_text?` | `{success,action}` |
| `wait` | one or more of `text`, `text_gone`, `selector` (+`visible`), `selector_gone`, `url`; `timeout_ms?` (default 10000, 200–120000) | `{matched,elapsedMs}` |
| `evaluate` | `code` | `{type,value}` |
| `cdp` | `method`, `params?` | Raw CDP result |
| `screenshot` | `format?`, `quality?`, `target?`, `path?`, `full_page?` | `{format,path,sizeBytes,mimeType}` |
| `save_as_pdf` | `paper_format?`, `landscape?`, `scale?`, `print_background?`, `path?` | `{path,sizeBytes,mimeType,pageTitle}` |
| `network` | `cmd` (`start`/`stop`/`list`/`detail`), `filter?`, `requestId?` | `{count,requests}` / request detail |

**Brief options** (`navigate`, `find_tab`, `attach_tab`, `list_tabs`, `batch`):
`brief:false` skips the page brief; `brief_limit`, `brief_filter`, and `brief_format`
behave like `inspect`'s `limit`, `filter`, and `format`; `screenshot:true` adds a
viewport JPEG and `screenshot:"full"` a full-page PNG.

**Targets.** `target` (alias `selector`) may be:

- `@12` — element 12 of the tab's latest page brief.
- `@e12` — a ref from the latest `snapshot`.
- A CSS selector — `#name`, `button[type=submit]`, etc. (first match).

**Loading.** `wait_until:"load"` (the default) waits for the load event, but no longer
than 3 s after DOMContentLoaded: slow images, ads, and trackers often hold the load
event back while the content is already there. The result then carries `loading:true`.

**Navigation reporting.** `click`, `mouse_click`, `press_key`, and `batch` watch for a
main-frame navigation the action requests or starts (same-page anchors and new-tab
links do not count). When one happens they wait for the new page as above (up to 15 s)
and add `navigated:true` with the new `url` and `title` (`loading:true` or
`timed_out:true` when it did not finish loading).

**Batch settling.** While a batch runs, the extension enables network events for the
tab and observes DOM mutations in its isolated world. After each step it waits for the
XHR, fetch, and script requests the step started (up to 3 s), then until the DOM has
been quiet for 50 ms (up to 0.5 s, or 1 s after the last step). Network events are
switched off again afterwards unless a `network` capture is running.

**Isolation.** Briefs, `read_page`, `wait`, and CSS lookups run in an isolated JavaScript
world, so page scripts cannot see or patch them. `evaluate` runs in the page's own world.

### Examples

Navigate and label the tab group:

```bash
curl -s -X POST http://127.0.0.1:10087/command \
  -H 'Content-Type: application/json' \
  -d '{"action":"navigate","args":{"url":"https://example.com","newTab":true,"group_title":"Example"},"session":"demo"}'
```

Find elements on a long page, then click one:

```bash
curl -s -X POST http://127.0.0.1:10087/command \
  -H 'Content-Type: application/json' \
  -d '{"action":"inspect","args":{"filter":"checkout"},"session":"demo"}'
curl -s -X POST http://127.0.0.1:10087/command \
  -H 'Content-Type: application/json' \
  -d '{"action":"click","args":{"target":"@42"},"session":"demo"}'
```

Screenshot to an explicit path:

```bash
curl -s -X POST http://127.0.0.1:10087/command \
  -H 'Content-Type: application/json' \
  -d '{"action":"screenshot","args":{"format":"jpeg","quality":60,"path":"/tmp/page.jpg"},"session":"demo"}'
```

Network capture:

```bash
# start before navigating
... -d '{"action":"network","args":{"cmd":"start"},"session":"demo"}'
... -d '{"action":"navigate","args":{"url":"https://example.com"},"session":"demo"}'
... -d '{"action":"network","args":{"cmd":"list","filter":"example"},"session":"demo"}'
... -d '{"action":"network","args":{"cmd":"detail","requestId":"<id>"},"session":"demo"}'
# stop releases the response bodies
... -d '{"action":"network","args":{"cmd":"stop"},"session":"demo"}'
```

## Snapshots

`snapshot` returns an outline of the page in document order, one item per line:

```
- banner [ref=e2]
  - navigation "Site" [ref=e3]
    - button "Main menu" [collapsed] [ref=e4]
- main [ref=e23]
  - heading "Prices" [level=1] [ref=e24]
  - text: Updated daily.
  - textbox:email "Email" value="a@b.c" [required] [ref=e25]
  - table "Plans" [ref=e26]
    - row: Plan | Price | Seats
    - row
      - link "Basic" [ref=e27]
      - text: $10
```

- Landmarks (`banner`, `navigation`, `main`, `complementary`, `contentinfo`, `search`,
  `form`, `region`, `dialog`), data tables, and rows nest their contents; named groups and
  lists do too. Layout tables, unnamed wrappers, and empty containers are left out.
- Controls and headings print their name; the text inside them is not repeated. A row
  of plain cells is one `row:` line with cells separated by `|`. Text lines are cut at
  200 characters (`read_page` has the full text).
- States: `[level=N]`, `[checked]`, `[expanded]`/`[collapsed]`, `[disabled]`,
  `[required]`, `[readonly]`, and `value="…"` (passwords masked).
- Hidden content (`display:none`, `visibility:hidden`, `aria-hidden`, closed `<details>`)
  is skipped. Open shadow roots are included; iframes are listed but not entered.
- `[ref=eN]` marks controls, headings, images, and landmarks. Use `@eN` as a target, or
  as `ref` for a snapshot of just that part. A ref stays the same for the same element
  across snapshots of a document (`ref_policy: "stable-node"`) and is gone after a
  navigation.
- `interactive:true` lists only the controls. `format:"json"` returns the same items as a
  nested `tree` of `{role,name?,…,ref?,children?}` (up to 3000 items).
- The outline is computed in the page (isolated world) from the DOM, with the same role
  and name rules as the page brief.

## Page briefs and batch actions

Page-changing actions (`navigate`, `find_tab`, `attach_tab`, `batch`, and `list_tabs`
when a current tab exists) return a page brief:

```json
{
  "page": {
    "total": 453,
    "shown": 160,
    "elements": "@1 link \"Home\"\n@2 textbox:email \"Email\" value=\"a@b.c\" required\n@3 button \"Sign in\"\n…",
    "truncated": true,
    "note": "showing 160 of 453 (in-view first). Call inspect with filter:\"words\" to find others, or limit:N."
  }
}
```

Each line is `@N role[:type] "name"` followed by any of `value="…"`, `checked`,
`expanded`/`collapsed`, `disabled`, `required`, `readonly`. Types include `email`,
`password` (values are masked), `rich` (contenteditable), and `file`. With
`format:"json"` (or `brief_format:"json"`), `page.interactive` holds objects
`{id,role,type?,name,value?,checked?,…}` instead.

- Numbering covers up to 2000 visible elements, including those in open shadow roots.
  A page with more reports `more:true`, and `total` (2000) is then a lower bound.
  The listing shows in-view elements first, then form controls, then links.
- `filter` keeps elements whose name, role, type, or value contain every word, and does
  not renumber.
- The extension holds the numbered elements as live references. Nothing is written to
  the page's DOM.
- Numbers stay valid until the main frame navigates or the next brief for that tab. A
  number from an older brief fails with `@N is not from a current page brief…`; a
  removed element fails with `@N is no longer available…`. A number is never silently
  re-pointed at a different element.
- No screenshot is taken unless requested. Screenshots of background tabs briefly
  activate the tab and restore the previously active tab.

`batch` accepts compact commands:

```json
{"action":"batch","args":{"commands":"1:c,2:t:\"Kai\",3:s:\"US\",4:k:Enter"}}
```

- `c`/`1` click, `t`/`2` fill, `s`/`3` select, `k`/`4` press, `h`/`5` hover,
  `u`/`6` upload, `x`/`7` check, `o`/`8` uncheck.
- Separate commands with `,` or `;`. An optional `!…!` wrapper and `@` before ids are
  accepted. Quote values that contain separators.
- `2:"text"` is shorthand for fill; a bare id or `1:3` without a value is a click.
- Ranges are allowed: `1-3:x`.
- `commands` may also be an array of `{id,action,value?}` objects.
- Ids refer to the tab's latest brief. `batch` refuses to run when the tab has none.
- Each step waits for the requests and DOM updates it causes (see *Batch settling*), so a
  step can use what the previous one loaded (a country select filling a city list).
- Actions run in order and stop at the first error. If an action navigates, the
  remaining ones are reported as `skipped` and the batch waits for the new page.
  The result carries `executed:[{id,action,ok,error?}]` and a fresh brief.

## Session persistence

Session state is written to `~/.kai-webbridge/sessions.json` (mode 0600) on every
state change, with a short debounce and atomic rename. On daemon startup the file is
loaded before the HTTP server listens, so `current`/`owned` tab IDs survive a daemon
restart. If the browser also restarted, tab IDs are stale; the extension's tab-group
binding is the fallback, and `list_tabs` reconciles the session.

Only names, tab IDs, borrowed state, and timestamps are stored. Page content, URLs, and
titles are not persisted.

## Session enrichment

Before forwarding, the daemon adds these fields to `args`:

| Field | Meaning |
|---|---|
| `_session` | Session name. |
| `_tabId` | The session's current tab, when known. |
| `_ownedTabIds` | Tabs this session created, used by close/list. |

These are internal. The daemon strips any `_`-prefixed keys supplied by an agent before
adding its own, so callers cannot target arbitrary tabs.

## WebSocket (daemon ↔ extension)

URL: `ws://127.0.0.1:10087/ws?client=<uuid>&token=<token>`

The daemon accepts one extension at a time. A second connection is closed with code
`4409` ("another browser is already connected"). A connection that does not complete
the handshake within 5 s is closed with `4408`. Upgrades with an `Origin` header other
than `chrome-extension://<id>` are rejected with HTTP 403, so a web page cannot take
the extension slot.

### Handshake

```json
// extension → daemon
{"type":"hello","payload":{
  "extensionVersion":"0.1.5",
  "protocol":1,
  "client":"kai-webbridge",
  "extensionId":"jnpmdcbhngphmloogomhigkkmgebjacd",
  "browserEpoch":"2b7c1e9a-4d38-4f5e-9a61-0c3d2f7b8e11",
  "browser":{"name":"Chrome","version":"153.0.8010.36","platform":"linux","arch":"x64","engine":"chromium"}
}}

// daemon → extension
{"type":"hello_ack","payload":{"daemonVersion":"0.1.5","protocol":1}}
```

A hello without `protocol: 1` and `client: "kai-webbridge"` is rejected with close code
`4400`. The `browser` block is optional; when it is absent the daemon derives the
browser from the WebSocket handshake `User-Agent`. This keeps other browser extensions and other WebBridge implementations from
attaching to this daemon.

`browserEpoch` is optional. It changes when the browser starts a fresh session, so
the daemon clears persisted tab IDs instead of targeting a tab whose ID Chrome reused.

### Work

```json
{"type":"tool_call","requestId":"req-1","payload":{"name":"snapshot","args":{"_session":"demo"}}}
{"type":"tool_result","requestId":"req-1","payload":{"data":{...}}}
{"type":"tool_result","requestId":"req-1","payload":{"error":"..."}}
```

### Liveness

- Daemon and extension each send `{"type":"ping"}` every 20 s; the other side replies `{"type":"pong"}`. This keeps the MV3 service worker inside its 30 s idle window.
- Daemon also sends WebSocket-level pings; a client that stops answering is terminated
  after 90 s.
- Extension reconnects with backoff (0.5 s, 1 s, 2 s, 3 s, then every 5 s) while its service worker runs, and via a 30 s Chrome alarm after it sleeps.

### Events

```json
{"type":"event","event":"tab_closed","payload":{"tabId":123}}
```

Used to prune closed tabs from daemon sessions.

## Versioning

- `protocol: 1` is the internal extension protocol.
- The HTTP agent contract is versioned by the tool set and documented here.
- Daemon and extension versions are exposed in `/status`; the options page shows a
  protocol mismatch as an error instead of silently misbehaving.
