#!/usr/bin/env node
// Kai WebBridge command helper for agents. No dependencies; Node 18+.
//
//   node kwb.mjs <action> [main-arg] [key=value ...] [key:=<json> ...] [-s session]
//   node kwb.mjs status
//
// Examples:
//   node kwb.mjs navigate https://example.com newTab=true group_title="Research" -s research
//   node kwb.mjs batch '2:t:"Ada Lovelace",5:c' -s research
//   node kwb.mjs click @7 -s research
//   node kwb.mjs upload @3 files:='["/tmp/report.pdf"]' -s research
//
// Output is plain text: a one-line JSON summary, then any element list, tree,
// or page text printed raw. Errors print "error <code>: <message>" and exit 1;
// a result with success:false (a batch that stopped early) also exits 1.
// Options: --raw (print the JSON envelope), --timeout <ms>, --json '<args object>'.
// Environment: KWB_SESSION, KWB_URL (http://host:port), KWB_TOKEN.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Which argument a bare value after the action fills in.
const MAIN_ARG = {
  navigate: "url",
  find_tab: "url",
  attach_tab: "tabId",
  inspect: "filter",
  batch: "commands",
  click: "target",
  mouse_click: "target",
  hover: "target",
  check: "target",
  uncheck: "target",
  fill: "target",
  select: "target",
  upload: "target",
  press_key: "key",
  scroll: "target",
  evaluate: "code",
  wait: "text",
  snapshot: "ref",
  dialog: "action",
  network: "cmd",
  cdp: "method",
  screenshot: "path",
  save_as_pdf: "path",
  read_page: "target", // a bare number is the offset instead
};
// A second bare value: `fill @3 "text"`, `select @4 "Option"`, `press_key Enter @2`.
const SECOND_ARG = { fill: "value", select: "value", press_key: "target", network: "requestId" };

const NUMBER_KEYS = new Set([
  "tabId",
  "max_chars",
  "offset",
  "limit",
  "brief_limit",
  "timeout_ms",
  "quality",
  "amount",
  "scale",
]);
const TEXT_KEYS = new Set([
  "url",
  "text",
  "text_gone",
  "value",
  "code",
  "commands",
  "selector",
  "selector_gone",
  "target",
  "filter",
  "brief_filter",
  "key",
  "path",
  "group_title",
  "prompt_text",
  "method",
  "requestId",
  "ref",
]);

function usage() {
  return "usage: node kwb.mjs <action> [main-arg] [key=value ...] [key:=json ...] [-s session] [--raw]\n" +
    "       node kwb.mjs status";
}

function coerce(key, raw) {
  if (NUMBER_KEYS.has(key) && /^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  if (!TEXT_KEYS.has(key) && (raw === "true" || raw === "false")) return raw === "true";
  return raw;
}

export function parseArgv(argv, env = process.env) {
  const options = { session: env.KWB_SESSION || "default", raw: false, timeoutMs: undefined };
  const args = {};
  const bare = [];
  let action = null;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-s" || token === "--session") {
      options.session = argv[++i] ?? options.session;
    } else if (token === "--raw") {
      options.raw = true;
    } else if (token === "--timeout") {
      options.timeoutMs = Number(argv[++i]);
    } else if (token === "--json") {
      const parsed = JSON.parse(argv[++i] ?? "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("--json needs an object");
      Object.assign(args, parsed);
    } else if (token === "-h" || token === "--help") {
      options.help = true;
    } else if (action === null) {
      action = token;
    } else {
      const json = /^([A-Za-z_][A-Za-z0-9_]*):=(.*)$/s.exec(token);
      const pair = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(token);
      if (json) args[json[1]] = JSON.parse(json[2]);
      else if (pair) args[pair[1]] = coerce(pair[1], pair[2]);
      else bare.push(token);
    }
  }
  if (bare.length > 0 && action) {
    const keys = [MAIN_ARG[action], SECOND_ARG[action]];
    bare.forEach((value, index) => {
      let key = keys[index];
      if (action === "read_page" && index === 0 && /^\d+$/.test(value)) key = "offset";
      if (!key) throw new Error(`unexpected argument ${JSON.stringify(value)}; use key=value`);
      if (args[key] === undefined) args[key] = coerce(key, value);
    });
  }
  return { action, args, options };
}

function homeDir(env) {
  return env.KAI_WEBRIDGE_HOME || path.join(os.homedir(), ".kai-webbridge");
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function daemonTarget(env = process.env) {
  const config = readJson(path.join(homeDir(env), "config.json")) ?? {};
  let base = env.KWB_URL;
  if (!base) {
    let host = typeof config.host === "string" && config.host ? config.host : "127.0.0.1";
    let port = Number.isInteger(config.port) ? config.port : 10087;
    try {
      const addr = fs.readFileSync(path.join(homeDir(env), "daemon.addr"), "utf8").trim();
      const match = /^(.*):(\d+)$/.exec(addr);
      if (match) {
        host = match[1];
        port = Number(match[2]);
      }
    } catch {
      /* daemon.addr is written by `kai-webbridge start` */
    }
    if (host === "0.0.0.0") host = "127.0.0.1";
    base = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  }
  const token = env.KWB_TOKEN || env.KAI_WEBRIDGE_TOKEN || (typeof config.token === "string" ? config.token : "");
  return { base: base.replace(/\/+$/, ""), token };
}

/**
 * Parse a raw HTTP/1.1 response (the whole byte stream of a closed connection).
 * Handles Content-Length and chunked bodies.
 */
export function parseHttpResponse(buffer) {
  const split = buffer.indexOf("\r\n\r\n");
  if (split < 0) throw new Error("incomplete HTTP response");
  const head = buffer.subarray(0, split).toString("latin1").split("\r\n");
  const status = Number(/^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(head[0])?.[1]);
  if (!status) throw new Error(`malformed HTTP status line: ${head[0].slice(0, 80)}`);
  const headers = {};
  for (const line of head.slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  let body = buffer.subarray(split + 4);
  if (/\bchunked\b/i.test(headers["transfer-encoding"] ?? "")) {
    const parts = [];
    let offset = 0;
    while (offset < body.length) {
      const lineEnd = body.indexOf("\r\n", offset);
      if (lineEnd < 0) break;
      const size = Number.parseInt(body.subarray(offset, lineEnd).toString("latin1"), 16);
      if (!Number.isFinite(size) || size === 0) break;
      parts.push(body.subarray(lineEnd + 2, lineEnd + 2 + size));
      offset = lineEnd + 2 + size + 2;
    }
    body = Buffer.concat(parts);
  } else if (headers["content-length"] !== undefined) {
    body = body.subarray(0, Number(headers["content-length"]));
  }
  return { status, headers, text: body.toString("utf8") };
}

/**
 * A minimal HTTP/1.1 client on a raw socket. Loading node:http or fetch costs
 * 25-40 ms of startup per call, which an agent pays on every command.
 */
export function request(base, method, pathname, { headers = {}, body = null } = {}) {
  const url = new URL(base);
  if (url.protocol !== "http:") {
    return fetch(new URL(pathname, url), { method, headers, body }).then(async (response) => ({
      status: response.status,
      text: await response.text(),
    }));
  }
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 80) });
    const chunks = [];
    let finished = false;
    const finish = (error, value) => {
      if (finished) return;
      finished = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    // The daemon enforces command timeouts (max 300 s); this only guards a hung socket.
    socket.setTimeout(330_000, () => finish(Object.assign(new Error("no response from the daemon"), { code: "ETIMEDOUT" })));
    socket.on("error", (error) => finish(error));
    socket.on("connect", () => {
      const payload = body === null ? null : Buffer.from(body, "utf8");
      const lines = [`${method} ${pathname} HTTP/1.1`, `Host: ${url.host}`, "Connection: close"];
      for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`);
      if (payload) lines.push(`Content-Length: ${payload.length}`);
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (payload) socket.write(payload);
    });
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("end", () => {
      try {
        finish(null, parseHttpResponse(Buffer.concat(chunks)));
      } catch (error) {
        finish(error);
      }
    });
  });
}

const BIG_FIELDS = ["tree_text", "text"];

/** Plain-text rendering: summary JSON, then long strings raw. */
export function render(data) {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return JSON.stringify(data);
  const rest = { ...data };
  // The exit code already says it worked; spare the tokens.
  if (rest.success === true) delete rest.success;
  const blocks = [];
  if (rest.page && typeof rest.page === "object") {
    const page = rest.page;
    delete rest.page;
    let head = `page: ${page.shown ?? "?"} of ${page.total ?? "?"}${page.more ? "+" : ""} interactive elements`;
    if (page.filter) head += ` matching ${JSON.stringify(page.filter)}`;
    else if (page.truncated) head += ", in view first (inspect <words> finds the others)";
    blocks.push(head);
    if (typeof page.elements === "string" && page.elements) blocks.push(page.elements);
    else if (Array.isArray(page.interactive)) blocks.push(JSON.stringify(page.interactive));
  }
  for (const field of BIG_FIELDS) {
    if (typeof rest[field] === "string" && (rest[field].length > 120 || rest[field].includes("\n"))) {
      blocks.push(rest[field]);
      delete rest[field];
      rest[field] = `<${blocks.at(-1).length} chars below>`;
    }
  }
  if (typeof rest.value === "string" && rest.value.includes("\n")) {
    blocks.push(rest.value);
    rest.value = `<${rest.value.length} chars below>`;
  }
  return [JSON.stringify(rest), ...blocks].join("\n");
}

function renderStatus(status) {
  const browser = status.extension_browser;
  const parts = [
    `daemon v${status.version} on ${status.host}:${status.port}`,
    status.extension_connected
      ? `extension connected${browser?.name ? ` (${[browser.name, browser.version].filter(Boolean).join(" ")})` : ""}`
      : "extension NOT connected",
  ];
  const sessions = Array.isArray(status.sessions) ? status.sessions : [];
  const open = sessions.filter((s) => s.tabs > 0);
  if (sessions.length) {
    const listed = open.slice(0, 8).map((s) => `${s.name}(${s.tabs} tab${s.tabs === 1 ? "" : "s"})`);
    if (open.length > 8) listed.push(`+${open.length - 8} more`);
    if (sessions.length > open.length) listed.push(`${sessions.length - open.length} without tabs`);
    parts.push(`sessions: ${listed.join(", ")}`);
  }
  return parts.join(" · ");
}

export async function main(argv = process.argv.slice(2), env = process.env, out = process.stdout) {
  let parsed;
  try {
    parsed = parseArgv(argv, env);
  } catch (error) {
    out.write(`error bad_args: ${error.message}\n${usage()}\n`);
    return 2;
  }
  const { action, args, options } = parsed;
  if (!action || options.help) {
    out.write(`${usage()}\n`);
    return action ? 0 : 2;
  }
  const { base, token } = daemonTarget(env);
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  let response;
  try {
    response =
      action === "status"
        ? await request(base, "GET", "/status")
        : await request(base, "POST", "/command", {
            headers,
            body: JSON.stringify({
              action,
              args,
              session: options.session,
              ...(Number.isFinite(options.timeoutMs) ? { timeout_ms: options.timeoutMs } : {}),
            }),
          });
  } catch (error) {
    out.write(
      `error daemon_unreachable: cannot reach ${base} (${error.code ?? error.cause?.code ?? error.message}). ` +
        "Start it with `kai-webbridge start` (or `npx -y kai-webbridge start`).\n",
    );
    return 2;
  }
  const text = response.text;
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    out.write(`error bad_response: HTTP ${response.status} ${text.slice(0, 200)}\n`);
    return 1;
  }
  if (action === "status") {
    out.write(`${options.raw ? JSON.stringify(body) : renderStatus(body)}\n`);
    return body.extension_connected ? 0 : 1;
  }
  if (options.raw) {
    out.write(`${JSON.stringify(body)}\n`);
    return body.ok ? 0 : 1;
  }
  if (!body.ok) {
    out.write(`error ${body.error?.code ?? "unknown"}: ${body.error?.message ?? text}\n`);
    return 1;
  }
  out.write(`${render(body.data)}\n`);
  // A batch that stopped on a failed step is a failure too.
  return body.data?.success === false ? 1 : 0;
}

const invokedDirectly = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stdout.write(`error helper_crash: ${error?.stack ?? error}\n`);
      process.exitCode = 1;
    },
  );
}
