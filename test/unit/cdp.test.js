import { test } from "node:test";
import assert from "node:assert/strict";

const calls = [];
const eventListeners = [];
const detachListeners = [];
let sendImpl = async () => ({});
let attachImpl = async () => {};
let detachCount = 0;
const fakeTabs = new Map();

globalThis.chrome = {
  debugger: {
    onEvent: {
      addListener(listener) {
        eventListeners.push(listener);
      },
    },
    onDetach: {
      addListener(listener) {
        detachListeners.push(listener);
      },
    },
    async attach(target) {
      return attachImpl(target);
    },
    async detach() {
      detachCount += 1;
    },
    async sendCommand(target, method, params) {
      calls.push({ target, method, params });
      return sendImpl(target, method, params);
    },
  },
  tabs: {
    async get(tabId) {
      const tab = fakeTabs.get(tabId);
      if (!tab) throw new Error(`No tab with id: ${tabId}.`);
      return tab;
    },
  },
};

const cdp = await import("../../extension/lib/cdp.js");
const network = await import("../../extension/lib/network.js");
const tools = await import("../../extension/lib/tools.js");

test("idempotent commands are retried once after a detach", async () => {
  calls.length = 0;
  let attempts = 0;
  sendImpl = async (_target, method) => {
    if (method === "Page.getLayoutMetrics") {
      attempts += 1;
      if (attempts === 1) throw new Error("Debugger is not attached to the tab");
      return { cssContentSize: { width: 10, height: 10 } };
    }
    return {};
  };

  await cdp.ensureAttached(101);
  const result = await cdp.send(101, "Page.getLayoutMetrics");

  assert.equal(attempts, 2);
  assert.deepEqual(result, { cssContentSize: { width: 10, height: 10 } });
});

test("a non-idempotent command is not replayed after a detach", async () => {
  calls.length = 0;
  let attempts = 0;
  sendImpl = async (_target, method) => {
    if (method === "Input.dispatchMouseEvent") {
      attempts += 1;
      throw new Error("Debugger is not attached to the tab");
    }
    return {};
  };

  await cdp.ensureAttached(102);
  await assert.rejects(
    cdp.send(102, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 1 }),
    /partially run/,
  );
  assert.equal(attempts, 1);
});

test("network capture is re-enabled when the debugger reattaches", async () => {
  calls.length = 0;
  sendImpl = async () => ({});
  await network.network(103, { cmd: "start" });
  assert.equal(calls.filter((call) => call.method === "Network.enable").length, 1);

  for (const listener of detachListeners) listener({ tabId: 103 });
  assert.equal(cdp.getState(103).attached, false);

  await cdp.ensureAttached(103);
  assert.equal(calls.filter((call) => call.method === "Network.enable").length, 2);
});

test("a timed-out command resets the debugger session", async () => {
  calls.length = 0;
  sendImpl = async (_target, method) =>
    method === "Page.captureScreenshot" ? new Promise(() => {}) : {};
  detachCount = 0;

  await cdp.ensureAttached(104);
  await assert.rejects(cdp.send(104, "Page.captureScreenshot", {}, { timeoutMs: 20 }), /timed out/);

  assert.equal(detachCount, 1);
  assert.equal(cdp.getState(104).attached, false);
});

test("uncheck is an advertised tool", () => {
  assert.ok(tools.TOOL_NAMES.includes("uncheck"));
});

test("attach_tab fails when the debugger cannot attach to the tab", async () => {
  fakeTabs.set(201, { id: 201, url: "https://example.com/", title: "Example" });
  attachImpl = async () => {
    throw new Error("Cannot access a chrome-extension:// URL of different extension");
  };
  try {
    await assert.rejects(
      tools.runTool("attach_tab", { tabId: 201, brief: false }),
      /^Error: attach_tab: cannot attach the debugger to tab 201: Cannot access/,
    );
    assert.equal(cdp.getState(201).attached, false);
  } finally {
    attachImpl = async () => {};
  }
});

test("attach_tab attaches the debugger before reporting success", async () => {
  fakeTabs.set(202, { id: 202, url: "https://example.com/", title: "Example" });
  const result = await tools.runTool("attach_tab", { tabId: 202, brief: false });
  assert.equal(result.success, true);
  assert.equal(result.borrowed, true);
  assert.equal(cdp.getState(202).attached, true);
});

test("find_tab by tabId fails when the debugger cannot attach", async () => {
  fakeTabs.set(203, { id: 203, url: "https://chromewebstore.google.com/detail/x", title: "Store" });
  attachImpl = async () => {
    throw new Error("The extensions gallery cannot be scripted.");
  };
  try {
    await assert.rejects(
      tools.runTool("find_tab", { tabId: 203, brief: false }),
      /find_tab: .*cannot be scripted\. Chrome does not let extensions control this page\./,
    );
  } finally {
    attachImpl = async () => {};
  }
});

function emit(tabId, method, params = {}) {
  for (const listener of eventListeners) listener({ tabId }, method, params);
}

test("settle returns quickly when the action starts no navigation", async () => {
  sendImpl = async (_target, method) => (method === "Page.getFrameTree" ? { frameTree: { frame: { id: "F301" } } } : {});
  await cdp.ensureAttached(301);
  const started = Date.now();
  const outcome = await cdp.settle(301, cdp.getState(301).navSeq, { quietMs: 20 });
  assert.deepEqual(outcome, { navigated: false });
  assert.ok(Date.now() - started < 500);
});

test("settle waits for the new page after an action starts a navigation", async () => {
  sendImpl = async (_target, method) => (method === "Page.getFrameTree" ? { frameTree: { frame: { id: "F302" } } } : {});
  await cdp.ensureAttached(302);
  const before = cdp.getState(302).navSeq;
  setTimeout(() => emit(302, "Page.frameStartedLoading", { frameId: "F302" }), 5);
  setTimeout(() => emit(302, "Page.frameStartedLoading", { frameId: "child-frame" }), 8);
  let loaded = false;
  setTimeout(() => {
    loaded = true;
    emit(302, "Page.loadEventFired", {});
    emit(302, "Page.frameStoppedLoading", { frameId: "F302" });
  }, 40);
  const outcome = await cdp.settle(302, before, { quietMs: 200, timeoutMs: 2000 });
  assert.equal(outcome.navigated, true);
  assert.equal(loaded, true);
  assert.equal(cdp.getState(302).navSeq, before + 1, "child frames do not count as navigations");
});

test("waitForEvent stops when the debugger detaches", async () => {
  sendImpl = async () => ({});
  await cdp.ensureAttached(303);
  const pending = cdp.waitForEvent(303, () => false, 5000);
  for (const listener of detachListeners) listener({ tabId: 303 });
  assert.deepEqual(await pending, { detached: true });
});

test("@N targets need a current page brief", async () => {
  sendImpl = async () => ({});
  await cdp.ensureAttached(304);
  await assert.rejects(cdp.resolveTarget(304, "@3", "click"), /not from a current page brief.*inspect/);

  const state = cdp.getState(304);
  state.brief = { objectId: "brief-array", group: "g", docKey: state.docKey, count: 5 };
  await assert.rejects(cdp.resolveTarget(304, "@9", "click"), /@9 does not exist; the latest page brief numbered @1-@5/);

  sendImpl = async (_target, method, params) =>
    method === "Runtime.callFunctionOn" && params.objectId === "brief-array"
      ? { result: { type: "object", subtype: "node", objectId: "element-3" } }
      : {};
  assert.equal(await cdp.resolveTarget(304, "@3", "click"), "element-3");
  assert.equal(await cdp.resolveTarget(304, 3, "click"), "element-3");

  emit(304, "Page.frameNavigated", { frame: { id: "F304" } });
  await assert.rejects(cdp.resolveTarget(304, "@3", "click"), /not from a current page brief/);
});

test("batch refuses to guess ids without a page brief", async () => {
  sendImpl = async () => ({});
  fakeTabs.set(305, { id: 305, url: "https://example.com/", title: "Example", active: false });
  await assert.rejects(
    tools.runTool("batch", { commands: "1:c", _tabId: 305 }),
    /no current page brief\. Call inspect/,
  );
});

test("batch syntax accepts @ ids, ranges, and quoted values", async () => {
  sendImpl = async () => ({});
  fakeTabs.set(306, { id: 306, url: "https://example.com/", title: "Example", active: false });
  await cdp.ensureAttached(306);
  const state = cdp.getState(306);
  state.brief = { objectId: "b306", group: "g306", docKey: state.docKey, count: 2 };
  // Element 2 resolves to nothing, so the batch stops there after element 1.
  let resolved = 0;
  sendImpl = async (_target, method, params) => {
    if (method === "Runtime.callFunctionOn" && params.objectId === "b306") {
      resolved += 1;
      return params.arguments[0].value === 1
        ? { result: { type: "object", subtype: "node", objectId: "el-1" } }
        : { result: { type: "object", subtype: "null" } };
    }
    if (method === "Runtime.callFunctionOn") return { result: { value: { success: true } } };
    return {};
  };
  const result = await tools.runTool("batch", { commands: '!@1:t:"a, b; c",@2:c!', _tabId: 306, brief: false });
  assert.equal(resolved, 2);
  assert.deepEqual(
    result.executed.map((item) => [item.id, item.action, item.ok]),
    [
      [1, "fill", true],
      [2, "click", false],
    ],
  );
  assert.match(result.executed[1].error, /@2 is no longer available/);
});

test("batch array commands reject unknown actions instead of clicking", async () => {
  sendImpl = async () => ({});
  fakeTabs.set(307, { id: 307, url: "https://example.com/", title: "Example", active: false });
  await cdp.ensureAttached(307);
  const state = cdp.getState(307);
  state.brief = { objectId: "b307", group: "g307", docKey: state.docKey, count: 3 };
  await assert.rejects(
    tools.runTool("batch", { commands: [{ id: 1, action: "typo" }], _tabId: 307 }),
    /unknown action "typo"/,
  );
  await assert.rejects(tools.runTool("batch", { commands: [{ id: "x", action: "click" }], _tabId: 307 }), /invalid id/);
});

test("page exceptions are reported without stack frames", async () => {
  sendImpl = async (_target, method) =>
    method === "Runtime.evaluate"
      ? {
          exceptionDetails: {
            exception: { description: "Error: fill: element is not an input\n    at HTMLButtonElement.<anonymous> (<anonymous>:25:14)" },
          },
        }
      : {};
  await cdp.ensureAttached(308);
  await assert.rejects(cdp.evaluate(308, "x"), (error) => error.message === "fill: element is not an input");
  sendImpl = async (_target, method) =>
    method === "Runtime.evaluate"
      ? { exceptionDetails: { exception: { description: "TypeError: x is not a function\n    at <anonymous>:1:1" } } }
      : {};
  await assert.rejects(cdp.evaluate(308, "x()"), (error) => error.message === "TypeError: x is not a function");
});

test("waitForLoad stops waiting for the load event soon after DOMContentLoaded", async () => {
  sendImpl = async (_target, method) => (method === "Page.getFrameTree" ? { frameTree: { frame: { id: "F310", url: "https://a.test/" } } } : {});
  await cdp.ensureAttached(310);
  emit(310, "Page.frameStartedLoading", { frameId: "F310" });
  setTimeout(() => emit(310, "Page.domContentEventFired", {}), 10);
  const started = Date.now();
  const outcome = await cdp.waitForLoad(310, { timeoutMs: 5000, graceMs: 60 });
  assert.deepEqual(outcome, { loaded: true, loading: true });
  assert.ok(Date.now() - started < 1000);

  emit(310, "Page.frameStartedLoading", { frameId: "F310" });
  setTimeout(() => emit(310, "Page.domContentEventFired", {}), 5);
  setTimeout(() => emit(310, "Page.loadEventFired", {}), 15);
  assert.deepEqual(await cdp.waitForLoad(310, { timeoutMs: 5000, graceMs: 2000 }), { loaded: true });

  emit(310, "Page.frameStartedLoading", { frameId: "F310" });
  assert.deepEqual(await cdp.waitForLoad(310, { timeoutMs: 50 }), { timedOut: true });
});

test("a requested navigation is waited for; a same-page anchor is not", async () => {
  sendImpl = async (_target, method) => (method === "Page.getFrameTree" ? { frameTree: { frame: { id: "F311", url: "https://a.test/page" } } } : {});
  await cdp.ensureAttached(311);

  const anchor = cdp.navMark(311);
  emit(311, "Page.frameRequestedNavigation", { frameId: "F311", url: "https://a.test/page#section", disposition: "currentTab" });
  assert.deepEqual(await cdp.settle(311, anchor, { quietMs: 20 }), { navigated: false });

  const newTab = cdp.navMark(311);
  emit(311, "Page.frameRequestedNavigation", { frameId: "F311", url: "https://b.test/", disposition: "newTab" });
  assert.deepEqual(await cdp.settle(311, newTab, { quietMs: 20 }), { navigated: false });

  // The load starts well after the quiet window; the request keeps settle waiting.
  const link = cdp.navMark(311);
  emit(311, "Page.frameRequestedNavigation", { frameId: "F311", url: "https://a.test/next", disposition: "currentTab" });
  setTimeout(() => emit(311, "Page.frameStartedLoading", { frameId: "F311" }), 80);
  setTimeout(() => emit(311, "Page.loadEventFired", {}), 100);
  assert.deepEqual(await cdp.settle(311, link, { quietMs: 10 }), { navigated: true });
});
