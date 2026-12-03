import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const BIN = fileURLToPath(new URL("../../bin/kai-webbridge.js", import.meta.url));

function cleanEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("KAI_WEBRIDGE_")) delete env[key];
  }
  return env;
}

async function setup(home, ...flags) {
  return run(process.execPath, [BIN, "setup", "--no-start", "--no-skill", "--home", home, ...flags], {
    env: cleanEnv(),
    timeout: 20000,
  });
}

test("setup saves --port and --token to config.json and keeps other keys", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "kwb-cli-home-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const file = path.join(home, "config.json");
  await fs.writeFile(file, JSON.stringify({ logLevel: "warn" }));

  const { stdout } = await setup(home, "--port", "45991", "--token", "tok123");
  assert.match(stdout, /saved port, token → /);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), {
    logLevel: "warn",
    port: 45991,
    token: "tok123",
  });
  if (process.platform !== "win32") {
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  }

  // A later setup that changes only the port keeps the saved token.
  await setup(home, "--port", "45992");
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), {
    logLevel: "warn",
    port: 45992,
    token: "tok123",
  });
});

test("setup without connection flags leaves config.json alone", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "kwb-cli-home-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));

  const { stdout } = await setup(home);
  assert.doesNotMatch(stdout, /saved /);
  await assert.rejects(fs.access(path.join(home, "config.json")));
});
