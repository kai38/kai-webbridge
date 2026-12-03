import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { WebSocket } from "ws";
import { Daemon } from "../../src/daemon.js";
import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/util.js";
import { daemonTarget, main, parseArgv, parseHttpResponse, render } from "../../skill/kai-webbridge/kwb.mjs";

test("bare values fill each action's main argument", () => {
  assert.deepEqual(parseArgv(["navigate", "https://example.com", "newTab=true", "-s", "task"]), {
    action: "navigate",
    args: { url: "https://example.com", newTab: true },
    options: { session: "task", raw: false, timeoutMs: undefined },
  });
  assert.deepEqual(parseArgv(["fill", "@3", "Ada Lovelace"]).args, { target: "@3", value: "Ada Lovelace" });
  assert.deepEqual(parseArgv(["batch", '2:t:"x",1:c']).args, { commands: '2:t:"x",1:c' });
  assert.deepEqual(parseArgv(["attach_tab", "77"]).args, { tabId: 77 });
  assert.deepEqual(parseArgv(["read_page", "20000"]).args, { offset: 20000 });
  assert.deepEqual(parseArgv(["read_page", "#content table"]).args, { target: "#content table" });
});

test("values keep text where text is expected and parse JSON with :=", () => {
  const { args } = parseArgv([
    "wait",
    "text=2024",
    "timeout_ms=5000",
    "visible=true",
    'files:=["/tmp/a.txt"]',
    "value=false",
  ]);
  assert.deepEqual(args, { text: "2024", timeout_ms: 5000, visible: true, files: ["/tmp/a.txt"], value: "false" });
  assert.equal(parseArgv(["inspect"], { KWB_SESSION: "env-session" }).options.session, "env-session");
  assert.throws(() => parseArgv(["click", "@1", "@2", "@3"]), /unexpected argument/);
});

test("render prints the element list and long text raw", () => {
  const out = render({
    success: true,
    url: "https://example.com/",
    page: { total: 2, shown: 2, elements: '@1 link "Home"\n@2 button "Go"' },
  });
  assert.equal(out, '{"url":"https://example.com/"}\npage: 2 of 2 interactive elements\n@1 link "Home"\n@2 button "Go"');
  const long = render({ url: "u", page: { total: 400, shown: 160, truncated: true, note: "…", elements: "@1 link" } });
  assert.equal(long, '{"url":"u"}\npage: 160 of 400 interactive elements, in view first (inspect <words> finds the others)\n@1 link');
  assert.equal(render({ success: false, executed: [] }), '{"success":false,"executed":[]}');
  const text = render({ url: "u", text: "line one\nline two", total_chars: 17 });
  assert.equal(text, '{"url":"u","total_chars":17,"text":"<17 chars below>"}\nline one\nline two');
});

test("daemonTarget reads the address file and config token", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "kwb-helper-home-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.writeFile(path.join(home, "daemon.addr"), "127.0.0.1:12345\n");
  await fs.writeFile(path.join(home, "config.json"), JSON.stringify({ token: "tok" }));
  assert.deepEqual(daemonTarget({ KAI_WEBRIDGE_HOME: home }), { base: "http://127.0.0.1:12345", token: "tok" });
  assert.deepEqual(daemonTarget({ KAI_WEBRIDGE_HOME: home, KWB_URL: "http://127.0.0.1:9/", KWB_TOKEN: "x" }), {
    base: "http://127.0.0.1:9",
    token: "x",
  });
});

function collector() {
  const chunks = [];
  return { write: (chunk) => chunks.push(String(chunk)), text: () => chunks.join("") };
}

test("the helper drives a daemon end to end and reports errors with exit codes", async (t) => {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), "kwb-helper-"));
  const config = loadConfig({
    host: "127.0.0.1",
    port: 0,
    commandTimeoutMs: 1500,
    extensionWaitMs: 0,
    outputDir,
    token: "sekret",
    logLevel: "silent",
  });
  const daemon = new Daemon(config, { logger: createLogger("silent") });
  await daemon.start();
  t.after(() => daemon.stop());
  const base = `http://127.0.0.1:${daemon.port}`;
  const env = { KWB_URL: base, KWB_TOKEN: "sekret", KAI_WEBRIDGE_HOME: outputDir };

  const ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws?token=sekret`);
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "hello", payload: { extensionVersion: "test", protocol: 1, client: "kai-webbridge" } }));
  await once(ws, "message");
  const seen = [];
  ws.on("message", (raw) => {
    const message = JSON.parse(raw.toString());
    if (message.type !== "tool_call") return;
    seen.push(message.payload);
    const reply =
      message.payload.name === "click"
        ? { error: "click: @9 does not exist" }
        : message.payload.name === "batch"
          ? { data: { success: false, executed: [{ id: 2, action: "fill", ok: false, error: "not a text field" }] } }
          : { data: { success: true, url: "https://example.com/", tabId: 7, page: { total: 1, shown: 1, elements: '@1 link "More"' } } };
    ws.send(JSON.stringify({ type: "tool_result", requestId: message.requestId, payload: reply }));
  });

  const ok = collector();
  assert.equal(await main(["navigate", "https://example.com", "-s", "helper"], env, ok), 0);
  assert.equal(ok.text(), '{"url":"https://example.com/","tabId":7}\npage: 1 of 1 interactive elements\n@1 link "More"\n');
  assert.equal(seen[0].args.url, "https://example.com");
  assert.equal(seen[0].args._session, "helper");

  const failed = collector();
  assert.equal(await main(["click", "@9", "-s", "helper"], env, failed), 1);
  assert.equal(failed.text(), "error extension_error: click: @9 does not exist\n");

  const stopped = collector();
  assert.equal(await main(["batch", '2:t:"x"', "-s", "helper"], env, stopped), 1, "a batch that stopped early exits 1");
  assert.match(stopped.text(), /"ok":false,"error":"not a text field"/);

  const status = collector();
  assert.equal(await main(["status"], env, status), 0);
  assert.match(status.text(), /^daemon v\S+ on 127\.0\.0\.1:\d+ · extension connected \([^)]+\) · sessions: helper\(1 tab\)\n$/);

  const unreachable = collector();
  assert.equal(await main(["inspect"], { KWB_URL: "http://127.0.0.1:9" }, unreachable), 2);
  assert.match(unreachable.text(), /^error daemon_unreachable: cannot reach http:\/\/127\.0\.0\.1:9/);
  ws.close();
});

test("the raw HTTP parser handles content-length and chunked bodies", () => {
  const plain = parseHttpResponse(Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 11\r\nX: y\r\n\r\n{"ok":true}extra'));
  assert.deepEqual([plain.status, plain.text, plain.headers.x], [200, '{"ok":true}', "y"]);
  const chunked = parseHttpResponse(
    Buffer.from("HTTP/1.1 413 Payload Too Large\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n6\r\n:\"é\"}\r\n0\r\n\r\n"),
  );
  assert.equal(chunked.status, 413);
  assert.deepEqual(JSON.parse(chunked.text), { a: "é" });
  assert.throws(() => parseHttpResponse(Buffer.from("garbage")), /incomplete/);
});
