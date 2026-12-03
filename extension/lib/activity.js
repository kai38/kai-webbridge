// What a page does right after an action: the fetches it starts and the DOM
// updates that follow. Used by batch so the brief it returns shows the result
// of the last click, not the moment before the page reacted.
import { addEventSink, evaluateIsolated, send } from "./cdp.js";
import { isCapturing } from "./network.js";
import { sleep } from "./util.js";

// Request types whose completion usually changes what the page shows. Images,
// fonts, media, beacons, and streams (EventSource, WebSocket) are ignored;
// documents are navigations, which are tracked separately.
const WATCHED_TYPES = new Set(["XHR", "Fetch", "Script"]);
// Attributes that change what is interactive or visible. Style churn from
// animations is left out so it does not look like an unfinished update.
const OBSERVED_ATTRIBUTES = ["class", "hidden", "disabled", "aria-hidden", "aria-expanded", "aria-busy", "open"];

const watches = new Map();

addEventSink(({ tabId, method, params }) => {
  const watch = watches.get(tabId);
  if (!watch) return;
  if (method === "Network.requestWillBeSent") {
    if (!WATCHED_TYPES.has(params?.type) || watch.inflight.has(params.requestId)) return;
    watch.inflight.add(params.requestId);
    watch.requests += 1;
    watch.notify();
  } else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") {
    if (watch.inflight.delete(params?.requestId)) watch.notify();
  } else if (method === "kwb.detached" || method === "Page.frameNavigated") {
    if (method === "kwb.detached" || params?.frame?.parentId === undefined) {
      watch.inflight.clear();
      watch.notify();
    }
  }
});

const INSTALL_OBSERVER = `(() => {
  const g = globalThis;
  if (g.__kwbObserver) g.__kwbObserver.disconnect();
  g.__kwbLastMutation = performance.now();
  g.__kwbObserver = new MutationObserver(() => { g.__kwbLastMutation = performance.now(); });
  g.__kwbObserver.observe(document, {
    subtree: true, childList: true, characterData: true,
    attributes: true, attributeFilter: ${JSON.stringify(OBSERVED_ATTRIBUTES)},
  });
  return true;
})()`;
const SINCE_MUTATION = `(globalThis.__kwbLastMutation === undefined ? 1e9 : performance.now() - globalThis.__kwbLastMutation)`;
const REMOVE_OBSERVER = `(() => { const g = globalThis; if (g.__kwbObserver) g.__kwbObserver.disconnect(); delete g.__kwbObserver; delete g.__kwbLastMutation; return true; })()`;

/**
 * Start watching a tab's requests and DOM mutations. Network events are
 * enabled only for the watch (unless a network capture already has them on).
 */
export async function startWatch(tabId) {
  const watch = {
    tabId,
    inflight: new Set(),
    requests: 0,
    listeners: new Set(),
    networkEnabled: false,
    notify() {
      for (const listener of this.listeners) listener();
    },
  };
  const previous = watches.get(tabId);
  if (previous) stopWatch(previous);
  watches.set(tabId, watch);
  const [network] = await Promise.allSettled([
    isCapturing(tabId) ? Promise.resolve(false) : send(tabId, "Network.enable", {}, { timeoutMs: 5000 }).then(() => true),
    evaluateIsolated(tabId, INSTALL_OBSERVER, { timeoutMs: 5000 }),
  ]);
  watch.networkEnabled = network.status === "fulfilled" && network.value === true;
  return watch;
}

export function stopWatch(watch) {
  if (watches.get(watch.tabId) === watch) watches.delete(watch.tabId);
  watch.listeners.clear();
  // Cleanup bypasses the tab queue so the brief that follows does not wait on it.
  if (watch.networkEnabled && !isCapturing(watch.tabId)) {
    void send(watch.tabId, "Network.disable", {}, { timeoutMs: 5000, direct: true }).catch(() => undefined);
  }
  void evaluateIsolated(watch.tabId, REMOVE_OBSERVER, { timeoutMs: 5000, direct: true }).catch(() => undefined);
}

function untilChange(watch, ms) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      watch.listeners.delete(done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    watch.listeners.add(done);
  });
}

/**
 * Wait until the requests the page started since the watch began have
 * finished (at most `networkMs`), then until the DOM has been quiet for
 * `quietMs` (at most `domMs`). Polling runs in the extension: page timers are
 * throttled in background tabs.
 */
export async function waitForIdle(watch, { networkMs = 3000, quietMs = 50, domMs = 1000 } = {}) {
  const started = Date.now();
  while (watch.inflight.size > 0 && Date.now() - started < networkMs) {
    await untilChange(watch, networkMs - (Date.now() - started));
  }
  const network = { requests: watch.requests, pending: watch.inflight.size };
  const domStart = Date.now();
  while (Date.now() - domStart < domMs) {
    let since;
    try {
      since = Number((await evaluateIsolated(watch.tabId, SINCE_MUTATION, { timeoutMs: 2000 }))?.value);
    } catch {
      break;
    }
    if (!Number.isFinite(since) || since >= quietMs) break;
    await sleep(Math.max(10, Math.min(quietMs - since, domMs - (Date.now() - domStart))));
  }
  return { ...network, waitedMs: Date.now() - started };
}
