export const DEFAULT_SERVER_URL = "ws://127.0.0.1:10087/ws";

const BROWSER_EPOCH_RE = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Identifies this browser run. chrome.storage.session survives service-worker
 * restarts but is cleared when the browser exits, so a new epoch means every
 * persisted tab id belongs to a previous browser session.
 */
export async function getBrowserEpoch() {
  try {
    const raw = await chrome.storage.session.get("browserEpoch");
    if (typeof raw.browserEpoch === "string" && BROWSER_EPOCH_RE.test(raw.browserEpoch)) {
      return raw.browserEpoch;
    }
  } catch {
    /* storage.session is unavailable; fall through */
  }
  const epoch = crypto.randomUUID();
  try {
    await chrome.storage.session.set({ browserEpoch: epoch });
  } catch {
    /* keep the in-memory epoch for this worker */
  }
  return epoch;
}

export async function getSettings() {
  const raw = await chrome.storage.local.get(["serverUrl", "token", "autoConnect", "clientId", "sidePanelDefault"]);
  let clientId = raw.clientId;
  if (typeof clientId !== "string" || !clientId) {
    clientId = crypto.randomUUID();
    await chrome.storage.local.set({ clientId });
  }
  return {
    serverUrl: typeof raw.serverUrl === "string" && raw.serverUrl ? raw.serverUrl : DEFAULT_SERVER_URL,
    token: typeof raw.token === "string" ? raw.token : "",
    autoConnect: raw.autoConnect !== false,
    sidePanelDefault: raw.sidePanelDefault !== false,
    clientId,
  };
}

export async function saveSettings(patch) {
  const allowed = {};
  if (typeof patch.serverUrl === "string") allowed.serverUrl = patch.serverUrl.trim();
  if (typeof patch.token === "string") allowed.token = patch.token;
  if (typeof patch.autoConnect === "boolean") allowed.autoConnect = patch.autoConnect;
  if (typeof patch.sidePanelDefault === "boolean") allowed.sidePanelDefault = patch.sidePanelDefault;
  await chrome.storage.local.set(allowed);
  return getSettings();
}
