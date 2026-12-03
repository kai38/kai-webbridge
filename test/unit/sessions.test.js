import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionStore } from "../../src/sessions.js";

test("enrich injects the session, current tab, and owned tabs", () => {
  const store = new SessionStore();
  store.observe("task", "navigate", { tabId: 7 });
  const args = store.enrich("task", { url: "https://example.com" });
  assert.equal(args._session, "task");
  assert.equal(args._tabId, 7);
  assert.deepEqual(args._ownedTabIds, [7]);
  assert.equal(args.url, "https://example.com");
});

test("observe tracks navigate, borrowed tabs, and list reconciliation", () => {
  const store = new SessionStore();
  store.observe("t", "navigate", { tabId: 1 });
  store.observe("t", "navigate", { tabId: 2 });
  assert.equal(store.get("t").current, 2);

  store.observe("t", "find_tab", { tabId: 99, borrowed: true });
  assert.equal(store.get("t").current, 99);
  assert.equal(store.get("t").borrowed, true);
  assert.deepEqual([...store.get("t").owned], [1, 2]);

  store.observe("t", "list_tabs", { tabs: [{ tabId: 2 }, { tabId: 3 }] });
  assert.deepEqual([...store.get("t").owned], [2, 3]);
  assert.equal(store.get("t").current, 2, "a missing borrowed tab is dropped and an owned tab is promoted");
  assert.equal(store.get("t").borrowed, false);

  store.observe("t", "find_tab", { tabId: 2 });
  assert.equal(store.get("t").current, 2);
  assert.equal(store.get("t").borrowed, false);
});

test("close_tab promotes another owned tab; close_session clears", () => {
  const store = new SessionStore();
  store.observe("t", "navigate", { tabId: 1 });
  store.observe("t", "navigate", { tabId: 2 });
  store.observe("t", "close_tab", { closed: true });
  assert.equal(store.get("t").current, 1);
  assert.deepEqual([...store.get("t").owned], [1]);

  store.observe("t", "close_session", { closed: 1 });
  assert.equal(store.get("t").current, null);
  assert.equal(store.get("t").owned.size, 0);
});

test("close_tab removes the reported tab without forgetting the current tab", () => {
  const store = new SessionStore();
  store.observe("t", "navigate", { tabId: 1 });
  store.observe("t", "navigate", { tabId: 2 });

  store.observe("t", "close_tab", { tabId: 1, closed: true });

  assert.deepEqual([...store.get("t").owned], [2]);
  assert.equal(store.get("t").current, 2);
});

test("a partial close_session keeps tab state for the tab_closed events", () => {
  const store = new SessionStore();
  store.observe("t", "navigate", { tabId: 1 });
  store.observe("t", "navigate", { tabId: 2 });

  store.observe("t", "close_session", { success: false, failed: [2] });

  assert.deepEqual([...store.get("t").owned], [1, 2]);
  assert.equal(store.get("t").current, 2);
});

test("a browser epoch change clears persisted tab ids", () => {
  const store = new SessionStore();
  store.observe("t", "navigate", { tabId: 7 });
  store.ensure("t", "epoch-one-123");

  assert.equal(store.applyBrowserEpoch("epoch-one-123"), 0);
  assert.equal(store.get("t").current, 7);

  assert.equal(store.applyBrowserEpoch("epoch-two-456"), 1);
  assert.equal(store.get("t").current, null);
  assert.equal(store.get("t").owned.size, 0);
  assert.equal(store.get("t").browserEpoch, "epoch-two-456");
});

test("restore accepts a browser epoch and rejects malformed epochs", () => {
  const store = new SessionStore();
  const base = {
    name: "t",
    owned: [1],
    current: 1,
    borrowed: false,
    browserEpoch: "epoch-12345678",
    createdAt: 1,
    updatedAt: 1,
  };

  assert.equal(store.restore([base]), 1);
  assert.equal(store.get("t").browserEpoch, "epoch-12345678");

  const invalid = new SessionStore();
  assert.equal(invalid.restore([{ ...base, name: "bad", browserEpoch: "no spaces allowed" }]), 0);
});

test("pruneTab removes a closed tab from every session", () => {
  const store = new SessionStore();
  store.observe("a", "navigate", { tabId: 5 });
  store.observe("b", "navigate", { tabId: 5 });
  store.pruneTab(5);
  assert.equal(store.get("a").current, null);
  assert.equal(store.get("b").current, null);
});

test("summary is JSON-friendly", () => {
  const store = new SessionStore();
  store.observe("x", "navigate", { tabId: 3 });
  const [summary] = store.summary();
  assert.equal(summary.name, "x");
  assert.equal(summary.tabs, 1);
  assert.equal(summary.current_tab, 3);
  assert.match(summary.updated_at, /^\d{4}-/);
});
