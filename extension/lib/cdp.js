const tabs = new Map();
const eventSinks = new Set();
const attachHooks = new Set();
const DIALOG_SAFE_METHODS = new Set(["Page.handleJavaScriptDialog", "Page.enable", "Page.disable", "DOM.enable"]);
const RETRY_SAFE_METHODS = new Set([
  "Page.enable",
  "Page.disable",
  "Page.getLayoutMetrics",
  "Page.captureScreenshot",
  "Page.printToPDF",
  "Page.getNavigationHistory",
  "Page.getResourceTree",
  "Page.getResourceContent",
  "DOM.enable",
  "DOM.disable",
  "DOM.getDocument",
  "DOM.getBoxModel",
  "DOM.getContentQuads",
  "DOM.describeNode",
  "DOM.resolveNode",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "DOM.requestNode",
  "Runtime.enable",
  "Runtime.disable",
  "Runtime.getProperties",
  "Accessibility.enable",
  "Accessibility.disable",
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "Network.enable",
  "Network.disable",
  "Network.getResponseBody",
  "Network.getRequestPostData",
]);

const WORLD_NAME = "kai-webbridge";
const STALE_CONTEXT_RE = /cannot find context|execution context was destroyed|context with specified id|inspected target navigated or closed/i;
const STALE_OBJECT_RE = /could not find object with given id|cannot find context|execution context was destroyed|inspected target navigated or closed/i;

function createState(tabId) {
  return {
    tabId,
    attached: false,
    attaching: null,
    queue: Promise.resolve(),
    docKey: 0,
    dialog: null,
    mainFrameId: null,
    // navSeq counts main-frame loads that started, loadSeq main-frame load events.
    navSeq: 0,
    loadSeq: 0,
    loading: false,
    // Milestones of the latest main-frame load: DOMContentLoaded and load fired.
    domReady: false,
    loadFired: false,
    // Cross-document navigations the main frame asked for (link, form, location=).
    // Seen before the load starts, so settle can stop waiting sooner.
    navRequests: 0,
    url: "",
    // Isolated world for internal scripts: { docKey, contextId }.
    world: null,
    // Element handles from the latest page brief: { objectId, group, docKey, count }.
    brief: null,
  };
}

/** Forget everything that belongs to the current debugger session. */
function resetSession(state) {
  state.attached = false;
  state.dialog = null;
  state.world = null;
  state.brief = null;
  state.loading = false;
}

export function getState(tabId) {
  return tabs.get(tabId) ?? null;
}

export function documentKey(tabId) {
  return tabs.get(tabId)?.docKey ?? 0;
}

export function dialogState(tabId) {
  return tabs.get(tabId)?.dialog ?? null;
}

export function forgetTab(tabId) {
  tabs.delete(tabId);
}

export function addEventSink(sink) {
  eventSinks.add(sink);
  return () => eventSinks.delete(sink);
}

/** Run after a fresh debugger attach (used to restore Network capture). */
export function onAttach(hook) {
  attachHooks.add(hook);
  return () => attachHooks.delete(hook);
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (!Number.isInteger(tabId)) return;
  const state = tabs.get(tabId);
  if (!state) return;

  if (method === "Page.javascriptDialogOpening") {
    state.dialog = {
      type: params?.type ?? "alert",
      message: params?.message ?? "",
      defaultPrompt: params?.defaultPrompt,
      url: params?.url,
    };
  } else if (method === "Page.javascriptDialogClosed") {
    state.dialog = null;
  } else if (method === "Page.frameRequestedNavigation" && isMainFrame(state, params?.frameId)) {
    const url = String(params?.url ?? "");
    const sameDocument = withoutHash(url) === withoutHash(state.url);
    if ((params?.disposition ?? "currentTab") === "currentTab" && !sameDocument && !/^javascript:/i.test(url)) {
      state.navRequests += 1;
    }
  } else if (method === "Page.navigatedWithinDocument" && isMainFrame(state, params?.frameId)) {
    state.url = String(params?.url ?? state.url);
  } else if (method === "Page.frameNavigated" && params?.frame && params.frame.parentId === undefined) {
    state.mainFrameId = params.frame.id ?? state.mainFrameId;
    state.url = String(params.frame.url ?? "") + String(params.frame.urlFragment ?? "");
    state.docKey += 1;
    state.dialog = null;
    state.world = null;
    state.brief = null;
  } else if (method === "Page.frameStartedLoading" && isMainFrame(state, params?.frameId)) {
    state.navSeq += 1;
    state.loading = true;
    state.domReady = false;
    state.loadFired = false;
  } else if (method === "Page.frameStoppedLoading" && isMainFrame(state, params?.frameId)) {
    state.loading = false;
  } else if (method === "Page.domContentEventFired") {
    state.domReady = true;
  } else if (method === "Page.loadEventFired") {
    state.loadSeq += 1;
    state.domReady = true;
    state.loadFired = true;
  }

  for (const sink of eventSinks) {
    try {
      sink({ tabId, method, params, state });
    } catch {
      /* a broken listener must not break the debugger session */
    }
  }
});

chrome.debugger.onDetach.addListener((source) => {
  const tabId = source.tabId;
  if (!Number.isInteger(tabId)) return;
  const state = tabs.get(tabId);
  if (!state) return;
  resetSession(state);
  // Let waiters stop early instead of running into their timeout.
  for (const sink of eventSinks) {
    try {
      sink({ tabId, method: "kwb.detached", params: {}, state });
    } catch {
      /* ignore */
    }
  }
});

function withoutHash(url) {
  const hash = String(url ?? "").indexOf("#");
  return hash < 0 ? String(url ?? "") : String(url).slice(0, hash);
}

function isMainFrame(state, frameId) {
  return Boolean(frameId) && (state.mainFrameId === null || frameId === state.mainFrameId);
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error(`${label} timed out after ${Math.round(ms / 1000)}s`);
      error.code = "cdp_timeout";
      reject(error);
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function raw(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

function enqueue(tabId, fn) {
  const state = tabs.get(tabId) ?? createState(tabId);
  if (!tabs.has(tabId)) tabs.set(tabId, state);
  const result = state.queue.then(fn, fn);
  state.queue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export async function ensureAttached(tabId) {
  let state = tabs.get(tabId);
  if (!state) {
    state = createState(tabId);
    tabs.set(tabId, state);
  }
  if (state.attached) return state;
  if (state.attaching) return state.attaching;

  state.attaching = (async () => {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
    } catch (error) {
      if (!/already attached/i.test(String(error?.message))) {
        throw new Error(`cannot attach the debugger to tab ${tabId}: ${error?.message ?? error}`);
      }
    }
    state.attached = true;
    // Independent setup commands: send them together instead of one round trip each.
    const [, , tree] = await Promise.all([
      raw(tabId, "Page.enable").catch(() => undefined),
      raw(tabId, "DOM.enable").catch(() => undefined),
      raw(tabId, "Page.getFrameTree").catch(() => null),
    ]);
    if (tree?.frameTree?.frame?.id) state.mainFrameId = tree.frameTree.frame.id;
    if (tree?.frameTree?.frame?.url) state.url = tree.frameTree.frame.url + (tree.frameTree.frame.urlFragment ?? "");
    for (const hook of attachHooks) {
      try {
        await hook(tabId, state);
      } catch {
        /* a failed hook must not prevent the tab from being usable */
      }
    }
    return state;
  })().finally(() => {
    state.attaching = null;
  });

  return state.attaching;
}

function exceptionText(details) {
  const raw =
    details?.exception?.description ||
    details?.exception?.value ||
    details?.text ||
    "the page threw an exception while evaluating the expression";
  // Stack frames point into anonymous evaluated code and only cost tokens.
  const text = String(raw)
    .split("\n")
    .filter((line) => !/^\s+at\s/.test(line))
    .join("\n")
    .trim();
  return text.replace(/^Error: /, "") || String(raw);
}

export async function send(
  tabId,
  method,
  params = {},
  { timeoutMs = 60000, bypassDialog = false, direct = false } = {},
) {
  const state = await ensureAttached(tabId);
  if (!bypassDialog && state.dialog && !DIALOG_SAFE_METHODS.has(method)) {
    const where = state.dialog.message ? ` ("${String(state.dialog.message).slice(0, 160)}")` : "";
    throw new Error(
      `A JavaScript ${state.dialog.type} dialog is open on this tab${where} and blocks the page. ` +
        'Call the dialog tool with action "accept" or "dismiss" first.',
    );
  }
  const run = async () => {
    try {
      return await withTimeout(raw(tabId, method, params), timeoutMs, method);
    } catch (error) {
      if (error?.code === "cdp_timeout") {
        // Detach so the next command starts from a clean session instead of
        // waiting forever behind a stuck debugger command.
        resetSession(state);
        await chrome.debugger.detach({ tabId }).catch(() => undefined);
        throw new Error(
          `${method} timed out after ${Math.round(timeoutMs / 1000)}s; the debugger session was reset. ` +
            "Run snapshot again before retrying.",
        );
      }
      if (/not attached/i.test(String(error?.message))) {
        resetSession(state);
        if (!RETRY_SAFE_METHODS.has(method)) {
          throw new Error(
            `${method} was interrupted because the debugger detached; the action may have partially run. ` +
              "Run snapshot again and retry only if the page state needs it.",
          );
        }
        await ensureAttached(tabId);
        return withTimeout(raw(tabId, method, params), timeoutMs, method);
      }
      throw error;
    }
  };

  if (direct) return run();

  return enqueue(tabId, async () => {
    if (DIALOG_SAFE_METHODS.has(method)) return run();
    const command = run();
    command.catch(() => undefined); // the dialog may win the race
    let unsubscribe = () => {};
    const dialogOpened = new Promise((_, reject) => {
      unsubscribe = addEventSink(({ tabId: eventTabId, method: eventMethod }) => {
        if (eventTabId !== tabId || eventMethod !== "Page.javascriptDialogOpening") return;
        unsubscribe();
        const dialog = state.dialog;
        const detail = dialog?.message ? ` ("${String(dialog.message).slice(0, 160)}")` : "";
        reject(
          new Error(
            `The page opened a JavaScript ${dialog?.type ?? "dialog"} dialog${detail}. ` +
              "The triggering action may have run. Call the dialog tool with action \"accept\" or \"dismiss\" to continue.",
          ),
        );
      });
    });
    try {
      return await Promise.race([command, dialogOpened]);
    } finally {
      unsubscribe();
    }
  });
}

export async function evaluate(
  tabId,
  expression,
  { awaitPromise = true, returnByValue = true, timeoutMs = 60000 } = {},
) {
  const result = await send(
    tabId,
    "Runtime.evaluate",
    { expression, returnByValue, awaitPromise },
    { timeoutMs },
  );
  if (result?.exceptionDetails) throw new Error(exceptionText(result.exceptionDetails));
  return result?.result ?? { type: "undefined" };
}

export async function callOn(tabId, objectId, functionDeclaration, args = [], { timeoutMs = 30000 } = {}) {
  const result = await send(
    tabId,
    "Runtime.callFunctionOn",
    {
      objectId,
      functionDeclaration,
      returnByValue: true,
      awaitPromise: true,
      arguments: args.map((value) => ({ value })),
    },
    { timeoutMs },
  );
  if (result?.exceptionDetails) throw new Error(exceptionText(result.exceptionDetails));
  return result?.result?.value;
}

export async function callOnElement(tabId, objectId, body, args = [], options = {}) {
  const declaration = `async function(...args) {
    if (!this.isConnected) throw new Error("the element is no longer in the document. Call inspect for current numbers.");
    ${body}
  }`;
  return callOn(tabId, objectId, declaration, args, options);
}

/**
 * Resolve a target to a remote object id in the isolated world.
 *   "@12"  element 12 of the latest page brief
 *   "@e12" ref e12 of the latest snapshot
 *   other  CSS selector (first match)
 */
export async function resolveTarget(tabId, target, label = "element") {
  if (typeof target === "number" && Number.isInteger(target)) target = `@${target}`;
  if (typeof target !== "string" || !target.trim()) {
    throw new Error(`${label}: target is required (@N from a page brief, @eN from snapshot, or a CSS selector)`);
  }
  await ensureAttached(tabId);
  const selector = target.trim();

  const briefId = /^@(\d+)$/.exec(selector);
  if (briefId) return briefElement(tabId, Number(briefId[1]), label);

  const snapshotRef = /^@e(\d+)$/.exec(selector);
  if (snapshotRef) {
    // Snapshot refs live in the isolated world (see snapshot.js), weakly held.
    const id = Number(snapshotRef[1]);
    const found = await evaluateIsolated(
      tabId,
      `(() => { const held = globalThis.__kwbSnap && globalThis.__kwbSnap.refs.get(${id}); return held ? held.deref() || "gone" : "unknown"; })()`,
      { returnByValue: false, objectGroup: ACTION_GROUP },
    );
    if (found?.objectId && found.subtype === "node") return found.objectId;
    if (found?.value === "gone") {
      throw new Error(`${label}: ref e${id} is no longer in the document. Run snapshot again.`);
    }
    throw new Error(`${label}: unknown ref e${id}. Refs come from the latest snapshot of this page; run snapshot.`);
  }
  if (selector.startsWith("@")) {
    throw new Error(`${label}: ${JSON.stringify(selector)} is not a target. Use @N from a page brief, @eN from snapshot, or a CSS selector.`);
  }

  const result = await evaluateIsolated(tabId, `document.querySelector(${JSON.stringify(selector)})`, {
    returnByValue: false,
    objectGroup: ACTION_GROUP,
  });
  if (!result?.objectId) {
    throw new Error(`${label}: no element matches selector ${JSON.stringify(selector)}`);
  }
  return result.objectId;
}

const ACTION_GROUP = "kwb-action";

async function briefElement(tabId, id, label) {
  const state = await ensureAttached(tabId);
  const brief = state.brief;
  if (!brief) {
    throw new Error(`${label}: @${id} is not from a current page brief for this tab. Call inspect to number the elements.`);
  }
  if (brief.docKey !== state.docKey) {
    throw new Error(`${label}: @${id} expired after a navigation. Call inspect to number the new page.`);
  }
  if (id < 1 || id > brief.count) {
    throw new Error(`${label}: @${id} does not exist; the latest page brief numbered @1-@${brief.count}. Call inspect again.`);
  }
  let result;
  try {
    result = await send(tabId, "Runtime.callFunctionOn", {
      objectId: brief.objectId,
      functionDeclaration: "function(index) { return this[index - 1] || null; }",
      arguments: [{ value: id }],
      returnByValue: false,
      objectGroup: ACTION_GROUP,
    });
  } catch (error) {
    if (STALE_OBJECT_RE.test(String(error?.message))) {
      state.brief = null;
      throw new Error(`${label}: @${id} expired because the page changed. Call inspect again.`);
    }
    throw error;
  }
  const objectId = result?.result?.objectId;
  if (!objectId || result.result.subtype === "null") {
    throw new Error(`${label}: @${id} is no longer available. Call inspect again.`);
  }
  return objectId;
}

/** Release element handles created for actions (bounded by brief/snapshot calls). */
export async function releaseActionHandles(tabId) {
  const state = tabs.get(tabId);
  if (!state?.attached) return;
  await send(tabId, "Runtime.releaseObjectGroup", { objectGroup: ACTION_GROUP }).catch(() => undefined);
}

/**
 * Execution context of an isolated world in the main frame. Internal scripts
 * run there so page scripts can neither see them nor tamper with the DOM
 * prototypes they use.
 */
export async function isolatedContextId(tabId) {
  const state = await ensureAttached(tabId);
  if (state.world && state.world.docKey === state.docKey) return state.world.contextId;
  if (!state.mainFrameId) {
    const tree = await send(tabId, "Page.getFrameTree");
    state.mainFrameId = tree?.frameTree?.frame?.id ?? null;
    if (!state.mainFrameId) throw new Error("cannot find the main frame of this tab");
  }
  const docKey = state.docKey;
  const created = await send(tabId, "Page.createIsolatedWorld", {
    frameId: state.mainFrameId,
    worldName: WORLD_NAME,
    grantUniveralAccess: false,
  });
  const contextId = created?.executionContextId;
  if (!Number.isInteger(contextId)) throw new Error("cannot create an isolated world for this page");
  state.world = { docKey, contextId };
  return contextId;
}

/** Runtime.evaluate in the isolated world, recreating it once if the page navigated. */
export async function evaluateIsolated(
  tabId,
  expression,
  { awaitPromise = true, returnByValue = true, timeoutMs = 60000, objectGroup, direct = false } = {},
) {
  for (let attempt = 0; ; attempt += 1) {
    const contextId = await isolatedContextId(tabId);
    let result;
    try {
      result = await send(
        tabId,
        "Runtime.evaluate",
        {
          expression,
          contextId,
          returnByValue,
          awaitPromise,
          ...(objectGroup ? { objectGroup } : {}),
        },
        { timeoutMs, direct },
      );
    } catch (error) {
      const state = tabs.get(tabId);
      if (attempt === 0 && STALE_CONTEXT_RE.test(String(error?.message))) {
        if (state) state.world = null;
        continue;
      }
      throw error;
    }
    if (result?.exceptionDetails) {
      const text = exceptionText(result.exceptionDetails);
      if (attempt === 0 && STALE_CONTEXT_RE.test(text)) {
        const state = tabs.get(tabId);
        if (state) state.world = null;
        continue;
      }
      throw new Error(text);
    }
    return result?.result ?? { type: "undefined" };
  }
}

/**
 * Resolve when the next CDP event matching `predicate` arrives on this tab, or
 * after `timeoutMs`. Subscribe before triggering the event to avoid races.
 * Resolves { event } or { timedOut: true } or { detached: true }; never rejects.
 */
export function waitForEvent(tabId, predicate, timeoutMs) {
  let unsubscribe = () => {};
  let timer = null;
  const promise = new Promise((resolve) => {
    const done = (value) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(value);
    };
    unsubscribe = addEventSink((event) => {
      if (event.tabId !== tabId) return;
      if (event.method === "kwb.detached") done({ detached: true });
      else if (predicate(event)) done({ event });
    });
    timer = setTimeout(() => done({ timedOut: true }), Math.max(0, timeoutMs));
  });
  promise.cancel = () => {
    clearTimeout(timer);
    unsubscribe();
  };
  return promise;
}

// After DOMContentLoaded, how long to keep waiting for the load event. Slow
// images, ads, and trackers can hold the load event back for many seconds
// while the content an agent needs is already in the DOM.
export const LOAD_GRACE_MS = 3000;

/**
 * Wait for the current main-frame load to reach `until` ("load" or
 * "domcontentloaded"). For "load", stop waiting `graceMs` after
 * DOMContentLoaded and report `loading: true`. Call it once the load has
 * started (navSeq moved), so the milestones belong to the new document.
 * Resolves { loaded, loading? } | { timedOut } | { detached }.
 */
export async function waitForLoad(tabId, { until = "load", timeoutMs = 30000, graceMs = LOAD_GRACE_MS } = {}) {
  const state = tabs.get(tabId);
  if (!state) return { detached: true };
  const deadline = Date.now() + timeoutMs;
  const reached = () => (until === "domcontentloaded" ? state.domReady : state.loadFired);
  const stopped = (event) => event.method === "Page.frameStoppedLoading" && isMainFrame(state, event.params?.frameId);

  if (!reached() && !state.domReady) {
    const first = await waitForEvent(
      tabId,
      (event) => event.method === "Page.domContentEventFired" || event.method === "Page.loadEventFired" || stopped(event),
      deadline - Date.now(),
    );
    if (first.detached) return { detached: true };
    if (first.timedOut && !state.domReady) return { timedOut: true };
    // A download or a 204 stops loading without a new document.
    if (first.event && stopped(first.event)) return { loaded: true };
  }
  if (reached()) return { loaded: true };

  const second = await waitForEvent(
    tabId,
    (event) => event.method === "Page.loadEventFired" || stopped(event),
    Math.max(0, Math.min(graceMs, deadline - Date.now())),
  );
  if (second.detached) return { detached: true };
  if (second.event || state.loadFired) return { loaded: true };
  return { loaded: true, loading: true };
}

/** Navigation counters to compare against after an action (see settle). */
export function navMark(tabId) {
  const state = tabs.get(tabId);
  return { navSeq: state?.navSeq ?? 0, navRequests: state?.navRequests ?? 0 };
}

/**
 * After an action: give the page `quietMs` to request or start a main-frame
 * navigation; if one starts, wait for the new page. Only a load that started
 * after the mark counts: a page still loading from before is not "navigated".
 * `before` is a navMark (or a bare navSeq).
 */
export async function settle(tabId, before, { quietMs = 30, timeoutMs = 15000, graceMs = LOAD_GRACE_MS } = {}) {
  const state = tabs.get(tabId);
  if (!state) return { navigated: false };
  const navBefore = typeof before === "number" ? before : (before?.navSeq ?? state.navSeq);
  const requestsBefore = typeof before === "object" && before ? before.navRequests : state.navRequests;
  const started = () => state.navSeq !== navBefore;
  const requested = () => state.navRequests !== requestsBefore;
  if (!started()) {
    if (!requested()) {
      const signal = await waitForEvent(tabId, () => started() || requested(), quietMs);
      if (signal.detached) return { navigated: true, detached: true };
    }
    if (!started()) {
      if (!requested()) return { navigated: false };
      // Requested but not started yet (a beforeunload handler, a slow
      // dispatch). It may also never start (a download, a 204).
      const signal = await waitForEvent(tabId, () => started(), 3000);
      if (signal.detached) return { navigated: true, detached: true };
      if (!started()) return { navigated: false };
    }
  }
  const outcome = await waitForLoad(tabId, { timeoutMs, graceMs });
  return {
    navigated: true,
    ...(outcome.timedOut ? { timed_out: true } : {}),
    ...(outcome.loading ? { loading: true } : {}),
  };
}

export async function pageInfo(tabId) {
  const result = await evaluate(tabId, "({ url: location.href, title: document.title })");
  return {
    url: String(result?.value?.url ?? ""),
    title: String(result?.value?.title ?? ""),
  };
}

export async function handleDialog(tabId, { action = "accept", promptText } = {}) {
  const state = await ensureAttached(tabId);
  if (!state.dialog) throw new Error("no JavaScript dialog is open on this tab");
  const dialog = state.dialog;
  const accept = action !== "dismiss";
  const params = { accept };
  if (typeof promptText === "string") params.promptText = promptText;
  await send(tabId, "Page.handleJavaScriptDialog", params, { bypassDialog: true, direct: true });
  // Do not clear a second dialog that opened while this one was closing.
  if (state.dialog === dialog) state.dialog = null;
  return { success: true, action: accept ? "accept" : "dismiss" };
}

export async function detach(tabId) {
  const state = tabs.get(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    /* not attached */
  }
  if (state) resetSession(state);
}
