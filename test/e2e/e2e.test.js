import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const EXTENSION_SOURCE = path.join(ROOT, "extension");
const BIN = path.join(ROOT, "bin", "kai-webbridge.js");

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// A private port, so the test never collides with a daemon the developer runs.
const PORT = Number(process.env.KWB_E2E_PORT ?? (await freePort()));
const BASE = `http://127.0.0.1:${PORT}`;
const CACHE_CHROME = path.join(
  ROOT,
  ".cache",
  `chrome-for-testing-${process.platform === "darwin" ? (process.arch === "arm64" ? "mac-arm64" : "mac-x64") : process.platform === "win32" ? "win64" : "linux64"}`,
  process.platform === "win32" ? "chrome.exe" : "chrome",
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, { timeoutMs = 20000, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting (${last instanceof Error ? last.message : "no result"})`);
}

function pickChrome() {
  const candidates = [process.env.CHROME_BIN, CACHE_CHROME, "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean);
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    let version = "";
    try {
      version = execFileSync(candidate, ["--version"], { encoding: "utf8" }).trim();
    } catch {
      continue;
    }
    const major = Number(/(\d+)/.exec(version)?.[1] ?? 0);
    // Google Chrome 137+ ignores --load-extension; Chrome for Testing keeps it.
    if (candidate === "/usr/bin/google-chrome" || candidate === "/usr/bin/chromium") {
      if (major >= 137) continue;
    }
    return { path: candidate, version };
  }
  return null;
}

function idOf(elements, pattern) {
  const match = new RegExp(`@(\\d+) ${pattern}`).exec(elements ?? "");
  assert.ok(match, `no element matching ${pattern} in:\n${elements}`);
  return Number(match[1]);
}

async function command(action, args = {}, session = "e2e") {
  const response = await fetch(`${BASE}/command`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, args, session }),
  });
  return response.json();
}

async function ok(action, args = {}, session = "e2e") {
  const envelope = await command(action, args, session);
  assert.equal(envelope.ok, true, `${action} failed: ${JSON.stringify(envelope.error)}`);
  return envelope.data;
}

test("end-to-end: real Chrome, extension, snapshot, click, fill, screenshot, PDF", { timeout: 240000 }, async (t) => {
  const chrome = pickChrome();
  if (!chrome) {
    t.skip("Chrome for Testing not found; run `npm run fetch-chrome`");
    return;
  }
  const already = await fetch(`${BASE}/status`).then((r) => r.json()).catch(() => null);
  if (already?.running) {
    t.skip(`a daemon is already listening on ${BASE}; stop it before running e2e`);
    return;
  }

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "kwb-e2e-"));
  // Load a copy of the extension whose default daemon URL is the private port.
  const EXTENSION = path.join(tmp, "extension");
  await fsp.cp(EXTENSION_SOURCE, EXTENSION, { recursive: true });
  const settingsFile = path.join(EXTENSION, "lib", "settings.js");
  const settingsSource = await fsp.readFile(settingsFile, "utf8");
  assert.ok(settingsSource.includes("ws://127.0.0.1:10087/ws"), "settings.js default URL moved; update the e2e harness");
  await fsp.writeFile(settingsFile, settingsSource.replace("ws://127.0.0.1:10087/ws", `ws://127.0.0.1:${PORT}/ws`));
  const profile = path.join(tmp, "profile");
  const home = path.join(tmp, "home");
  const daemonLog = fs.openSync(path.join(tmp, "daemon.log"), "a");
  const chromeLog = fs.openSync(path.join(tmp, "chrome.log"), "a");

  const pageServer = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://localhost").pathname;
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (pathname === "/second.html") {
      res.end("<!doctype html><title>Second</title><h1>Second page</h1><p>network target</p>");
    } else if (pathname === "/form.html") {
      res.end('<!doctype html><title>Form</title><form action="/second.html" method="get"><label for="q">Query</label><input id="q" name="q"><button id="go" type="submit">Go</button></form>');
    } else if (pathname === "/long.html") {
      res.end(`<!doctype html><title>Long</title>${"<p>Lorem ipsum dolor sit amet. </p>".repeat(400)}<my-widget></my-widget><div id="shadow-out">none</div>
        <script>customElements.define("my-widget", class extends HTMLElement { constructor() { super();
          const root = this.attachShadow({ mode: "open" }); root.innerHTML = '<button>Shadow button</button>';
          root.querySelector("button").onclick = () => { document.getElementById("shadow-out").textContent = "clicked"; }; } });</script>`);
    } else {
      res.end(`<!doctype html><title>Kai E2E</title>
        <h1>Kai WebBridge E2E</h1>
        <label for="name">Name</label><input id="name" placeholder="Your name">
        <button id="greet" onclick="document.getElementById('out').textContent='Hello '+document.getElementById('name').value">Greet</button>
        <div id="out">waiting</div>
        <select id="size" aria-label="Size"><option value="s">Small</option><option value="m">Medium</option></select>
        <div role="combobox" aria-label="Color" tabindex="0" id="color"
          onclick="document.getElementById('menu').hidden=false">pick</div>
        <ul id="menu" role="listbox" hidden><li role="option" onclick="document.getElementById('color').textContent='green'">Green</li></ul>
        <a id="link" href="/second.html">Second page</a>`);
    }
  });
  pageServer.listen(0, "127.0.0.1");
  await new Promise((resolve) => pageServer.once("listening", resolve));
  const pagePort = pageServer.address().port;

  const daemon = spawn(process.execPath, [BIN, "serve", `--port=${PORT}`, "--log-level=error"], {
    env: { ...process.env, KAI_WEBRIDGE_HOME: home },
    stdio: ["ignore", daemonLog, daemonLog],
  });

  let browser = null;
  t.after(async () => {
    try {
      if (browser?.pid) process.kill(-browser.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
    try {
      daemon.kill("SIGTERM");
    } catch {
      /* already gone */
    }
    await new Promise((resolve) => pageServer.close(resolve));
    fs.closeSync(daemonLog);
    fs.closeSync(chromeLog);
    if (!process.env.KWB_KEEP_TMP) await fsp.rm(tmp, { recursive: true, force: true });
  });

  await waitFor(async () => (await fetch(`${BASE}/status`).then((r) => r.json())).running, { timeoutMs: 10000 });
  await fsp.mkdir(profile, { recursive: true });

  browser = spawn(
    chrome.path,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${profile}`,
      `--disable-extensions-except=${EXTENSION}`,
      `--load-extension=${EXTENSION}`,
      "about:blank",
    ],
    { detached: true, stdio: ["ignore", chromeLog, chromeLog] },
  );

  await waitFor(
    async () => {
      const status = await fetch(`${BASE}/status`).then((r) => r.json());
      return status.extension_connected === true;
    },
    { timeoutMs: 30000, intervalMs: 300 },
  );

  const initialStatus = await fetch(`${BASE}/status`).then((r) => r.json());
  assert.match(initialStatus.extension_browser?.name ?? "", /Chrome/);
  assert.ok(initialStatus.extension_browser?.version);

  const navigated = await ok("navigate", {
    url: `http://127.0.0.1:${pagePort}/`,
    newTab: true,
    group_title: "Kai E2E",
  });
  assert.ok(Number.isInteger(navigated.tabId));
  assert.equal(typeof navigated.page?.elements, "string");
  assert.equal(navigated.screenshot_path, undefined, "briefs do not take screenshots unless asked");
  idOf(navigated.page.elements, 'button "Greet"');
  idOf(navigated.page.elements, 'textbox "Name"');

  const found = await ok("find_tab", { url: "127.0.0.1" });
  assert.equal(found.tabId, navigated.tabId);

  const inspected = await ok("inspect", { screenshot: true });
  idOf(inspected.page.elements, 'button "Greet"');
  assert.ok(inspected.screenshot_path, "inspect with screenshot:true returns a screenshot");

  const inspectedJson = await ok("inspect", { format: "json" });
  assert.ok(inspectedJson.page.interactive.some((item) => item.role === "button" && item.name === "Greet"));

  const browserTabs = await ok("list_browser_tabs", {});
  assert.ok(browserTabs.tabs.some((tab) => tab.tabId === navigated.tabId));

  const borrowed = await ok("find_tab", { url: "127.0.0.1", borrow: true }, "borrow");
  assert.equal(borrowed.borrowed, true);
  assert.equal(borrowed.tabId, navigated.tabId);

  const borrowedSnapshot = await ok("snapshot", { format: "aria" }, "borrow");
  assert.match(borrowedSnapshot.tree_text, /button "Greet"/);

  const blockedClose = await command("close_tab", {}, "borrow");
  assert.equal(blockedClose.ok, false);
  assert.equal(blockedClose.error.code, "tab_not_owned");

  const blockedNavigate = await command("navigate", { url: `http://127.0.0.1:${pagePort}/second.html` }, "borrow");
  assert.equal(blockedNavigate.ok, false);
  assert.equal(blockedNavigate.error.code, "tab_not_owned");

  const released = await ok("close_session", {}, "borrow");
  assert.equal(released.closed, 0);

  const attached = await ok("attach_tab", { tabId: navigated.tabId }, "attach");
  assert.equal(attached.borrowed, true);
  await ok("close_session", {}, "attach");

  const fresh = await ok("inspect", {});
  const nameField = idOf(fresh.page.elements, 'textbox "Name"');
  const greetButton = idOf(fresh.page.elements, 'button "Greet"');
  const batch = await ok("batch", { commands: `!${nameField}:t:"Kai",${greetButton}:c!` });
  assert.equal(batch.success, true);
  assert.equal(batch.executed.length, 2);
  assert.equal(typeof batch.page?.elements, "string");
  const batchOut = await ok("evaluate", { code: "document.getElementById('out').textContent" });
  assert.equal(batchOut.value, "Hello Kai");

  const sizeField = idOf(fresh.page.elements, 'combobox "Size"');
  const selected = await ok("select", { target: `@${sizeField}`, value: "medium" });
  assert.deepEqual([selected.mode, selected.value], ["select", "m"], "native select matches option text, any case");
  const custom = await ok("select", { target: "#color", value: "Green" });
  assert.equal(custom.mode, "aria");
  const colorOut = await ok("evaluate", { code: "document.getElementById('color').textContent" });
  assert.equal(colorOut.value, "green");

  await ok("fill", { target: `@${nameField}`, value: "Ada" });
  await ok("click", { target: `@${greetButton}` });
  const idOut = await ok("evaluate", { code: "document.getElementById('out').textContent" });
  assert.equal(idOut.value, "Hello Ada");
  const region = await ok("read_page", { target: "#out" });
  assert.equal(region.text, "Hello Ada", "read_page can read one element");

  const snapshot = await ok("snapshot", { format: "aria" });
  assert.match(snapshot.tree_text, /button "Greet"/);
  assert.match(snapshot.tree_text, /textbox "Name"/);
  const buttonRef = /button "Greet" \[ref=(e\d+)\]/.exec(snapshot.tree_text)?.[1];
  const inputRef = /textbox "Name"(?: value="[^"]*")? \[ref=(e\d+)\]/.exec(snapshot.tree_text)?.[1];
  assert.ok(buttonRef && inputRef, "snapshot should expose refs");

  await ok("fill", { selector: `@${inputRef}`, value: "Kai" });
  await ok("click", { selector: `@${buttonRef}` });
  const out = await ok("evaluate", { code: "document.getElementById('out').textContent" });
  assert.equal(out.value, "Hello Kai");

  await ok("evaluate", {
    code: "(()=>{const d=document.createElement('div');d.id='ce';d.contentEditable='true';document.body.appendChild(d);return true})()",
  });
  const ce = await ok("fill", { selector: "#ce", value: "rich text" });
  assert.equal(ce.mode, "contenteditable");
  const ceText = await ok("evaluate", { code: "document.getElementById('ce').textContent" });
  assert.equal(ceText.value, "rich text");

  // The session's tab is in the background; the capture must not hang.
  const shot = await ok("screenshot", { format: "jpeg", quality: 60 });
  assert.ok(fs.statSync(shot.path).size > 1000);
  assert.match(shot.path, /kai-webbridge-screenshots/);

  const elementShot = await ok("screenshot", { format: "png", selector: `@${buttonRef}` });
  assert.ok(fs.statSync(elementShot.path).size > 200);

  const interactive = await ok("snapshot", { format: "aria", interactive: true });
  assert.match(interactive.tree_text, /button "Greet"/);
  assert.doesNotMatch(interactive.tree_text, /text: Kai WebBridge E2E/);

  const jsonTree = await ok("snapshot", { format: "json" });
  assert.ok(Array.isArray(jsonTree.tree) && jsonTree.tree.length > 0);
  assert.ok(jsonTree.tree.some((node) => node.role === "button" && node.name === "Greet" && node.ref === `@${buttonRef}`));
  const again = await ok("snapshot", {});
  assert.match(again.tree_text, new RegExp(`button "Greet" \\[ref=${buttonRef}\\]`), "refs are stable across snapshots");
  const scoped = await ok("snapshot", { ref: `@${buttonRef}` });
  assert.equal(scoped.tree_text, `- button "Greet" [ref=${buttonRef}]`);
  const badRef = await command("click", { target: "@e999" });
  assert.match(badRef.error.message, /unknown ref e999/);

  const pdf = await ok("save_as_pdf", { paper_format: "a4" });
  const pdfBytes = await fsp.readFile(pdf.path);
  assert.equal(pdfBytes.subarray(0, 4).toString(), "%PDF");

  const linkId = idOf((await ok("inspect", {})).page.elements, 'link "Second page"');
  const followed = await ok("click", { target: `@${linkId}` });
  assert.equal(followed.navigated, true, "a click that navigates reports it");
  assert.match(followed.url, /second\.html$/);
  const stale = await command("click", { target: `@${greetButton}` });
  assert.equal(stale.ok, false);
  assert.match(stale.error.message, /inspect/);

  const long = await ok("navigate", { url: `http://127.0.0.1:${pagePort}/long.html` });
  const shadowButton = idOf(long.page.elements, 'button "Shadow button"');
  await ok("click", { target: `@${shadowButton}` });
  const shadowOut = await ok("evaluate", { code: "document.getElementById('shadow-out').textContent" });
  assert.equal(shadowOut.value, "clicked");
  const firstPage = await ok("read_page", { max_chars: 1000 });
  assert.equal(firstPage.truncated, true);
  assert.equal(firstPage.next_offset, 1000);
  const secondPage = await ok("read_page", { max_chars: 1000, offset: firstPage.next_offset });
  assert.equal(secondPage.offset, 1000);
  assert.ok(secondPage.text.length > 0);

  await ok("navigate", { url: `http://127.0.0.1:${pagePort}/` });
  await ok("network", { cmd: "start" });
  await ok("navigate", { url: `http://127.0.0.1:${pagePort}/second.html` });
  const list = await ok("network", { cmd: "list", filter: "second" });
  assert.ok(list.count >= 1, "network capture should see the second page request");
  const detail = await ok("network", { cmd: "detail", requestId: list.requests[0].requestId });
  assert.match(detail.body ?? "", /Second page/);

  const page = await ok("read_page", { max_chars: 5000 });
  assert.match(page.text, /Second page/);

  await ok("evaluate", {
    code: "(()=>{const i=document.createElement('input');i.type='file';i.id='file';document.body.appendChild(i);return true})()",
  });
  const uploadPath = path.join(tmp, "upload.txt");
  await fsp.writeFile(uploadPath, "hello upload\n");
  const uploaded = await ok("upload", { selector: "#file", files: [uploadPath] });
  assert.equal(uploaded.fileCount, 1);
  const uploadedName = await ok("evaluate", { code: "document.getElementById('file').files[0].name" });
  assert.equal(uploadedName.value, "upload.txt");

  await ok("evaluate", {
    code: "(()=>{const b=document.createElement('button');b.id='alert';b.textContent='Alert';b.onclick=()=>alert('hi');document.body.appendChild(b);return true})()",
  });
  const blocked = await command("click", { selector: "#alert" });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error.message, /dialog/i);
  await ok("dialog", { action: "accept" });

  await ok("navigate", { url: `http://127.0.0.1:${pagePort}/form.html` });
  await ok("fill", { selector: "#q", value: "hello" });
  const submitted = await ok("press_key", { target: "#q", key: "Enter" });
  assert.equal(submitted.navigated, true, "Enter submits a focused form field");
  const submittedUrl = await ok("evaluate", { code: "location.pathname" });
  assert.match(submittedUrl.value, /\/second\.html$/);

  const closed = await ok("close_session", {});
  assert.ok(closed.closed >= 1);
  const remaining = await ok("list_tabs", {});
  assert.equal(remaining.tabs.length, 0);

  const status = await fetch(`${BASE}/status`).then((r) => r.json());
  assert.equal(status.extension_connected, true);
  assert.match(status.extension_browser?.name ?? "", /Chrome/);
});
