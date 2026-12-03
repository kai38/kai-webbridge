# Kai WebBridge tool reference

Calls below use the helper: `kwb` = `node ~/.kai-webbridge/skills/kai-webbridge/kwb.mjs`, always with `-s <session>`. Over HTTP the same call is `POST /command` with `{"action": "...", "args": {...}, "session": "..."}`.

**Targets.** Element arguments (`target`, also accepted as `selector`) take:

- `@12` — element 12 of the latest page brief (`inspect`, `navigate`, `batch`, …).
- `@e12` — ref e12 from the latest `snapshot`.
- A CSS selector such as `#email` or `button[type=submit]` (first match).

**Brief options** on `navigate`, `find_tab`, `attach_tab`, `list_tabs`, `batch`: `brief=false` skips the brief; `brief_limit=N` shows up to N elements (default 160, max 500); `brief_filter=words`; `brief_format=json` returns `page.interactive` objects instead of `page.elements` lines; `screenshot=true` (viewport JPEG) or `screenshot=full` adds a screenshot.

## Tabs and sessions

| Action | Main arg | Other args | Returns |
|---|---|---|---|
| `navigate` | `url` | `newTab`, `active`, `adopt`, `group_title`, `wait_until` (`load` default, `domcontentloaded`, `commit`), `timeout_ms` | `{success,url,title,tabId,page,loading?,timed_out?}` |
| `find_tab` | `url` (host match) | `borrow` (search all tabs), `active` (the user's current tab), `tabId` | `{…,tabId,borrowed,page}` |
| `list_browser_tabs` | — | — | `{tabs:[{tabId,url,title,active,windowId}]}` |
| `attach_tab` | `tabId` | — | `{…,borrowed:true,page}` |
| `list_tabs` | — | — | the session's tabs, plus the brief of the current one |
| `close_tab` | — | `force` (borrowed tab) | `{closed,tabId}` |
| `close_session` | — | — | `{closed,failed?}` — closes the session's own tab group |

## Observe

| Action | Main arg | Other args | Returns |
|---|---|---|---|
| `inspect` | `filter` | `limit`, `format` (`text`/`json`), `screenshot` | `{url,title,page}` |
| `read_page` | `target` (CSS, `@eN`, `@N`; a bare number is `offset`) | `offset`, `max_chars` (default 20000) | `{url,title,text,total_chars,truncated?,next_offset?}` |
| `snapshot` | `ref` (`@eN`: only that part) | `interactive`, `max_chars` (default 30000), `format=json` for a nested tree | `{url,title,tree_text,truncated?}`: an outline with `[ref=eN]`, `[level=N]`, `[checked]`, `[expanded]`… |
| `wait` | `text` | `text_gone`, `selector`, `visible`, `selector_gone`, `url`, `timeout_ms` (default 10000) | `{matched,elapsedMs}` |
| `screenshot` | `path` | `format` (`png`/`jpeg`), `quality`, `full_page`, `target` | `{path,sizeBytes,format}` |
| `save_as_pdf` | `path` | `paper_format` (`letter`,`a4`,…), `landscape`, `scale`, `print_background` | `{path,sizeBytes,pageTitle}` |
| `network` | `cmd` | `filter` (URL substring), `requestId` | `start`/`stop`; `list` → `{count,requests}`; `detail` → headers, bodies |

Page brief line format: `@N role[:type] "name" [value="…"] [checked] [expanded|collapsed] [disabled] [required] [readonly]`. Types: `textbox:email`, `textbox:password` (value shown as `••••`), `textbox:rich` (contenteditable), `button:file`.

## Act

| Action | Main arg | Other args | Notes |
|---|---|---|---|
| `batch` | `commands` | brief options | See below. |
| `click` | `target` | — | DOM click; reports `navigated`, `url`, `title` (and `loading`) when the click navigated. |
| `mouse_click` | `target` | — | Real mouse events at the element's centre, for sites that ignore DOM clicks. |
| `fill` | `target` | `value` | Replaces the value of an input, textarea, or contenteditable editor. `kwb fill @2 "text"`. |
| `select` | `target` | `value` | Option value or visible text (any case); also opens custom dropdowns and picks the option. `kwb select @5 "Germany"`. |
| `check` / `uncheck` | `target` | — | Checkbox, radio, or ARIA switch. |
| `press_key` | `key` | `target` (focused first) | `Enter`, `Tab`, `Escape`, `Backspace`, `Delete`, arrows, `Home`, `End`, `PageUp`, `PageDown`, `Space`, or one character. `kwb press_key Enter @3`. |
| `hover` | `target` | — | Moves the mouse to the element. |
| `scroll` | `target` | `direction` (`up`/`down`), `amount` (px) | With a target, scrolls it into view. |
| `upload` | `target` | `files:='["/abs/path"]'` | Paths on the user's machine. |
| `dialog` | `action` (`accept`/`dismiss`) | `prompt_text` | Required while a JavaScript alert/confirm/prompt is open. |
| `evaluate` | `code` | — | Runs in the page's own JavaScript world; returns `{type,value}`. Wrap statements in an IIFE. |
| `cdp` | `method` | `params:='{…}'` | Raw Chrome DevTools Protocol escape hatch. |

### batch syntax

Comma- or semicolon-separated `id:action[:value]`, optionally wrapped in `!…!`. `@` before ids is optional.

| Code | Long form | Value |
|---|---|---|
| `c` / `1` | `click` | — |
| `t` / `2` | `type`, `fill` | text; quote it if it contains `,` or `;` |
| `s` / `3` | `select` | option |
| `k` / `4` | `key`, `press` | key name, e.g. `Enter` |
| `h` / `5` | `hover` | — |
| `u` / `6` | `upload` | absolute path |
| `x` / `7` | `check` | — |
| `o` / `8` | `uncheck` | — |

`2:"text"` is shorthand for fill, a bare id is a click, and `1-3:x` checks 1, 2, and 3. Results come back as `executed:[{id,action,ok,error?}]`; when an action navigates, the rest is reported as `skipped`.

After each step, batch waits for the fetches (XHR, fetch, scripts) the step started, up to 3 s, and then for the DOM to settle. A later step can rely on what an earlier one loaded, and the returned brief shows the page after it reacted.

## Errors

| Code | Meaning |
|---|---|
| `extension_error` | The tool failed; the message says why and what to do. |
| `extension_not_connected` | No browser extension is connected. |
| `extension_disconnected` | The extension went away mid-command (browser closed or reloaded). |
| `timeout` | The command ran past its time limit (page busy, or a dialog is open). |
| `tab_not_owned` | Borrowed tab; see `newTab`, `adopt`, `force`. |
| `bad_request` | Malformed call: action name, args, or session. |
| `unauthorized` | A token is configured and was missing or wrong. |
| `payload_too_large` | The request body is over the limit (2 MB). |
