const BINDINGS_KEY = "sessionGroups";
const COLORS = ["blue", "cyan", "green", "orange", "pink", "purple", "red", "yellow"];
export const TAB_GROUP_ID_NONE = -1;
export { hostOf, hostsMatch } from "./browser-tabs.js";

function colorFor(session) {
  let hash = 0;
  for (let i = 0; i < session.length; i += 1) hash = (hash * 31 + session.charCodeAt(i)) | 0;
  return COLORS[Math.abs(hash) % COLORS.length];
}

function normalizeBinding(value) {
  if (Number.isInteger(value) && value >= 0) return { groupId: value, label: null };
  if (
    value &&
    typeof value === "object" &&
    Number.isInteger(value.groupId) &&
    value.groupId >= 0
  ) {
    return {
      groupId: value.groupId,
      label: typeof value.label === "string" && value.label ? value.label : null,
    };
  }
  return null;
}

async function loadBindings() {
  const raw = await chrome.storage.local.get(BINDINGS_KEY);
  const stored = raw[BINDINGS_KEY];
  if (!stored || typeof stored !== "object") return {};
  const bindings = {};
  for (const [session, value] of Object.entries(stored)) {
    const binding = normalizeBinding(value);
    if (binding) bindings[session] = binding;
  }
  return bindings;
}

async function saveBindings(bindings) {
  await chrome.storage.local.set({ [BINDINGS_KEY]: bindings });
}

export function sessionLabel(session) {
  return `agent:${session}`;
}

/**
 * Resolve a stored binding to a live group only when the group still carries
 * the label we wrote. A recycled group id (or a user group) must never be
 * treated as session-owned.
 */
async function groupForBinding(session, binding) {
  if (!binding) return null;
  const group = await chrome.tabGroups.get(binding.groupId).catch(() => null);
  if (!group) return null;
  if (binding.label) return group.title === binding.label ? group : null;
  return group.title === sessionLabel(session) ? group : null;
}

function hasOwnTitle(title, session, binding) {
  return title === sessionLabel(session) || (Boolean(binding?.label) && title === binding.label);
}

export async function ensureGroup(tabId, session, title) {
  const bindings = await loadBindings();
  let binding = bindings[session] ?? null;
  let group = await groupForBinding(session, binding);
  if (!group && binding) {
    binding = null;
    delete bindings[session];
  }

  const tab = await chrome.tabs.get(tabId);
  const tabGroupId =
    tab.groupId != null && tab.groupId !== TAB_GROUP_ID_NONE ? tab.groupId : null;
  let groupId = group?.id ?? null;

  if (tabGroupId != null) {
    const tabGroup = await chrome.tabGroups.get(tabGroupId).catch(() => null);
    if (groupId === tabGroupId || (tabGroup && hasOwnTitle(tabGroup.title ?? "", session, binding))) {
      groupId = tabGroupId;
      if (!binding) {
        binding = { groupId, label: tabGroup?.title ?? sessionLabel(session) };
        bindings[session] = binding;
      }
    } else {
      // The tab is in someone else's group. Leave that group intact and move
      // only this tab into the session's own group.
      await chrome.tabs.ungroup(tabId).catch(() => undefined);
    }
  }

  if (groupId == null) {
    groupId = await chrome.tabs.group({ tabIds: [tabId] });
  } else {
    try {
      await chrome.tabs.group({ tabIds: [tabId], groupId });
    } catch {
      groupId = await chrome.tabs.group({ tabIds: [tabId] });
    }
  }

  const label =
    (typeof title === "string" && title.trim()) || binding?.label || sessionLabel(session);
  try {
    await chrome.tabGroups.update(groupId, {
      title: label,
      color: colorFor(session),
      collapsed: false,
    });
  } catch {
    /* title/color are cosmetic */
  }
  bindings[session] = { groupId, label };
  await saveBindings(bindings);
  return groupId;
}

export async function getSessionTabs(session, ownedTabIds = []) {
  const bindings = await loadBindings();
  const ids = new Set((ownedTabIds ?? []).filter((id) => Number.isInteger(id)));
  const binding = bindings[session] ?? null;
  const group = await groupForBinding(session, binding);

  if (binding && !group) {
    delete bindings[session];
    await saveBindings(bindings);
  }

  if (group) {
    try {
      const grouped = await chrome.tabs.query({ groupId: group.id });
      for (const tab of grouped) if (Number.isInteger(tab.id)) ids.add(tab.id);
    } catch {
      delete bindings[session];
      await saveBindings(bindings);
    }
  }

  const result = [];
  for (const id of ids) {
    try {
      result.push(await chrome.tabs.get(id));
    } catch {
      /* tab is gone */
    }
  }
  return result;
}

export async function groupTitleOf(tab) {
  if (!tab || tab.groupId == null || tab.groupId === TAB_GROUP_ID_NONE) return null;
  try {
    const group = await chrome.tabGroups.get(tab.groupId);
    return group.title ?? null;
  } catch {
    return null;
  }
}

export async function closeSessionTabs(session, ownedTabIds = []) {
  const tabs = await getSessionTabs(session, ownedTabIds);
  let closed = 0;
  const failed = [];
  for (const tab of tabs) {
    try {
      await chrome.tabs.remove(tab.id);
      closed += 1;
    } catch (error) {
      if (!/no tab with id|invalid tab id/i.test(String(error?.message ?? error))) {
        failed.push(tab.id);
      }
    }
  }
  if (failed.length === 0) {
    const bindings = await loadBindings();
    delete bindings[session];
    await saveBindings(bindings);
  }
  return { closed, failed };
}

export async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab ?? null;
}
