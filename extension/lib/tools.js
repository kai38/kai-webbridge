import { chooseBestTab, hostsMatch, isBorrowableUrl } from "./browser-tabs.js";
import * as activity from "./activity.js";
import * as cdp from "./cdp.js";
import { network } from "./network.js";
import { capture, interactiveBrief } from "./snapshot.js";
import * as sessionTabs from "./tabs.js";
import { clamp, sleep, truncate } from "./util.js";

const BROWSER_TAB_LIMIT = 200;

const PAPER_SIZES = {
  letter: [8.5, 11],
  legal: [8.5, 14],
  a4: [8.27, 11.69],
  a3: [11.69, 16.54],
  tabloid: [11, 17],
};

async function resolveTab(args) {
  if (Number.isInteger(args._tabId)) {
    const tab = await chrome.tabs.get(args._tabId).catch(() => null);
    if (tab) return tab;
  }
  throw new Error(
    "no current tab for this session. Call list_tabs to resume one of its tabs, or find_tab/navigate to select a page.",
  );
}

function sessionOf(args) {
  return typeof args._session === "string" && args._session ? args._session : "default";
}

async function withActiveTab(tabId, fn) {
  const target = await chrome.tabs.get(tabId).catch(() => null);
  const [previous] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  if (target && !target.active) {
    await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
    await waitUntilVisible(tabId);
  }
  try {
    return await fn();
  } finally {
    if (previous && previous.id !== tabId) {
      await chrome.tabs.update(previous.id, { active: true }).catch(() => undefined);
    }
  }
}

/** After activating a tab, wait (briefly) until its page reports it is visible. */
async function waitUntilVisible(tabId, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await cdp
      .evaluateIsolated(tabId, "document.visibilityState", { timeoutMs: 1000 })
      .catch(() => null);
    if (!state || state.value === "visible") return;
    await sleep(10);
  }
}

async function captureViewport(tabId) {
  return withActiveTab(tabId, async () => {
    const shot = await cdp.send(
      tabId,
      "Page.captureScreenshot",
      { format: "jpeg", quality: 70, fromSurface: true },
      { timeoutMs: 10000 },
    );
    if (!shot?.data) throw new Error("no image data");
    return { format: "jpeg", mimeType: "image/jpeg", data: shot.data, full_page: false };
  });
}

async function captureFullPage(tabId) {
  return withActiveTab(tabId, async () => {
    // optimizeForSpeed: faster PNG encoding for slightly larger files.
    const base = { format: "png", fromSurface: true, optimizeForSpeed: true };
    try {
    const metrics = await cdp.send(tabId, "Page.getLayoutMetrics", {}, { timeoutMs: 8000 });
    const size = metrics?.cssContentSize ?? metrics?.contentSize;
    if (!size || !(size.width > 0) || !(size.height > 0)) throw new Error("no layout metrics");
    const width = Math.min(Math.ceil(size.width), 12000);
    const height = Math.min(Math.ceil(size.height), 12000);
    const shot = await cdp.send(
      tabId,
      "Page.captureScreenshot",
      {
        ...base,
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width, height, scale: 1 },
      },
      { timeoutMs: 12000 },
    );
    if (!shot?.data) throw new Error("no image data");
      return { format: "png", mimeType: "image/png", data: shot.data, full_page: height >= size.height };
    } catch (error) {
      const shot = await cdp.send(tabId, "Page.captureScreenshot", { ...base, captureBeyondViewport: false }, { timeoutMs: 8000 });
      if (!shot?.data) throw error;
      return { format: "png", mimeType: "image/png", data: shot.data, full_page: false };
    }
  });
}

/**
 * Numbered list of the page's interactive elements. Screenshots are opt-in:
 * capturing a background tab means bringing it to the front, which the user
 * sees, and the image is rarely needed to act on the page.
 */
async function pageBrief(tab, args = {}, { inspect = false } = {}) {
  const brief = await interactiveBrief(tab.id, {
    limit: args.brief_limit ?? (inspect ? args.limit : undefined) ?? 160,
    filter: args.brief_filter ?? (inspect ? args.filter : undefined) ?? "",
    format: args.brief_format ?? (inspect ? args.format : undefined) ?? "text",
  });
  const result = inspect ? { url: brief.url, title: brief.title, page: brief.page } : { page: brief.page };
  const wantShot = args.screenshot ?? args.brief_screenshot;
  if (wantShot !== true && wantShot !== "full") return result;
  try {
    result.screenshot = wantShot === "full" ? await captureFullPage(tab.id) : await captureViewport(tab.id);
  } catch (error) {
    result.brief_warning = `screenshot failed: ${String(error?.message ?? error)}`;
  }
  return result;
}

async function withBrief(result, tab, args = {}) {
  if (args.brief === false) return result;
  try {
    return { ...result, ...(await pageBrief(tab, args)) };
  } catch (error) {
    return { ...result, brief_error: String(error?.message ?? error) };
  }
}

async function inspectPage(args) {
  const tab = await resolveTab(args);
  return { success: true, ...(await pageBrief(tab, args, { inspect: true })) };
}

/**
 * Report a navigation the action started. Waits briefly for one to begin and,
 * if it did, for the new page to load, so the next call sees the new page.
 */
async function withNavigation(tabId, before, result, args) {
  if (args._settle === false) return result;
  const navigation = await cdp.settle(tabId, before);
  if (!navigation.navigated) return result;
  const latest = await chrome.tabs.get(tabId).catch(() => null);
  return {
    ...result,
    navigated: true,
    url: latest?.url ?? "",
    title: latest?.title ?? "",
    ...(navigation.timed_out ? { timed_out: true } : {}),
    ...(navigation.loading ? { loading: true } : {}),
  };
}

function navSeqOf(tabId) {
  return cdp.getState(tabId)?.navSeq ?? 0;
}

/** Navigation counters before an action; pass to withNavigation / cdp.settle. */
function navMarkOf(tabId) {
  return cdp.navMark(tabId);
}

// Finds a visible ARIA option by its text and clicks it. Runs in the isolated world.
const PICK_ARIA_OPTION = `(value) => {
  const norm = (text) => String(text || "").replace(/\\s+/g, " ").trim();
  const wanted = norm(value);
  const visible = (item) => {
    const rect = item.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const items = [...document.querySelectorAll("[role=option],[role=menuitem],[role=menuitemradio],[role=treeitem]")].filter(visible);
  const label = (item) => norm(item.getAttribute("aria-label") || item.textContent);
  const option = items.find((item) => label(item) === wanted) || items.find((item) => label(item).toLowerCase() === wanted.toLowerCase());
  if (!option) return false;
  option.scrollIntoView({ block: "nearest" });
  option.click();
  return true;
}`;

async function selectOption(args) {
  const target = args.target ?? args.selector;
  const value = String(args.value ?? "");
  if (!target) throw new Error("select: target is required");
  const tab = await resolveTab(args);
  const objectId = await cdp.resolveTarget(tab.id, target, "select");
  const result = await cdp.callOnElement(
    tab.id,
    objectId,
    `const value = args[0];
     const el = this;
     el.focus();
     if (el instanceof HTMLSelectElement) {
       const norm = (text) => String(text || '').replace(/\\s+/g, ' ').trim();
       const options = [...el.options];
       const option = options.find((item) => item.value === value || norm(item.label) === norm(value) || norm(item.textContent) === norm(value))
         || options.find((item) => norm(item.textContent).toLowerCase() === norm(value).toLowerCase());
       if (!option) {
         const known = options.slice(0, 15).map((item) => JSON.stringify(norm(item.textContent))).join(', ');
         throw new Error('select: option not found: ' + JSON.stringify(value) + (known ? '. Options: ' + known : ''));
       }
       const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
       descriptor.set.call(el, option.value);
       el.dispatchEvent(new Event('input', { bubbles: true }));
       el.dispatchEvent(new Event('change', { bubbles: true }));
       return { success: true, mode: 'select', value: el.value };
     }
     el.click();
     return { opened: true };`,
    [value],
  );
  if (!result?.opened) return result;
  // A custom dropdown renders its options after the click. Poll from here:
  // page timers are throttled to once a second in background tabs.
  const deadline = Date.now() + 2000;
  for (;;) {
    const picked = await cdp.evaluateIsolated(tab.id, `(${PICK_ARIA_OPTION})(${JSON.stringify(value)})`, { timeoutMs: 5000 });
    if (picked?.value === true) return { success: true, mode: "aria", value };
    if (Date.now() > deadline) throw new Error(`select: option not found: ${JSON.stringify(value)}`);
    await sleep(50);
  }
}

async function setChecked(args) {
  const target = args.target ?? args.selector;
  const desired = args.checked === true;
  if (!target) throw new Error(`${desired ? "check" : "uncheck"}: target is required`);
  const tab = await resolveTab(args);
  const objectId = await cdp.resolveTarget(tab.id, target, desired ? "check" : "uncheck");
  return cdp.callOnElement(
    tab.id,
    objectId,
    `const desired = args[0];
     const el = this;
     const isCheckbox = el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio');
     if (isCheckbox) {
       if (el.checked !== desired) el.click();
       return { success: true, checked: el.checked };
     }
     const current = el.getAttribute('aria-checked') === 'true' || el.checked === true;
     if (current !== desired) el.click();
     return { success: true, checked: desired };`,
    [desired],
  );
}

async function pressKey(args) {
  const key = typeof args.key === "string" && args.key ? args.key : "Enter";
  const tab = await resolveTab(args);
  const target = args.target ?? args.selector;
  if (target) {
    const objectId = await cdp.resolveTarget(tab.id, target, "press_key");
    await cdp.callOnElement(tab.id, objectId, "this.focus(); return true;");
  }
  const navBefore = navMarkOf(tab.id);
  if (key.length === 1) {
    await cdp.send(tab.id, "Input.insertText", { text: key });
    return { success: true, key, mode: "text" };
  }
  const codes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34, Space: 32 };
  const code = codes[key];
  if (!code) throw new Error(`press_key: unsupported key "${key}"`);
  const params = { key: key === "Space" ? " " : key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
  const down = { type: "keyDown", ...params };
  // Without text Chrome dispatches the event but skips the default action,
  // so Enter never submits a form and Space never activates a focused button.
  if (key === "Enter") down.text = "\r";
  else if (key === "Space") down.text = " ";
  await cdp.send(tab.id, "Input.dispatchKeyEvent", down);
  await cdp.send(tab.id, "Input.dispatchKeyEvent", { type: "keyUp", ...params });
  return withNavigation(tab.id, navBefore, { success: true, key }, args);
}

async function hoverElement(args) {
  const target = args.target ?? args.selector;
  if (!target) throw new Error("hover: target is required");
  const tab = await resolveTab(args);
  const objectId = await cdp.resolveTarget(tab.id, target, "hover");
  const box = await cdp.send(tab.id, "DOM.getBoxModel", { objectId });
  const quad = box?.model?.content;
  if (!Array.isArray(quad) || quad.length < 8) throw new Error("hover: element has no layout box");
  const x = Math.round((quad[0] + quad[2] + quad[4] + quad[6]) / 4);
  const y = Math.round((quad[1] + quad[3] + quad[5] + quad[7]) / 4);
  await cdp.send(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  return { success: true, x, y };
}

/** Fallback for tabs without a debugger session (Chrome-protected pages). */
async function waitForTabComplete(tabId, timeoutMs = 30000) {
  const start = Date.now();
  let sawLoading = false;
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error(`navigate: tab ${tabId} was closed`);
    if (tab.status === "loading") sawLoading = true;
    if (tab.status === "complete" && (sawLoading || Date.now() - start > 500)) return true;
    await sleep(100);
  }
  return false;
}

const WAIT_UNTIL = new Set(["load", "domcontentloaded", "commit"]);

/** A main-frame load started on this tab after `navSeq`. */
function loadStarted(tabId, navSeq, timeoutMs) {
  const state = cdp.getState(tabId);
  if (state && state.navSeq !== navSeq) return Promise.resolve({ started: true });
  const waiting = cdp.waitForEvent(
    tabId,
    () => (cdp.getState(tabId)?.navSeq ?? navSeq) !== navSeq,
    timeoutMs,
  );
  return waiting.then((outcome) => ({ started: Boolean(outcome.event), detached: outcome.detached }));
}

/**
 * Navigate an attached tab and wait for the new page. Resolves
 * { loaded, loading? } | { timedOut } (see cdp.waitForLoad).
 */
async function navigateAndWait(tabId, url, waitUntil, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const navBefore = navSeqOf(tabId);
  const result = await cdp.send(tabId, "Page.navigate", { url }, { timeoutMs });
  if (result?.errorText) throw new Error(`navigate: ${result.errorText}`);
  // No loaderId: a same-document navigation (only the fragment changed).
  if (waitUntil === "commit" || !result?.loaderId) return { loaded: true };
  const started = await loadStarted(tabId, navBefore, Math.min(5000, deadline - Date.now()));
  if (started.detached) return (await waitForTabComplete(tabId, deadline - Date.now())) ? { loaded: true } : { timedOut: true };
  if (!started.started) return { loaded: true };
  const outcome = await cdp.waitForLoad(tabId, { until: waitUntil, timeoutMs: deadline - Date.now() });
  if (outcome.detached) return (await waitForTabComplete(tabId, deadline - Date.now())) ? { loaded: true } : { timedOut: true };
  return outcome;
}

/** Wait for a tab created with a URL; it may have loaded before the debugger attached. */
async function waitForNewTab(tabId, waitUntil, timeoutMs) {
  if (waitUntil === "commit") return { loaded: true };
  const state = cdp.getState(tabId);
  const navBefore = state?.navSeq ?? 0;
  const probe = await cdp
    .evaluate(tabId, "[document.readyState, location.href]", { timeoutMs: 5000 })
    .catch(() => null);
  const [readyState, href] = Array.isArray(probe?.value) ? probe.value : [];
  // Events from before the attach were missed; take the milestones from the
  // document itself, unless a load event already arrived since.
  if (state && state.navSeq === navBefore && href && href !== "about:blank") {
    if (readyState === "complete") return { loaded: true };
    if (readyState === "interactive") state.domReady = true;
  }
  const outcome = await cdp.waitForLoad(tabId, { until: waitUntil, timeoutMs });
  if (outcome.detached) return (await waitForTabComplete(tabId, timeoutMs)) ? { loaded: true } : { timedOut: true };
  return outcome;
}

async function navigate(args) {
  const raw = typeof args.url === "string" ? args.url.trim() : "";
  if (!raw) throw new Error("navigate: url is required");
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`navigate: invalid URL ${JSON.stringify(raw)}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("navigate: only http:// and https:// URLs are supported");
  }
  const waitUntil = WAIT_UNTIL.has(args.wait_until) ? args.wait_until : "load";
  const timeoutMs = clamp(args.timeout_ms ?? 30000, 1000, 120000);
  const session = sessionOf(args);
  let tab = null;
  if (!args.newTab && Number.isInteger(args._tabId)) {
    tab = await chrome.tabs.get(args._tabId).catch(() => null);
  }
  if (!tab && !args.newTab) {
    const sessionOpen = await sessionTabs.getSessionTabs(session, args._ownedTabIds ?? []);
    tab = sessionOpen[0] ?? null;
  }
  let created = false;
  if (!tab) {
    tab = await chrome.tabs.create({ url: parsed.href, active: args.active === true });
    created = true;
  } else if (args.active === true) {
    await chrome.tabs.update(tab.id, { active: true }).catch(() => undefined);
  }

  // Grouping only touches the tab strip, so do it while the page loads.
  const grouping = sessionTabs.ensureGroup(tab.id, session, args.group_title).then(
    () => null,
    (error) => error,
  );

  // Chrome refuses debugger access to its own gallery pages. Opening and
  // grouping them still works through the tabs API, so do not fail the
  // navigation just because the page cannot be inspected.
  let debuggerAttached = true;
  let loaded;
  try {
    await cdp.ensureAttached(tab.id);
  } catch (error) {
    if (!/cannot be scripted|extensions gallery/i.test(String(error?.message ?? error))) {
      await grouping;
      throw error;
    }
    debuggerAttached = false;
  }
  if (!debuggerAttached) {
    loaded = (await waitForTabComplete(tab.id, timeoutMs)) ? { loaded: true } : { timedOut: true };
  } else if (created) {
    loaded = await waitForNewTab(tab.id, waitUntil, timeoutMs);
  } else {
    loaded = await navigateAndWait(tab.id, parsed.href, waitUntil, timeoutMs);
  }
  const groupError = await grouping;
  if (groupError) throw groupError;

  const latest = await chrome.tabs.get(tab.id).catch(() => tab);
  return withBrief(
    {
      success: true,
      url: latest.url || latest.pendingUrl || parsed.href,
      title: latest.title ?? "",
      tabId: tab.id,
      ...(debuggerAttached ? {} : { debugger_attached: false }),
      ...(loaded.timedOut ? { timed_out: true } : {}),
      ...(loaded.loading ? { loading: true } : {}),
    },
    latest,
    debuggerAttached ? args : { ...args, brief: false },
  );
}

/**
 * A borrowed tab is only usable once the debugger is attached. Attach before
 * reporting success so a protected page fails here, not on the next command.
 */
async function attachOrThrow(tab, label) {
  try {
    await cdp.ensureAttached(tab.id);
  } catch (error) {
    const message = String(error?.message ?? error).replace(/\.+$/, "");
    const hint = /cannot be scripted|extensions gallery|cannot access/i.test(message)
      ? " Chrome does not let extensions control this page."
      : "";
    throw new Error(`${label}: ${message}.${hint}`);
  }
}

function tabResult(tab, borrowed) {
  return {
    success: true,
    url: tab.url ?? tab.pendingUrl ?? "",
    title: tab.title ?? "",
    tabId: tab.id,
    borrowed,
  };
}

async function findTab(args) {
  const session = sessionOf(args);
  if (args.active === true) {
    const tab = await sessionTabs.activeTab();
    if (!tab) throw new Error("find_tab: no active tab in the current window");
    if (!isBorrowableUrl(tab.url)) {
      throw new Error("find_tab: the active tab is not an http:// or https:// page. Switch to a web page or use list_browser_tabs.");
    }
    await attachOrThrow(tab, "find_tab");
    return withBrief(tabResult(tab, true), tab, args);
  }
  if (args.tabId !== undefined && args.tabId !== null && !Number.isInteger(args.tabId)) {
    throw new Error("find_tab: tabId must be an integer. Call list_browser_tabs to find one.");
  }
  if (Number.isInteger(args.tabId)) {
    const tab = await chrome.tabs.get(args.tabId).catch(() => null);
    if (!tab) {
      throw new Error(`find_tab: tab ${args.tabId} does not exist. Call list_browser_tabs to list open tabs.`);
    }
    if (!isBorrowableUrl(tab.url)) {
      throw new Error(
        `find_tab: tab ${args.tabId} is not an http:// or https:// page. Call list_browser_tabs to pick a web tab.`,
      );
    }
    await attachOrThrow(tab, "find_tab");
    return withBrief(tabResult(tab, true), tab, args);
  }
  const wantedRaw = typeof args.url === "string" ? args.url.trim() : "";
  if (!wantedRaw) {
    throw new Error(
      "find_tab: url is required (or pass active:true or tabId). " +
        "To attach to an open browser tab, pass url with borrow:true, or call list_browser_tabs.",
    );
  }
  const tabs = await sessionTabs.getSessionTabs(session, args._ownedTabIds ?? []);
  const match = tabs.find((tab) => hostsMatch(tab.url, wantedRaw));
  if (match) return withBrief(tabResult(match, false), match, args);
  if (args.borrow === true) {
    const active = await sessionTabs.activeTab();
    const allTabs = await chrome.tabs.query({});
    const best = chooseBestTab(allTabs, {
      url: wantedRaw,
      activeTabId: active?.id ?? null,
      preferActive: true,
    });
    if (best) {
      await attachOrThrow(best, "find_tab");
      return withBrief(tabResult(best, true), best, args);
    }
    throw new Error(
      `find_tab: no tab matching "${wantedRaw}" in this session or among open browser tabs (borrow:true). ` +
        "Call list_browser_tabs to inspect open tabs, or navigate with newTab to open it.",
    );
  }
  throw new Error(
    `find_tab: no tab matching "${wantedRaw}" in this session. ` +
      "Pass borrow:true to search all open browser tabs, or call list_browser_tabs to list them.",
  );
}

async function attachTab(args) {
  if (!Number.isInteger(args.tabId)) {
    throw new Error("attach_tab: tabId is required. Call list_browser_tabs to find one.");
  }
  const tab = await chrome.tabs.get(args.tabId).catch(() => null);
  if (!tab) {
    throw new Error(`attach_tab: tab ${args.tabId} does not exist. Call list_browser_tabs to list open tabs.`);
  }
  if (!isBorrowableUrl(tab.url)) {
    throw new Error(
      `attach_tab: tab ${args.tabId} is not an http:// or https:// page. Call list_browser_tabs to pick a web tab.`,
    );
  }
  await attachOrThrow(tab, "attach_tab");
  return withBrief(tabResult(tab, true), tab, args);
}

async function listBrowserTabs() {
  const tabs = await chrome.tabs.query({});
  const items = tabs
    .filter((tab) => tab && Number.isInteger(tab.id) && isBorrowableUrl(tab.url))
    .slice(0, BROWSER_TAB_LIMIT)
    .map((tab) => ({
      tabId: tab.id,
      url: tab.url ?? tab.pendingUrl ?? "",
      title: tab.title ?? "",
      active: Boolean(tab.active),
      windowId: tab.windowId,
    }));
  return { success: true, tabs: items };
}

async function listTabs(args) {
  const session = sessionOf(args);
  const tabs = await sessionTabs.getSessionTabs(session, args._ownedTabIds ?? []);
  const items = [];
  for (const tab of tabs) {
    items.push({
      tabId: tab.id,
      url: tab.url,
      title: tab.title,
      active: Boolean(tab.active),
      groupTitle: await sessionTabs.groupTitleOf(tab),
      borrowed: false,
    });
  }
  if (Number.isInteger(args._tabId) && !items.some((item) => item.tabId === args._tabId)) {
    const current = await chrome.tabs.get(args._tabId).catch(() => null);
    if (current) {
      items.push({
        tabId: current.id,
        url: current.url ?? "",
        title: current.title ?? "",
        active: Boolean(current.active),
        groupTitle: await sessionTabs.groupTitleOf(current),
        borrowed: true,
      });
    }
  }
  if (Number.isInteger(args._tabId)) {
    const current = await chrome.tabs.get(args._tabId).catch(() => null);
    if (current) return withBrief({ success: true, tabs: items }, current, args);
  }
  return { success: true, tabs: items };
}

async function closeTab(args) {
  const tab = await resolveTab(args);
  await chrome.tabs.remove(tab.id);
  return { success: true, closed: true, tabId: tab.id };
}

async function closeSession(args) {
  const session = sessionOf(args);
  const result = await sessionTabs.closeSessionTabs(session, args._ownedTabIds ?? []);
  return {
    success: result.failed.length === 0,
    closed: result.closed,
    ...(result.failed.length > 0 ? { failed: result.failed } : {}),
  };
}

async function snapshot(args) {
  const tab = await resolveTab(args);
  return capture(tab.id, args, tab);
}

// Text of the page, or of one element (`this`), with layout whitespace
// collapsed. Runs in the isolated world.
const READ_TEXT = `function (offset, limit) {
  const root = this && this.nodeType === 1 ? this : document.body;
  const raw = root ? root.innerText || root.textContent || "" : "";
  const text = String(raw).replace(/[ \\t]+\\n/g, "\\n").replace(/\\n{3,}/g, "\\n\\n").trim();
  return { url: location.href, title: document.title, total: text.length, text: text.slice(offset, offset + limit) };
}`;

async function readPage(args) {
  const tab = await resolveTab(args);
  const limit = Math.floor(clamp(args.max_chars ?? 20000, 500, 200000));
  const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
  const target = args.target ?? args.selector;
  let value;
  if (target) {
    // One region only: a table, an article, a dialog (CSS, @eN, or @N).
    const objectId = await cdp.resolveTarget(tab.id, target, "read_page");
    value = await cdp.callOn(tab.id, objectId, READ_TEXT, [offset, limit], { timeoutMs: 30000 });
  } else {
    const result = await cdp.evaluateIsolated(tab.id, `(${READ_TEXT}).call(null, ${offset}, ${limit})`, {
      timeoutMs: 30000,
    });
    value = result?.value;
  }
  value = value ?? {};
  const total = Number(value.total) || 0;
  const end = offset + String(value.text ?? "").length;
  return {
    url: String(value.url ?? tab.url ?? ""),
    title: String(value.title ?? tab.title ?? ""),
    text: String(value.text ?? ""),
    total_chars: total,
    ...(offset > 0 ? { offset } : {}),
    ...(end < total ? { truncated: true, next_offset: end } : {}),
  };
}

async function evaluate(args) {
  if (typeof args.code !== "string" || !args.code.trim()) throw new Error("evaluate: code is required");
  const tab = await resolveTab(args);
  const result = await cdp.evaluate(tab.id, args.code);
  const value = typeof result.value === "string" ? truncate(result.value, 200000) : result.value;
  return { type: result.type ?? "undefined", value: value ?? null };
}

async function click(args) {
  const target = args.target ?? args.selector;
  const tab = await resolveTab(args);
  const objectId = await cdp.resolveTarget(tab.id, target, "click");
  const navBefore = navMarkOf(tab.id);
  const result = await cdp.callOnElement(
    tab.id,
    objectId,
    `this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
     this.click();
     return { success: true, tag: this.tagName.toLowerCase(), text: (this.innerText || this.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80) };`,
  );
  return withNavigation(tab.id, navBefore, result ?? { success: true }, args);
}

async function mouseClick(args) {
  const target = args.target ?? args.selector;
  const tab = await resolveTab(args);
  const objectId = await cdp.resolveTarget(tab.id, target, "mouse_click");
  const rect = await cdp.callOnElement(
    tab.id,
    objectId,
    `this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
     const r = this.getBoundingClientRect();
     return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, tag: this.tagName };`,
  );
  if (!rect || rect.w <= 0 || rect.h <= 0) throw new Error("mouse_click: element has no visible box");
  const point = { x: Math.round(rect.x), y: Math.round(rect.y), button: "left", clickCount: 1 };
  const navBefore = navMarkOf(tab.id);
  await cdp.send(tab.id, "Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
  await cdp.send(tab.id, "Input.dispatchMouseEvent", { type: "mousePressed", ...point });
  await cdp.send(tab.id, "Input.dispatchMouseEvent", { type: "mouseReleased", ...point });
  return withNavigation(tab.id, navBefore, { success: true, tag: rect.tag.toLowerCase(), x: point.x, y: point.y }, args);
}

async function fill(args) {
  const target = args.target ?? args.selector;
  if (args.value === undefined || args.value === null) throw new Error("fill: value is required");
  const value = String(args.value);
  const tab = await resolveTab(args);
  const objectId = await cdp.resolveTarget(tab.id, target, "fill");
  const result = await cdp.callOnElement(
    tab.id,
    objectId,
    `const value = args[0];
     const el = this;
     el.focus();
     if (el.isContentEditable) {
       const selection = window.getSelection();
       if (selection) {
         const range = document.createRange();
         range.selectNodeContents(el);
         selection.removeAllRanges();
         selection.addRange(range);
       }
       let inserted = false;
       try { inserted = document.execCommand('insertText', false, value); } catch (_) { inserted = false; }
       if (!inserted) {
         el.textContent = value;
         el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
       }
       return { success: true, tag: el.tagName, mode: 'contenteditable' };
     }
     const isTextarea = el instanceof HTMLTextAreaElement;
     const isInput = el instanceof HTMLInputElement;
     if (!isTextarea && !isInput) {
       throw new Error('fill: element is not an input, textarea, or contenteditable');
     }
     const proto = isTextarea ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
     const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
     if (!descriptor || !descriptor.set) throw new Error('fill: cannot set the value of this input');
     descriptor.set.call(el, value);
     el.dispatchEvent(new Event('input', { bubbles: true }));
     el.dispatchEvent(new Event('change', { bubbles: true }));
     return { success: true, tag: el.tagName, mode: 'value' };`,
    [value],
  );
  return result ?? { success: true };
}

async function cdpTool(args) {
  if (typeof args.method !== "string" || !args.method) throw new Error("cdp: method is required");
  if (args.method === "Target.activateTarget") {
    throw new Error(
      "cdp: Target.activateTarget is refused because it steals the user's focus. Use Page.bringToFront only as a last resort.",
    );
  }
  const tab = await resolveTab(args);
  const result = await cdp.send(tab.id, args.method, args.params ?? {}, { timeoutMs: 60000 });
  return result ?? {};
}

async function screenshot(args) {
  const tab = await resolveTab(args);
  // A background tab does not paint, so capturing it waits for a frame that
  // never comes. Bring it to the front for the capture, then switch back.
  if (!tab.active) return withActiveTab(tab.id, () => captureTab(tab, args));
  return captureTab(tab, args);
}

async function captureTab(tab, args) {
  const format = args.format === "jpeg" ? "jpeg" : "png";
  const params = { format };
  if (format === "jpeg") params.quality = clamp(args.quality ?? 80, 1, 100);
  else params.optimizeForSpeed = true;
  if (args.full_page === true && !(args.target ?? args.selector)) {
    const metrics = await cdp.send(tab.id, "Page.getLayoutMetrics", {}, { timeoutMs: 8000 });
    const size = metrics?.cssContentSize ?? metrics?.contentSize;
    if (size && size.width > 0 && size.height > 0) {
      params.captureBeyondViewport = true;
      params.clip = { x: 0, y: 0, width: Math.min(Math.ceil(size.width), 12000), height: Math.min(Math.ceil(size.height), 12000), scale: 1 };
    }
  }
  const target = args.target ?? args.selector;
  if (target) {
    const objectId = await cdp.resolveTarget(tab.id, target, "screenshot");
    const box = await cdp.send(tab.id, "DOM.getBoxModel", { objectId });
    const quad = box?.model?.border;
    if (!Array.isArray(quad) || quad.length < 8) {
      throw new Error("screenshot: element has no layout box");
    }
    const xs = [quad[0], quad[2], quad[4], quad[6]];
    const ys = [quad[1], quad[3], quad[5], quad[7]];
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    const width = Math.max(...xs) - x;
    const height = Math.max(...ys) - y;
    if (width <= 0 || height <= 0) throw new Error("screenshot: element has a zero-size box");
    params.clip = { x, y, width, height, scale: 1 };
  }
  const shot = await cdp.send(tab.id, "Page.captureScreenshot", params, { timeoutMs: 30000 });
  if (!shot?.data) throw new Error("screenshot: Chrome returned no image data");
  return {
    format,
    data: shot.data,
    mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
  };
}

async function saveAsPdf(args) {
  const tab = await resolveTab(args);
  const key = String(args.paper_format ?? "letter").toLowerCase();
  const [paperWidth, paperHeight] = PAPER_SIZES[key] ?? PAPER_SIZES.letter;
  const scale = clamp(args.scale ?? 1, 0.1, 2);
  const result = await cdp.send(
    tab.id,
    "Page.printToPDF",
    {
      printBackground: args.print_background !== false,
      landscape: Boolean(args.landscape),
      scale,
      paperWidth,
      paperHeight,
      preferCSSPageSize: true,
    },
    { timeoutMs: 60000 },
  );
  if (!result?.data) throw new Error("save_as_pdf: Chrome returned no PDF data");
  return { data: result.data, mimeType: "application/pdf", pageTitle: tab.title ?? "" };
}

async function upload(args) {
  const target = args.target ?? args.selector;
  const files = Array.isArray(args.files) ? args.files.filter((file) => typeof file === "string" && file) : [];
  if (files.length === 0) throw new Error("upload: files must be a non-empty array of paths");
  const tab = await resolveTab(args);
  const objectId = await cdp.resolveTarget(tab.id, target, "upload");
  await cdp.send(tab.id, "DOM.setFileInputFiles", { files, objectId });
  return { success: true, fileCount: files.length };
}

async function dialog(args) {
  const tab = await resolveTab(args);
  return cdp.handleDialog(tab.id, { action: args.action, promptText: args.prompt_text ?? args.promptText });
}

const TRANSIENT_RE =
  /execution context was destroyed|cannot find context|inspected target navigated|not attached|cannot create an isolated world|main frame/i;

async function wait(args) {
  const tab = await resolveTab(args);
  const checks = [];
  if (typeof args.text === "string") {
    checks.push(`(document.body ? document.body.innerText : "").includes(${JSON.stringify(args.text)})`);
  }
  if (typeof args.text_gone === "string") {
    checks.push(`!(document.body ? document.body.innerText : "").includes(${JSON.stringify(args.text_gone)})`);
  }
  if (typeof args.selector === "string") {
    const query = `document.querySelector(${JSON.stringify(args.selector)})`;
    checks.push(
      args.visible === true
        ? `((el) => !!el && el.getClientRects().length > 0 && (!el.checkVisibility || el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })))(${query})`
        : `!!${query}`,
    );
  }
  if (typeof args.selector_gone === "string") {
    checks.push(`!document.querySelector(${JSON.stringify(args.selector_gone)})`);
  }
  const urlPart = typeof args.url === "string" && args.url ? args.url : null;
  if (checks.length === 0 && !urlPart) {
    throw new Error("wait: provide text, text_gone, selector, selector_gone, or url");
  }
  const expression = checks.length ? checks.map((check) => `(${check})`).join(" && ") : "true";
  const timeoutMs = clamp(args.timeout_ms ?? 10000, 200, 120000);
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeoutMs) {
    let urlOk = true;
    if (urlPart) {
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (!current) throw new Error("wait: the tab was closed");
      urlOk = String(current.url ?? "").includes(urlPart);
    }
    if (urlOk) {
      try {
        // The page may be navigating; treat a lost context as "not yet".
        const result = await cdp.evaluateIsolated(tab.id, `Boolean(${expression})`, { timeoutMs: 5000 });
        if (result?.value === true) return { matched: true, elapsedMs: Date.now() - start };
        lastError = null;
      } catch (error) {
        if (!TRANSIENT_RE.test(String(error?.message ?? error))) throw error;
        lastError = error;
      }
    }
    await sleep(50);
  }
  const reason = lastError ? ` (last error: ${String(lastError.message ?? lastError)})` : "";
  throw new Error(`wait: timed out after ${timeoutMs}ms${reason}`);
}

async function scroll(args) {
  const tab = await resolveTab(args);
  const target = args.target ?? args.selector;
  if (target) {
    const objectId = await cdp.resolveTarget(tab.id, target, "scroll");
    await cdp.callOnElement(tab.id, objectId, "this.scrollIntoView({ block: 'center', behavior: 'instant' }); return true;");
  } else {
    const direction = args.direction === "up" ? -1 : 1;
    const amount = clamp(args.amount ?? 600, 1, 20000) * direction;
    await cdp.evaluateIsolated(tab.id, `window.scrollBy({ top: ${amount}, behavior: 'instant' }); true`);
  }
  const position = await cdp.evaluateIsolated(
    tab.id,
    "({ x: Math.round(scrollX), y: Math.round(scrollY), height: document.documentElement.scrollHeight, viewport: innerHeight })",
  );
  return { success: true, ...(position?.value ?? {}) };
}

const ACTION_ALIASES = new Map([
  ["1", "click"], ["c", "click"], ["click", "click"],
  ["2", "fill"], ["t", "fill"], ["type", "fill"], ["fill", "fill"],
  ["3", "select"], ["s", "select"], ["select", "select"],
  ["4", "press"], ["k", "press"], ["key", "press"], ["press", "press"],
  ["5", "hover"], ["h", "hover"], ["hover", "hover"],
  ["6", "upload"], ["u", "upload"], ["upload", "upload"],
  ["7", "check"], ["x", "check"], ["check", "check"],
  ["8", "uncheck"], ["o", "uncheck"], ["uncheck", "uncheck"],
]);

function unquote(value) {
  const text = String(value ?? "").trim();
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1).replace(/\\(["'\\nrt])/g, (_match, char) => {
      if (char === "n") return "\n";
      if (char === "r") return "\r";
      if (char === "t") return "\t";
      return char;
    });
  }
  return text;
}

function splitBatch(text) {
  const parts = [];
  let buffer = "";
  let quote = null;
  let escaped = false;
  for (const char of text) {
    if (escaped) {
      buffer += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      buffer += char;
      escaped = true;
      continue;
    }
    if (quote) {
      buffer += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      buffer += char;
      continue;
    }
    if (char === "," || char === ";") {
      if (buffer.trim()) parts.push(buffer.trim());
      buffer = "";
      continue;
    }
    buffer += char;
  }
  if (buffer.trim()) parts.push(buffer.trim());
  return parts;
}

function parseBatchCommands(input) {
  if (Array.isArray(input)) {
    return input.map((item) => {
      if (typeof item === "string") return parseBatchSegment(item);
      const name = String(item?.action ?? "click").toLowerCase();
      const action = ACTION_ALIASES.get(name);
      // A typo must not turn into a click.
      if (!action) throw new Error(`batch: unknown action "${name}"`);
      const id = Number(String(item.id ?? item.target ?? "").replace(/^@/, ""));
      if (!Number.isInteger(id) || id < 1) throw new Error(`batch: invalid id ${JSON.stringify(item.id ?? item.target)}`);
      return { ids: [id], action, value: item.value === undefined ? "" : String(item.value) };
    });
  }
  if (typeof input !== "string" || !input.trim()) {
    throw new Error('batch: commands are required, e.g. !1:c,2:t:"text"!');
  }
  let text = input.trim();
  if (text.startsWith("!")) text = text.slice(1);
  if (text.endsWith("!")) text = text.slice(0, -1);
  return splitBatch(text).flatMap((part) => parseBatchSegment(part));
}

function parseBatchSegment(segment) {
  const text = String(segment ?? "").trim();
  if (!text) return [];
  const head = /^@?(\d+)(?:\s*-\s*@?(\d+))?\s*:\s*(.*)$/s.exec(text);
  if (!head) {
    const bare = /^@?(\d+)$/.exec(text);
    if (bare) return [{ ids: [Number(bare[1])], action: "click", value: "" }];
    const quoted = /^@?(\d+)\s+(.+)$/s.exec(text);
    if (quoted) return [{ ids: [Number(quoted[1])], action: "fill", value: unquote(quoted[2]) }];
    throw new Error(`batch: cannot parse "${text}"`);
  }
  const start = Number(head[1]);
  const end = head[2] ? Number(head[2]) : start;
  if (end < start || end - start > 100) throw new Error(`batch: invalid id range ${start}-${end}`);
  let rest = head[3].trim();
  let action = "click";
  let value = "";
  if (!rest) {
    action = "click";
  } else if (/^["']/.test(rest)) {
    action = "fill";
    value = unquote(rest);
  } else {
    const match = /^([a-zA-Z0-9_-]+)(?:\s*(?::|=)\s*|\s+)?(.*)$/s.exec(rest);
    if (!match) throw new Error(`batch: cannot parse "${text}"`);
    action = ACTION_ALIASES.get(match[1].toLowerCase());
    if (!action) throw new Error(`batch: unknown action "${match[1]}"`);
    value = unquote(match[2] ?? "");
  }
  if (action === "select" && !value) action = "click";
  if ((action === "fill" || action === "select") && !value) {
    throw new Error(`batch: ${action} needs a value for element ${start}`);
  }
  if ((action === "press" || action === "upload") && !value) {
    throw new Error(`batch: ${action} needs a value for element ${start}`);
  }
  const ids = [];
  for (let id = start; id <= end; id += 1) ids.push(id);
  return [{ ids, action, value }];
}

async function runBatchAction(command, tabId) {
  const args = { target: `@${command.id}`, _tabId: tabId, _settle: false };
  switch (command.action) {
    case "click":
      return click(args);
    case "fill":
      return fill({ ...args, value: command.value });
    case "select":
      return selectOption({ ...args, value: command.value });
    case "press":
      return pressKey({ ...args, key: command.value || "Enter" });
    case "hover":
      return hoverElement(args);
    case "upload":
      return upload({ ...args, files: [command.value] });
    case "check":
      return setChecked({ ...args, checked: true });
    case "uncheck":
      return setChecked({ ...args, checked: false });
    default:
      throw new Error(`unknown action ${command.action}`);
  }
}

async function batchActions(args) {
  const tab = await resolveTab(args);
  const raw = args.commands ?? args.input ?? args.actions;
  const parsed = parseBatchCommands(raw).flatMap((command) =>
    (command.ids ?? []).map((id) => ({ id, action: command.action, value: command.value })),
  );
  if (parsed.length === 0) throw new Error("batch: no actions parsed");
  if (parsed.length > 100) throw new Error("batch: at most 100 actions per call");

  // Act on the numbers the agent saw. Re-numbering here could silently point
  // an id at a different element if the page changed since the last brief.
  const state = await cdp.ensureAttached(tab.id);
  if (!state.brief) {
    throw new Error("batch: this tab has no current page brief. Call inspect to number the elements, then retry.");
  }

  const executed = [];
  let navigation = { navigated: false };
  // Watch the requests and DOM updates the actions cause: a later step may
  // need what an earlier one loads (a country select filling the state list),
  // and the returned brief should show the page after it reacted.
  const watch = await activity.startWatch(tab.id);
  try {
    for (let index = 0; index < parsed.length; index += 1) {
      const command = parsed[index];
      const navBefore = navMarkOf(tab.id);
      try {
        await runBatchAction(command, tab.id);
        executed.push({ id: command.id, action: command.action, ok: true });
      } catch (error) {
        executed.push({ id: command.id, action: command.action, ok: false, error: String(error?.message ?? error) });
        break;
      }
      const last = index === parsed.length - 1;
      // Let the step request a navigation or start its fetches, then wait for those.
      navigation = await cdp.settle(tab.id, navBefore, { quietMs: last ? 30 : 15 });
      if (!navigation.navigated && watch.inflight.size > 0) {
        await activity.waitForIdle(watch, { networkMs: 3000, domMs: last ? 1000 : 500 });
        // A fetch can end in a redirect (a login form posting, then location=…).
        navigation = await cdp.settle(tab.id, navBefore, { quietMs: 0 });
      } else if (!navigation.navigated && last) {
        await activity.waitForIdle(watch, { networkMs: 0, domMs: 1000 });
      }
      if (navigation.navigated) {
        if (!last) {
          // The remaining ids belong to the page that just went away.
          executed.push({ skipped: parsed.length - index - 1, reason: "the page navigated; ids from the old page no longer apply" });
        }
        break;
      }
    }
  } finally {
    activity.stopWatch(watch);
  }

  const latest = await chrome.tabs.get(tab.id).catch(() => tab);
  return withBrief(
    {
      success: executed.every((item) => item.ok !== false && item.skipped === undefined),
      executed,
      url: latest.url ?? "",
      title: latest.title ?? "",
      ...(navigation.navigated ? { navigated: true } : {}),
      ...(navigation.timed_out ? { timed_out: true } : {}),
      ...(navigation.loading ? { loading: true } : {}),
    },
    latest,
    args,
  );
}

const tools = {
  navigate,
  find_tab: findTab,
  attach_tab: attachTab,
  list_tabs: listTabs,
  list_browser_tabs: listBrowserTabs,
  close_tab: closeTab,
  close_session: closeSession,
  snapshot,
  inspect: inspectPage,
  batch: batchActions,
  select: selectOption,
  press_key: pressKey,
  check: setChecked,
  uncheck: (args) => setChecked({ ...args, checked: false }),
  hover: hoverElement,
  read_page: readPage,
  evaluate,
  click,
  mouse_click: mouseClick,
  fill,
  cdp: cdpTool,
  screenshot,
  save_as_pdf: saveAsPdf,
  upload,
  dialog,
  wait,
  scroll,
  network: async (args) => {
    const tab = await resolveTab(args);
    return network(tab.id, args);
  },
};

export const TOOL_NAMES = Object.keys(tools);

export async function runTool(name, args = {}) {
  const handler = tools[name];
  if (!handler) {
    throw new Error(`Unknown tool: ${name}. Available: ${TOOL_NAMES.join(", ")}`);
  }
  return handler(args ?? {});
}
