import { test } from "node:test";
import assert from "node:assert/strict";

function installChrome({ tabs = [], groups = [], bindings = {} } = {}) {
  const tabMap = new Map(tabs.map((tab) => [tab.id, { ...tab }]));
  const groupMap = new Map(groups.map((group) => [group.id, { ...group }]));
  const storage = { sessionGroups: { ...bindings } };
  let nextGroupId = Math.max(0, ...groupMap.keys()) + 1;

  globalThis.chrome = {
    storage: {
      local: {
        async get(key) {
          return { [key]: storage[key] };
        },
        async set(values) {
          Object.assign(storage, values);
        },
      },
    },
    tabs: {
      async get(id) {
        const tab = tabMap.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}`);
        return { ...tab };
      },
      async query({ groupId } = {}) {
        return [...tabMap.values()]
          .filter((tab) => groupId == null || tab.groupId === groupId)
          .map((tab) => ({ ...tab }));
      },
      async group({ tabIds, groupId }) {
        const target = groupId ?? nextGroupId++;
        if (!groupMap.has(target)) {
          groupMap.set(target, { id: target, title: "", color: "blue" });
        }
        for (const id of tabIds) {
          const tab = tabMap.get(id);
          if (!tab) throw new Error(`No tab with id: ${id}`);
          tab.groupId = target;
        }
        return target;
      },
      async ungroup(tabId) {
        const tab = tabMap.get(tabId);
        if (!tab) throw new Error(`No tab with id: ${tabId}`);
        tab.groupId = -1;
      },
      async remove(tabId) {
        if (!tabMap.delete(tabId)) throw new Error(`No tab with id: ${tabId}`);
      },
    },
    tabGroups: {
      async get(id) {
        const group = groupMap.get(id);
        if (!group) throw new Error(`No group with id: ${id}`);
        return { ...group };
      },
      async update(id, patch) {
        const group = groupMap.get(id);
        if (!group) throw new Error(`No group with id: ${id}`);
        Object.assign(group, patch);
        return { ...group };
      },
    },
  };

  return { tabMap, groupMap, storage };
}

test("ensureGroup never adopts or retitles the user's existing group", async () => {
  const fake = installChrome({
    tabs: [
      { id: 1, groupId: 1 },
      { id: 2, groupId: 1 },
    ],
    groups: [{ id: 1, title: "Work", color: "blue" }],
  });
  const { ensureGroup } = await import("../../extension/lib/tabs.js");

  const groupId = await ensureGroup(1, "task");

  assert.notEqual(groupId, 1);
  assert.equal(fake.groupMap.get(1).title, "Work");
  assert.equal(fake.tabMap.get(2).groupId, 1, "the user's other tabs stay in their group");
  assert.equal(fake.tabMap.get(1).groupId, groupId);
  assert.deepEqual(fake.storage.sessionGroups.task, { groupId, label: "agent:task" });
});

test("a recycled or mismatched group id is not treated as session-owned", async () => {
  const fake = installChrome({
    tabs: [
      { id: 1, groupId: 1 },
      { id: 2, groupId: 1 },
    ],
    groups: [{ id: 1, title: "Work", color: "blue" }],
    bindings: { task: { groupId: 1, label: "agent:task" } },
  });
  const { getSessionTabs } = await import("../../extension/lib/tabs.js");

  const tabs = await getSessionTabs("task", [1]);

  assert.deepEqual(tabs.map((tab) => tab.id), [1]);
  assert.equal(fake.storage.sessionGroups.task, undefined, "the stale binding is discarded");
});

test("closeSessionTabs does not close the rest of a foreign group", async () => {
  const fake = installChrome({
    tabs: [
      { id: 1, groupId: 1 },
      { id: 2, groupId: 1 },
    ],
    groups: [{ id: 1, title: "Work", color: "blue" }],
    bindings: { task: { groupId: 1, label: "agent:task" } },
  });
  const { closeSessionTabs } = await import("../../extension/lib/tabs.js");

  const result = await closeSessionTabs("task", [1]);

  assert.deepEqual(result, { closed: 1, failed: [] });
  assert.equal(fake.tabMap.has(1), false);
  assert.equal(fake.tabMap.has(2), true, "unrelated user tab stays open");
});

test("closeSessionTabs closes the session's own group and clears the binding", async () => {
  const fake = installChrome({
    tabs: [
      { id: 1, groupId: 2 },
      { id: 2, groupId: 2 },
    ],
    groups: [{ id: 2, title: "agent:task", color: "blue" }],
    bindings: { task: { groupId: 2, label: "agent:task" } },
  });
  const { closeSessionTabs } = await import("../../extension/lib/tabs.js");

  const result = await closeSessionTabs("task", [1]);

  assert.deepEqual(result, { closed: 2, failed: [] });
  assert.equal(fake.tabMap.size, 0);
  assert.equal(fake.storage.sessionGroups.task, undefined);
});
