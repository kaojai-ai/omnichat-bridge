import { capturePage, forwardMessages } from "./lib/line-personal-forward.js";
import { LINE_PERSONAL_ORIGINS } from "./lib/line-personal.js";
import { permissionPatterns } from "./lib/permission-patterns.js";
import { initializeConnectionPage } from "./lib/connection-page.js";
import { BaseClient } from "@evex-dev/linejs/base";
import QRCode from "qrcode";
import { createBrowserFetch } from "./lib/line-personal-fetch.js";
import { accountPaused, setAccountPaused, clearPersonalSessions, personalSessionStorage } from "./lib/line-personal-storage.js";
import { personalMessage } from "./lib/line-personal-message.js";
import { uploadPersonalMedia } from "./lib/line-personal-media.js";
import { OMNICHAT_MEDIA_LIMITS } from "./lib/omnichat-media-upload.js";
import { sendPersonalImage, sendPersonalText } from "./lib/provider-text-send.js";
import { personalCommandClient } from "./lib/line-personal-command.js";
import { createPersonalProfiles } from "./lib/line-personal-profiles.js";
import { STORAGE, hasLocalConsent, readStorage } from "./lib/storage.js";

const ui = Object.fromEntries(["status", "authorization", "qr", "pin", "pin-help", "account", "name", "id", "copy", "connect", "disconnect", "delete-account", "reconnect", "countdown"].map((name) => [name, document.getElementById(`personal-${name}`)]));
const requestedAccount = new URL(location.href).searchParams.get("account");
const scope = /^u[a-f0-9]{32}$/i.test(requestedAccount ?? "") ? requestedAccount : "setup";
const tab = await chrome.tabs.getCurrent();
let session = null;
let stopping = false;
let port;
let batchAck = false;
let closed = false;
const receipts = new Map();
const pauseChannel = new BroadcastChannel("omnichat-line-personal-pause");
pauseChannel.onmessage = ({ data }) => {
  if (data && session?.base?.profile?.mid === data) {
    void disconnect({ peerPause: true }).catch(reportStorageFailure);
  }
};
const active = (value) => Boolean(value && session === value && !value.controller.signal.aborted);
const report = (text, error = false, ready = false, loading = false) => {
  if (ui.status.textContent !== text) ui.status.textContent = text;
  ui.status.dataset.loading = String(loading);
  ui.status.dataset.state = error ? "error" : ready ? "ready" : "neutral";
};

function connectPort() {
  if (closed) return;
  batchAck = false;
  port = chrome.runtime.connect({ name: "omnichat-provider-tab" });
  port.onMessage.addListener((request) => {
    if (request?.kind === "provider_registered") {
      batchAck = request.batch_ack === true;
      return changed();
    }
    if (request?.kind !== "provider_request") return;
    void handle(request.message).then((result) => port.postMessage({ kind: "provider_response", id: request.id, result }))
      .catch(() => { try { port.postMessage({ kind: "provider_response", id: request.id, result: { ok: false, error: "LINE Personal operation failed." } }); } catch {} });
  });
  port.onDisconnect.addListener(() => {
    batchAck = false;
    if (!closed) setTimeout(connectPort, 1_000);
  });
  port.postMessage({ kind: "register_provider_tab", tab_id: tab.id });
}
function changed() { try { port.postMessage({ kind: "provider_state_changed" }); } catch {} }
async function configured(value = session) {
  const stored = await readStorage([STORAGE.config, STORAGE.consent, STORAGE.unattendedRecovery]);
  if (value) value.unattended = stored[STORAGE.unattendedRecovery] === true;
  if (!value?.base.profile?.mid || !hasLocalConsent(stored[STORAGE.consent])) return undefined;
  return stored[STORAGE.config]?.accounts?.find((account) =>
    account.provider === "line_personal" && account.provider_account_id === value.base.profile.mid && account.enabled !== false);
}
function status() {
  const verified = Boolean(session?.ready && session.base.profile?.mid && active(session));
  const fresh = verified && Boolean(session.lastSuccessfulSyncAt)
    && Date.now() - session.lastSuccessfulSyncAt < 195_000 && !session.stalledSince;
  // A profile check verifies the sender, never a successful inbound poll.
  const canSend = verified && !session.stalledSince && !session.unconfigured
    && session.senderVerifiedAt && Date.now() - session.senderVerifiedAt < 220_000;
  return {
    ok: verified, provider: "line_personal", account_access_verified: verified,
    current_provider_account_id: verified ? session.base.profile.mid : null,
    accessible_account_ids: verified ? [session.base.profile.mid] : [],
    realtime_connected: fresh, provider_check_outcome: verified ? "verified" : "unknown",
    send_verified_at: canSend ? new Date().toISOString() : null,
    last_provider_check_at: fresh ? new Date().toISOString() : null,
    last_successful_poll_at_by_account: active(session) && session.lastSuccessfulSyncAt
      ? { [session.base.profile.mid]: new Date(session.lastSuccessfulSyncAt).toISOString() } : {},
    capabilities: { account_detection: true, message_recovery: true, send_text: true, send_image: true },
  };
}
async function account() {
  if (!session?.ready || !active(session)) return { ok: false, error: "Connect LINE Personal first." };
  const profile = session.base.profile;
  const result = { provider: "line_personal", provider_account_id: profile.mid, display_name: profile.displayName || "LINE Personal" };
  await chrome.runtime.sendMessage({ type: "accounts_detected", provider: "line_personal", accounts: [result] });
  return { ok: true, accounts: [result] };
}
async function prepareMessage(value, raw, captureMethod, captureSignal, config) {
  if (!active(value)) throw new DOMException("Connection stopped", "AbortError");
  if (raw.from === value.base.profile.mid && value.replyInFlight) await value.replyInFlight;
  const normalized = await personalMessage(value.base, raw, value.base.profile.mid, captureMethod, async (media, kind) => {
    const signal = AbortSignal.any([value.controller.signal, captureSignal, AbortSignal.timeout(20_000)]);
    const assertUploadScope = async () => {
      const current = await configured(value);
      signal.throwIfAborted();
      if (!active(value) || !current || current.tenant_id !== config.tenant_id ||
        current.api_url !== config.api_url || current.events_url !== config.events_url ||
        current.image_server_url !== config.image_server_url || current.hmac_secret !== config.hmac_secret) throw new Error("LINE_PERSONAL_MEDIA_SCOPE_CHANGED");
    };
    let httpStatus;
    try {
      await assertUploadScope();
      const client = personalCommandClient(value.base, signal, {
        maxObsBytes: OMNICHAT_MEDIA_LIMITS[kind] + 65_536,
        imageServerUrl: config.image_server_url,
        maxImageBytes: OMNICHAT_MEDIA_LIMITS.image,
      });
      const storedMedia = await uploadPersonalMedia(client, media, kind, config, signal, assertUploadScope);
      if (storedMedia) return storedMedia;
    } catch (error) {
      if (Number.isInteger(error?.httpStatus) && error.httpStatus >= 100 && error.httpStatus <= 599) {
        httpStatus = error.httpStatus;
      }
    }
    if (captureSignal.aborted) captureSignal.throwIfAborted();
    if (active(value)) void chrome.runtime.sendMessage({
      type: "record_log", area: "provider", level: "warn", event: "personal_media_unavailable",
      details: { provider: "line_personal", capture_method: captureMethod, http_status: httpStatus },
    }).catch(() => {});
  });
  const message = await value.profiles.enrich(normalized, value.base.profile.mid);
  if (!message || !active(value)) return;
  const correlation = receipts.get(message.id);
  if (correlation) message.client_message_id = correlation;
  return message;
}

async function queue(value, raw, method, signal = value.controller.signal, progress) {
  const began = Date.now();
  const config = await configured(value);
  if (!config) throw new Error("ACCOUNT_NOT_CONFIGURED");
  return forwardMessages(raw, {
    signal,
    progress: () => {
      if (method === "realtime_socket") value.progress = Date.now();
      progress?.();
    },
    prepare: item => prepareMessage(value, item, method, signal, config),
    enqueue: async messages => {
      const send = async items => {
        const current = await configured(value);
        signal.throwIfAborted();
        if (!active(value) || !current || current.tenant_id !== config.tenant_id ||
            current.events_url !== config.events_url || current.api_url !== config.api_url ||
            current.image_server_url !== config.image_server_url || current.hmac_secret !== config.hmac_secret) {
          throw new Error("LINE_PERSONAL_SCOPE_CHANGED");
        }
        return chrome.runtime.sendMessage({ type: "queue_messages", provider: "line_personal", messages: items, flush: true });
      };
      const result = await capturePage(messages, { send, signal, batchAck });
      if (result?.ok && result.accepted === messages.length && method === "realtime_socket") {
        const newest = Math.max(...messages.map(message => Date.parse(message.event_timestamp)));
        value.capture = {
          count: messages.length, newest, pending: result.pending,
          duration: Date.now() - began, backlog: false,
        };
      }
      return result;
    },
  });
}

function requestLinePersonalAccess() {
  return chrome.permissions.request({ origins: permissionPatterns(LINE_PERSONAL_ORIGINS) });
}

function waitForReconnect(signal, delayMs) {
  let deadline = Date.now() + delayMs;
  const updateCountdown = () => {
    ui.countdown.textContent = `Retrying in ${Math.max(1, Math.ceil((deadline - Date.now()) / 1_000))}s`;
  };
  updateCountdown();
  ui.countdown.hidden = false;
  ui.reconnect.hidden = false;
  return new Promise((resolve) => {
    let timer = setTimeout(() => finish(false), delayMs);
    const ticker = setInterval(updateCountdown, 250);
    const abort = () => finish(false);
    function finish(restart) {
      clearTimeout(timer);
      clearInterval(ticker);
      signal.removeEventListener("abort", abort);
      ui.reconnect.removeEventListener("click", reconnect);
      ui.countdown.hidden = true;
      ui.reconnect.hidden = true;
      resolve(restart);
    }
    signal.addEventListener("abort", abort, { once: true });
    async function reconnect() {
      ui.reconnect.disabled = true;
      clearTimeout(timer);
      try {
        if (await requestLinePersonalAccess()) {
          if (!signal.aborted) finish(true);
          return;
        }
        if (!signal.aborted) report("Allow LINE access to reconnect this account.", true);
      } catch {
        if (!signal.aborted) report("Could not request LINE access. Try Reconnect now again.", true);
      } finally {
        ui.reconnect.disabled = false;
      }
      if (signal.aborted) return;
      deadline = Date.now() + delayMs;
      updateCountdown();
      timer = setTimeout(() => finish(false), delayMs);
    }
    ui.reconnect.addEventListener("click", reconnect);
  });
}

function requiresNewLogin(error) {
  const code = error?.data?.code ?? error?.data?.e?.code;
  return error?.httpStatus === 401 || error?.name === "NotAuthorized"
    || code === "NOT_AUTHORIZED_DEVICE" || code === "AUTHENTICATION_FAILED";
}

function logConnectionFailure(stage, error, attempt = 1, traceId) {
  const reasons = new Map([
    ["QUEUE_PROTOCOL_MISMATCH", "queue_protocol_mismatch"],
    ["MESSAGE_QUEUE_UNAVAILABLE", "queue_ack_failed"],
    ["MESSAGE_NORMALIZATION_FAILED", "normalization_failed"],
    ["LINE_PERSONAL_SCOPE_CHANGED", "scope_changed"],
    ["ACCOUNT_NOT_CONFIGURED", "account_not_configured"],
  ]);
  const details = {
    diagnostic_version: 1, provider: "line_personal", operation: "poll", stage, attempt,
    reason_code: reasons.get(error?.message) ?? (requiresNewLogin(error) ? "login_required" : stage),
    http_status: error?.httpStatus, error_name: error?.name,
    extension_version: chrome.runtime.getManifest?.().version,
    request_id: traceId,
  };
  const emit = event => chrome.runtime.sendMessage({
    type: "record_log", area: "provider", level: attempt >= 3 ? "error" : "warn", event, details,
  });
  void emit("personal_connection_failure").then(result => {
    if (result?.ok === false) return emit("recovery_batch_failed");
  }).catch(() => {});
}

async function waitAfterFailure(value) {
  const delay = value.retryDelay ?? 2_000;
  value.retryDelay = Math.min(delay * 2, 30_000);
  return waitForReconnect(value.controller.signal, delay);
}

async function poll(value) {
  const saved = await value.storage.get("syncRevisions");
  const revisions = saved ?? { revision: 0, globalRev: 0, individualRev: 0 };
  let failures = 0;
  while (active(value)) {
    let stage = "storage";
    try {
      value.unconfigured = !await configured(value);
      if (value.unconfigured) {
        report("Connected locally. Copy this account ID into your LINE Personal configuration to enable forwarding.");
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        continue;
      }
      value.forwardStartedAt ??= Date.now();
      if (!value.bootstrapRequested && !await value.storage.get("bootstrapDone")) {
        value.bootstrapRequested = true;
        void chrome.runtime.sendMessage({ type: "sync_account", provider: "line_personal", provider_account_id: value.base.profile.mid, tab_id: tab.id })
          .then((result) => result?.ok && active(value) && value.storage.set("bootstrapDone", true))
          .catch(() => {
            if (active(value) && value.ready) report("Connected. Recent history is unavailable; use Sync messages to retry.", true);
          });
      }
      stage = "provider_poll";
      const pollStarted = Date.now();
      let response;
      try {
        response = await value.base.talk.sync({ ...revisions, limit: 100 });
      } catch (error) {
        if (!active(value)) return;
        // LINEJS aborts quiet /SYNC4 calls locally after 180s. Verify the
        // signed-in identity independently before polling the same cursor again.
        if (error?.name !== "TimeoutError" || Date.now() - pollStarted < 180_000
            || value.stalledSince || value.capture?.backlog) throw error;
        const profile = await value.base.talk.getProfile();
        if (!active(value)) return;
        if (!profile?.mid || profile.mid !== value.base.profile.mid) throw new Error("ACCOUNT_MISMATCH");
        value.senderVerifiedAt = Date.now();
        value.idleVerified = true;
        report("LINE sign-in verified. Waiting for the next sync response.");
        heartbeat();
        changed();
        continue;
      }
      if (!active(value)) return;
      stage = "poll_batch_persist";
      const previousRevision = revisions.revision;
      const next = { ...revisions };
      if (response.fullSyncResponse?.nextRevision != null) next.revision = response.fullSyncResponse.nextRevision;
      const operations = response.operationResponse;
      if (operations?.globalEvents?.lastRevision != null) next.globalRev = operations.globalEvents.lastRevision;
      if (operations?.individualEvents?.lastRevision != null) next.individualRev = operations.individualEvents.lastRevision;
      const batch = [];
      for (const event of operations?.operations ?? []) {
        if (!active(value)) return;
        if (["RECEIVE_MESSAGE", "SEND_MESSAGE"].includes(event.type)) {
          const created = Number(event.message?.createdTime);
          if (!event.message || (!saved && (!Number.isFinite(created) || created <= 0))) {
            throw new Error("MESSAGE_NORMALIZATION_FAILED");
          }
          // Only the first sync deliberately excludes pre-bootstrap history.
          if (saved || created >= value.forwardStartedAt) batch.push(event.message);
        }
        if (event.revision != null) next.revision = event.revision;
      }
      if (batch.length) {
        if (!failures && !value.stalledSince) value.preparingSince = Date.now();
        await queue(value, batch, "realtime_socket");
      }
      if (!active(value)) return;
      stage = "poll_cursor_save";
      await value.storage.set("syncRevisions", next);
      if (!active(value)) return;
      if (value.capture) {
        value.capture.backlog = operations?.operations?.length === 100 && Date.now() - value.capture.newest > 60_000;
      }
      value.preparingSince = null;
      if (batch.length && String(next.revision) === String(previousRevision)) value.stalledSince ??= Date.now();
      else value.stalledSince = null;
      Object.assign(revisions, next); // Advance only after queue acceptance and durable cursor storage.
      value.ready = true;
      const recovering = !value.lastSuccessfulSyncAt || failures || Date.now() - value.lastSuccessfulSyncAt > 180_000;
      value.lastSuccessfulSyncAt = Date.now();
      value.senderVerifiedAt = value.lastSuccessfulSyncAt;
      value.idleVerified = false;
      if (recovering) heartbeat();
      value.retryDelay = 2_000;
      failures = 0;
      value.failureTrace = undefined;
      changed();
      report("Connected. Incoming messages and replies use your configured server.", false, true);
      if (batch.length < 100 || value.stalledSince) await new Promise((resolve) => setTimeout(resolve, 250));
    } catch (error) {
      if (!active(value)) return;
      value.preparingSince = null;
      value.stalledSince ??= Date.now();
      value.failureTrace ??= globalThis.crypto?.randomUUID();
      value.ready = false;
      value.senderVerifiedAt = null;
      if (!failures) heartbeat();
      const loginRequired = stage === "provider_poll" && requiresNewLogin(error);
      failures++;
      const restart = failures >= 3;
      if (error?.message === "QUEUE_PROTOCOL_MISMATCH") batchAck = false;
      if (failures === 1 || restart || loginRequired) logConnectionFailure(stage, error, failures, value.failureTrace);
      if (loginRequired) value.lastSuccessfulSyncAt = null;
      changed();
      if (loginRequired) {
        // The setup tab can authorize a different account on the next QR scan.
        if (scope === "setup") await value.storage.clear();
        else await value.storage.delete("authToken");
        receipts.clear();
        if (!active(value)) return;
        ui.connect.textContent = "Reconnect LINE";
        report("LINE ended this session. Reconnect and scan the QR code in LINE.", true);
        return;
      }
      const problem = stage === "provider_poll" ? "LINE poll interrupted" :
        stage === "poll_batch_persist" ? "Message capture interrupted" : "Checkpoint save interrupted";
      report(problem + ". Retrying…", false, false, true);
      if (await waitAfterFailure(value) || (restart && active(value))) return true;
    }
  }
}

async function history(value, signal) {
  if (!active(value) || !await configured(value)) return { ok: false, error: "This LINE account is not configured." };
  signal.throwIfAborted();
  const reader = personalCommandClient(value.base, signal);
  const boxes = await reader.talk.getMessageBoxes({ messageBoxListRequest: { minChatId: "0", maxChatId: "0", activeOnly: false, messageBoxCountLimit: 10, withUnreadCount: false, lastMessagesPerMessageBoxCount: 25 }, syncReason: "INTERNAL" });
  const conversations = Array.isArray(boxes) ? boxes : boxes?.messageBoxes ?? [];
  const reportProgress = () => {
    try { port.postMessage({ kind: "provider_sync_activity", ...value.historyRequest }); } catch {}
  };
  let recovered = 0;
  for (const box of conversations.slice(0, 10)) {
    if (!active(value)) break;
    signal.throwIfAborted();
    const mid = box.id ?? box.mid;
    if (typeof mid !== "string") continue;
    const messages = box.lastMessages?.length ? box.lastMessages : await reader.talk.getRecentMessagesV2({ messageBoxId: mid, messagesCount: 25 });
    reportProgress();
    const page = (Array.isArray(messages) ? messages : messages?.messages ?? []).slice(-25);
    recovered += await queue(value, page, "history_recovery", signal, reportProgress);
  }
  const result = { ok: true, recovered, total_conversations: Math.min(conversations.length, 10), completed_conversations: Math.min(conversations.length, 10) };
  return result;
}

async function handle(message) {
  if (message?.type === "ping_v3") return { ok: true, bridge_protocol_version: 14, bridge_source: "omnichat-realtime-bridge-v4", recovery_watchdog_version: 1 };
  if (message?.type === "get_provider_status_v3") return status();
  if (message?.type === "detect_account_v3") return account();
  if (message?.type === "cancel_sync_v3") { session?.historyController?.abort(); return { ok: true }; }
  const value = session;
  if (!active(value) || !value.ready || message?.provider_account_id !== value.base.profile.mid) return { ok: false, error: "LINE account is not verified for this configuration.", dispatch_started: false };
  const config = await configured(value);
  if (!config) return { ok: false, error: "LINE account is not verified for this configuration.", dispatch_started: false };
  if (message.type === "sync_now_v3") {
    if (value.historyController) return { ok: false, error: "LINE history sync is already running." };
    const controller = new AbortController();
    value.historyController = controller;
    value.historyRequest = { provider: "line_personal", provider_account_id: value.base.profile.mid, request_id: message.request_id };
    void history(value, AbortSignal.any([controller.signal, value.controller.signal])).catch(() => ({ ok: false, error: "Could not sync recent LINE history." })).then((result) => {
      if (!active(value)) return;
      try { port.postMessage({ kind: "provider_sync_complete", ...value.historyRequest, result }); } catch {}
    }).finally(() => { value.historyController = null; value.historyRequest = null; });
    return { ok: true, started: true, request_id: message.request_id };
  }
  if (message.type !== "send_api_v3" || !["send_text", "send_image"].includes(message.command_type)) return { ok: false, error: "Unsupported LINE Personal operation.", dispatch_started: false };
  if (value.replyInFlight) return { ok: false, error: "A reply is already in progress.", dispatch_started: false, retryable: false };
  if (!Number.isFinite(message.deadline_at_ms) || Date.now() >= message.deadline_at_ms) return { ok: false, error: "Reply expired before sending.", dispatch_started: false, retryable: true };
  const signal = AbortSignal.any([value.controller.signal, AbortSignal.timeout(Math.max(1, message.deadline_at_ms - Date.now()))]);
  const task = (async () => {
    const command = personalCommandClient(value.base, signal);
    const input = {
      to: message.conversation_id, signal,
      allowUnsealedGroup: config.allow_unsealed_group_ids?.includes(message.conversation_id) === true,
    };
    const result = message.command_type === "send_image"
      ? await sendPersonalImage(command, {
        ...input,
        image: new Blob([Uint8Array.from(atob(message.image_base64 ?? ""), (char) => char.charCodeAt(0))], { type: message.image_type }),
      })
      : await sendPersonalText(command, { ...input, text: message.text, receipt: true });
    if (result.provider_message_id && message.client_message_id) {
      receipts.set(result.provider_message_id, message.client_message_id);
      if (receipts.size > 1_000) receipts.delete(receipts.keys().next().value);
    }
    return {
      ok: result.status === "accepted", ...(result.provider_message_id ? { provider_message_id: result.provider_message_id } : {}),
      dispatch_started: result.status !== "not_dispatched", uncertain: result.status === "uncertain", retryable: false,
      execution_stage: result.stage,
      ...(result.status !== "accepted" ? {
        error: result.code,
        error_code: result.code,
        diagnostics: {
          diagnostic_version: 1,
          provider: "line_personal",
          operation: "send",
          stage: result.diagnostic_stage ?? result.stage,
          ...(result.provider_code ? { native_error_code: result.provider_code } : {}),
        },
      } : {}),
    };
  })();
  value.replyInFlight = task;
  try { return await task; } finally { if (value.replyInFlight === task) value.replyInFlight = null; }
}

function isTransientConnectionError(error) {
  return [404, 408, 429].includes(error?.httpStatus) || (error?.httpStatus >= 500 && error.httpStatus <= 599)
    || error?.name === "TypeError" || error?.name === "TimeoutError";
}

function connectionFailureMessage(stage, error) {
  // Never display raw SDK messages, response bodies, URLs or credentials.
  const status = error?.httpStatus;
  const reason = Number.isInteger(status) && status >= 400 && status <= 599 ? `HTTP ${status}`
    : ["TimeoutError", "NotAuthorized", "E2EEKeyMismatch", "NoE2EEKey"].includes(error?.name) ? error.name
    : error?.name === "TypeError" ? "network or browser failure" : "connection failed";
  return `LINE ${stage} failed (${reason}). Click Connect to try again.`;
}

async function start(value) {
  const storage = value.storage ?? await personalSessionStorage(scope);
  if (!active(value)) return;
  const controller = value.controller;
  value.storage = storage;
  // Use direct HTTPS RPC: the extra /enc gateway returns 404 (LINEJS #280).
  // TLS and LINE message E2EE remain enabled.
  const base = new BaseClient({ device: "ANDROIDSECONDARY", legy: { encrypted: false }, storage, fetch: createBrowserFetch(controller.signal) });
  value.base = base;
  value.profiles = createPersonalProfiles({ signal: controller.signal,
    loadContact: (mid, signal) => personalCommandClient(base, signal).talk.getContact({ mid }),
    loadChat: (chatMid, signal) => personalCommandClient(base, signal).talk.getChat({ chatMid }) });
  base.on("update:authtoken", (token) => { if (active(value)) { base.authToken = token; void storage.set("authToken", token).catch(() => { value.ready = false; changed(); }); } });
  base.on("qrcall", (url) => {
    if (!active(value)) return;
    ui.authorization.hidden = false;
    ui.qr.hidden = false; ui.pin.hidden = true; ui["pin-help"].hidden = true;
    void QRCode.toCanvas(ui.qr, url, { width: 280, margin: 2 }).catch(() => report("Could not display the QR code. Reconnect and try again.", true));
  });
  base.on("pincall", (pin) => { if (active(value) && /^\d{4,8}$/.test(String(pin))) { ui.qr.hidden = true; ui.pin.hidden = false; ui.pin.textContent = String(pin); ui["pin-help"].hidden = false; } });
  let stage = "session";
  try {
    const token = await storage.get("authToken");
    if (!active(value)) return;
    if (!token && value.recovering) {
      ui.connect.textContent = "Reconnect LINE";
      report("LINE needs a new sign-in. Reconnect and scan the QR code in LINE.", true);
      return;
    }
    stage = token ? "saved login" : "QR login";
    if (token) await base.loginProcess.login({ authToken: token });
    else {
      await base.loginProcess.withQrCode({});
      stage = "profile";
      await base.loginProcess.ready();
    }
    if (!active(value)) return;
    const profile = base.profile;
    if (!profile?.mid || (scope !== "setup" && profile.mid !== scope)) { await storage.clear(); throw new Error("ACCOUNT_MISMATCH"); }
    stage = "pause state";
    if (scope === "setup") await storage.set("recoveryAccount", profile.mid);
    if (await accountPaused(profile.mid)) {
      ui.connect.textContent = "Reconnect LINE";
      report("Paused. Reconnect LINE to resume from the saved checkpoint.");
      return;
    }
    if (!active(value)) return;
    ui["delete-account"].hidden = false;
    value.ready = true;
    value.senderVerifiedAt = Date.now();
    ui.authorization.hidden = true; ui.pin.textContent = "";
    ui.account.hidden = false; ui.name.textContent = profile.displayName || "LINE Personal"; ui.id.textContent = profile.mid;
    stage = "configuration";
    const isConfigured = Boolean(await configured(value));
    if (!isConfigured || !value.recovering || value.lastSuccessfulSyncAt === null) {
      report(isConfigured ? "Signed in. Waiting for the first LINE poll…" : "Connected locally. Copy this account ID into your LINE Personal configuration to enable forwarding.", false, false, isConfigured);
    }
    stage = "account registration";
    await account(); changed();
    stage = "sync";
    heartbeat();
    return await poll(value);
  } catch (error) {
    if (active(value)) {
      if (value.recovering && stage === "saved login") {
        logConnectionFailure("saved_login", error);
        if (isTransientConnectionError(error)) {
          report("LINE sign-in interrupted. Reconnecting…", false, false, true);
          await waitAfterFailure(value);
          return active(value);
        }
      }
      // QR authorization may already have produced a valid token. Keep it
      // for transport outages. Invalid keys still clear.
      if (stage !== "sync" && stage !== "pause state" && !isTransientConnectionError(error)) await storage.clear();
      report(connectionFailureMessage(stage, error), true);
    }
  } finally {
    controller.abort(); base.authToken = "";
  }
}

async function runConnection(value) {
  try {
    while (await start(value)) {
      if (closed || session !== value) return;
      value = session = {
        controller: new AbortController(),
        storage: value.storage,
        recovering: true,
        retryDelay: value.retryDelay,
        ready: false,
        lastSuccessfulSyncAt: null,
        stalledSince: value.stalledSince,
        failureTrace: value.failureTrace,
        forwardStartedAt: value.forwardStartedAt,
        bootstrapRequested: value.bootstrapRequested,
      };
      report("Reconnecting to LINE…", false, false, true);
    }
  } finally {
    if (session === value) {
      value.controller.abort();
      session = null;
      ui.connect.hidden = false;
      ui.connect.disabled = false;
      ui.disconnect.hidden = true;
      changed();
    }
  }
}

async function disconnect({ erase = false, revokeConsent = false, peerPause = false } = {}) {
  if (stopping && !revokeConsent) return;
  stopping = true;
  const value = session;
  session = null;
  value?.controller.abort();
  receipts.clear();
  changed();
  ui.account.hidden = true;
  ui.authorization.hidden = true;
  ui.pin.textContent = "";
  ui.connect.disabled = true;
  ui.disconnect.hidden = true;
  try {
    if (!erase && !revokeConsent && !peerPause) {
      const id = scope === "setup"
        ? value?.base?.profile?.mid || await (await personalSessionStorage(scope)).get("recoveryAccount") : scope;
      if (id) {
        await setAccountPaused(id, true);
        pauseChannel.postMessage(id);
      }
    }
    await navigator.locks.request(`omnichat-line-personal:${scope}`, async () => {
      if (revokeConsent) {
        await clearPersonalSessions();
      } else {
        const storage = await personalSessionStorage(scope);
        if (erase) await storage.clear();
        else await storage.set("paused", true);
      }
    });
    ui["delete-account"].hidden = erase || revokeConsent;
    ui.connect.textContent = erase || revokeConsent ? "Connect LINE" : "Reconnect LINE";
    report(erase || revokeConsent ? "Local LINE account data removed." : "Paused. Reconnect LINE to resume from the saved checkpoint.");
  } finally {
    stopping = false;
    ui.connect.hidden = false;
    ui.connect.disabled = false;
  }
}

function reportStorageFailure(error) {
  logConnectionFailure("storage", error);
  report("Could not access the saved LINE session. Try again.", true);
}

const requireConsent = await initializeConnectionPage({
  onConsentRevoked: () => {
    void disconnect({ revokeConsent: true }).catch(reportStorageFailure);
  },
});

async function connect({ resume = false } = {}) {
  if (session || stopping || closed) return;
  const origins = permissionPatterns(LINE_PERSONAL_ORIGINS);
  const granted = resume
    ? await chrome.permissions.contains({ origins })
    : await requestLinePersonalAccess();
  if (!granted) {
    if (!resume) report("Allow LINE access to connect this account.", true);
    return;
  }
  if (!await requireConsent() || session || closed) return;

  await navigator.locks.request(`omnichat-line-personal:${scope}`, { ifAvailable: true }, async (lock) => {
    if (!lock) {
      if (!resume) report("This account already has a connection tab open.", true);
      return;
    }
    if (closed || stopping || !await requireConsent()) return;
    const storage = await personalSessionStorage(scope);
    const owner = scope === "setup" ? await storage.get("recoveryAccount") : scope;
    if (resume) {
      const paused = owner ? await accountPaused(owner) : await storage.get("paused");
      const hasSavedAccount = paused || Boolean(await storage.get("authToken")) || Boolean(await storage.get("syncRevisions"));
      if (hasSavedAccount) ui["delete-account"].hidden = false;
      if (paused) {
        ui.connect.textContent = "Reconnect LINE";
        report("Paused. Reconnect to continue from the last polling checkpoint.");
        return;
      }
      if (!await storage.get("authToken")) return;
    }
    if (closed || stopping || !await requireConsent()) return;
    if (!resume && owner) await setAccountPaused(owner, false);
    if (!resume && await storage.get("paused")) await storage.delete("paused");
    if (closed || stopping) return;

    const value = {
      controller: new AbortController(),
      storage,
      recovering: resume,
      ready: false,
      lastSuccessfulSyncAt: null,
    };
    session = value;
    ui.connect.hidden = true;
    ui.disconnect.hidden = false;
    report(resume ? "Restoring LINE sign-in…" : "Connecting to LINE…", false, false, true);
    await runConnection(value);
  });
}

ui.connect.addEventListener("click", () => { void connect().catch(reportStorageFailure); });
ui.disconnect.addEventListener("click", () => { void disconnect().catch(reportStorageFailure); });
ui["delete-account"].addEventListener("click", () => {
  if (!window.confirm("Delete this LINE account from this browser? Its saved sign-in and polling checkpoint will be removed.")) return;
  void disconnect({ erase: true }).catch(reportStorageFailure);
});
ui.copy.addEventListener("click", () => { if (session?.base?.profile?.mid) void navigator.clipboard.writeText(session.base.profile.mid); });
window.addEventListener("beforeunload", (event) => {
  // Unattended recovery must never wait on a browser confirmation.
  if (!active(session) || session.unattended) return;
  if (Date.now() - (session.stalledSince || session.lastSuccessfulSyncAt || started) >= 195_000) return;
  event.preventDefault();
  event.returnValue = true;
});
window.addEventListener("pagehide", () => { closed = true; session?.controller.abort(); });
const started = Date.now();
function heartbeat() {
  const capture = session?.capture;
  const poll = session?.lastSuccessfulSyncAt;
  const blocked = !active(session) || !ui.authorization.hidden || Boolean(session?.replyInFlight)
    || session?.unconfigured || ui.status.dataset.state === "error";
  void chrome.storage.session.set({ ["personalBeat:" + scope]: {
    tab: tab.id, at: Date.now(), started, blocked: Boolean(blocked), poll: poll ?? null,
    senderVerifiedAt: session?.senderVerifiedAt, idleVerified: session?.idleVerified,
    progress: session?.progress, preparingSince: session?.preparingSince,
    stalledSince: session?.stalledSince, trace: session?.failureTrace, capture: capture ?? null,
  } }).catch(() => {});
  const summary = document.getElementById("personal-progress");
  summary.textContent = active(session) && poll ? [
    (capture?.backlog ? "Catching up · " : "") + "Last successful poll " + new Date(poll).toLocaleString(),
    ...(capture ? ["Latest batch " + capture.count + " messages", "Newest in batch " +
      new Date(capture.newest).toLocaleString(), "Pending at capture " + capture.pending] : []),
  ].join(" · ") : "";
}
setInterval(() => { changed(); heartbeat(); }, 20_000);
heartbeat();
connectPort();
void connect({ resume: true }).catch(reportStorageFailure);
