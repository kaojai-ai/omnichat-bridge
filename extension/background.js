import { monitorPersonal } from "./lib/line-personal-recovery.js";
import { clearPersonalSessions } from "./lib/line-personal-storage.js";
import { shopeeRouteKey, pruneShopeeRoutes, readShopeeRoute, isShopeeRouteFresh } from "./lib/shopee-route-cache.js";
import { createPollingOwner } from "./lib/polling-owner.js";
import { createAccountSyncCoordinator } from "./lib/sync-coordinator.js";
import { forwardLogLevel, automaticLogForwardingEnabled, forwardingBackoff, selectLogBatch, routeLogEntries } from "./lib/log-forwarding.js";
import { hasRegionalShopeePermission, reconcileRegionalShopeeScripts } from "./lib/regional-permissions.js";
import { withRequestTimeout } from "./lib/request-timeout.js";
import { hmacHex, sha256Hex } from "./lib/crypto.js";
import { accountConfigKey, accountKey, findAccountConfig, historySinceMs, historySyncSettings } from "./lib/config.js";
import { validateConfigFile } from "./lib/config.js";
import { buildConnectionHealth } from "./lib/connection-status.js";
import {
  compareMessageCursor,
  deliveryRetryDelay,
  latestMessageCursor,
  migrateScanState,
} from "./lib/sync-state.js";
import {
  availableLogBudget,
  diagnosticErrorDetails,
  readinessLogDetails,
  sanitizeSendDiagnostics,
  sanitizeLogDetails,
  logEntryForUpload,
  pruneLogs,
  createDetectionLogFilter,
} from "./lib/logs.js";
import { createMetadataCache } from "./lib/metadata-cache.js";
import { participantForBatch } from "./lib/message-batch.js";
import { deliverWithIsolation } from "./lib/delivery-isolation.js";
import { createDiagnosticBuffer } from "./lib/diagnostic-buffer.js";
import { createSessionEligibility } from "./lib/session-eligibility.js";
import { createStatusReporter } from "./lib/status-reporter.js";
import { createDeliveryScheduler } from "./lib/delivery-scheduler.js";
import { createReplyQueue } from "./lib/reply-queue.js";
import {
  LEGACY_STORAGE,
  STORAGE,
  hasLocalConsent,
  installationId,
  mergeDetectedAccounts,
  normalizeDeviceName,
  readAccountState,
  readStorage,
  resetDetectedAccountsFromConfig,
  writeAccountState,
  writeStorage,
} from "./lib/storage.js";
import {
  PROVIDER_RECOVERY_STATES,
  normalizeProviderRecoveryTabs,
  providerRecoveryRecord,
  recoveryRetryDelay,
  recoveryRetryDue,
  updateProviderRecoveryRecord,
} from "./lib/provider-recovery.js";
import "./lib/shopee-url.js";
import "./lib/provider-adapters.js";
import "./lib/shopee-adapter.js";
import "./lib/line-oa.js";
import "./lib/line-personal.js";
import { createProviderMessenger } from "./lib/provider-messaging.js";

const providerMessenger = createProviderMessenger({ sendToTab: (tabId, message) => chrome.tabs.sendMessage(tabId, message) });

chrome.runtime.onConnect?.addListener((port) => {
  const adapter = globalThis.OmnichatProviderAdapters.get("line_personal");
  if (port.name !== "omnichat-provider-tab" || port.sender?.id !== chrome.runtime.id || !adapter.matchesUrl(port.sender?.url)) return;
  let tabId = null;
  let registering = false;
  let closed = false;
  let disposed;
  port.onMessage.addListener((message) => {
    if (message?.kind === "register_provider_tab" && tabId === null && !registering) {
      registering = true;
      void chrome.tabs.get(message.tab_id).then((tab) => {
        if (closed) return;
        if (!adapter.matchesUrl(tab.url) || (port.sender?.tab?.id && port.sender.tab.id !== tab.id)) return port.disconnect();
        tabId = tab.id;
        disposed = providerMessenger.attach(tabId, port);
        port.postMessage({ kind: "provider_registered", batch_ack: true });
      }).catch(() => port.disconnect());
    }
    if (message?.kind === "provider_state_changed" && tabId !== null) {
      void chrome.tabs.get(tabId).then(reconnectProviderTab).catch(() => {});
    }
    if (message?.kind === "provider_sync_complete" && tabId !== null) completeProviderRecovery(message, tabId);
    if (message?.kind === "provider_sync_activity" && tabId !== null) syncControlForMessage(message, tabId)?.touchRecovery?.();
  });
  port.onDisconnect.addListener(() => {
    closed = true;
    disposed?.();
    if (tabId !== null) invalidateBridgeVerification(tabId);
    void ensureLiveConnection().catch(() => {});
  });
});

let metadataCacheWarningReported = false;
function newCustomerMetadataCache() {
  return createMetadataCache({
    load: async () => (await readStorage([STORAGE.customerMetadata]))[STORAGE.customerMetadata],
    save: (value) => writeStorage({ [STORAGE.customerMetadata]: value }),
    onError: () => {
      if (metadataCacheWarningReported) return;
      metadataCacheWarningReported = true;
      return recordLog("warn", "metadata", "cache_save_failed", "Display metadata could not be saved locally.");
    },
  });
}
let customerMetadata = newCustomerMetadataCache();
let metadataEpoch = 0;
let metadataErasing = false;
// Persist only an opaque configuration fingerprint, never endpoint or credential values.
const metadataScopes = new WeakMap();
function metadataScope(context) {
  let scopes = metadataScopes.get(context.config);
  if (!scopes) { scopes = new Map(); metadataScopes.set(context.config, scopes); }
  const key = accountKey(context.account.provider, context.account.provider_account_id);
  if (!scopes.has(key)) scopes.set(key, sha256Hex(JSON.stringify([
    context.config.events_url, context.config.api_url ?? context.config.commands_url,
    context.config.tenant_id ?? null, context.config.user_id ?? null,
    context.config.hmac_secret, // Opaque configuration fingerprint only; never persist the credential.
    context.account.provider, context.account.provider_account_id,
  ])));
  return scopes.get(key);
}

const providerAdapters = globalThis.OmnichatProviderAdapters;
const shopeeAdapter = providerAdapters.get("shopee");
const DETECTED_ACCOUNTS_RESET_VERSION = "0.5.2";
const BRIDGE_PROTOCOL_VERSION = 14;
// Fence replies from pre-upgrade scripts that remain in open pages.
const BRIDGE_SOURCE = "omnichat-realtime-bridge-v4";
// Bump only when the LINE page bridge interface becomes incompatible.
const LINE_MAIN_BRIDGE_COMPATIBILITY_VERSION = 10;
// Bump when an open Shopee page must replace its main-world bridge.
const SHOPEE_MAIN_BRIDGE_COMPATIBILITY_VERSION = 8;
const MAX_BATCH_MESSAGES = 500;
const MAX_BATCH_CONVERSATIONS = 50;
const MAX_MESSAGES_PER_CONVERSATION = 100;
const MAX_FLUSH_BATCHES = 10;
const RESUME_SYNC_COOLDOWN_MS = 5 * 60_000;
const UPDATE_CHECK_CACHE_MS = 6 * 60 * 60_000;
const UPDATE_RETRY_DELAY_MS = 5 * 60_000;
const API_PING_COOLDOWN_MS = 5 * 60_000;
const API_PING_ALARM = "omnichat-api-ping";
const API_PING_INTERVAL_MINUTES = 5;
const PROVIDER_HEALTH_ALARM = "omnichat-provider-health";
const PROVIDER_HEALTH_INTERVAL_MINUTES = 1;
const PROVIDER_HEALTH_STALE_MS = 60_000;
// WebSocket traffic must stay within Chrome's 30-second worker activity window.
const KEEPALIVE_INTERVAL_MS = 20_000;
const API_PING_TIMEOUT_MS = 15_000;
const MAX_REPLY_TEXT_LENGTH = 2_000;
const MAX_REPLY_IMAGE_BYTES = 10 * 1024 * 1024;
const PROVIDER_REQUEST_TIMEOUT_MS = 15_000;
const RECOVERY_IDLE_TIMEOUT_MS = 60_000;
const PROVIDER_PREPARATION_TIMEOUT_MS = 35_000;
const PROVIDER_STATUS_RESPONSE_TIMEOUT_MS = 5_000;
const DELIVERY_RETRY_ALARM = "omnichat-delivery-retry";
const LOG_UPLOAD_ALARM = "omnichat-log-upload";
const MAX_LOG_UPLOAD_BATCH = 100;
const INBOUND_LOG_MESSAGES = {
  "popup.configuration_saved": "Configuration saved.",
  "popup.configuration_imported": "Configuration imported.",
  "popup.configuration_exported": "Configuration exported.",
  "popup.async_error": "Extension async operation failed.",
  "popup.uncaught_error": "Unhandled popup error.",
  "provider.status_probe": "Provider readiness probe outcome changed.",
  "provider.content_loaded": "Provider content bridge loaded.",
  "provider.async_error": "Extension async operation failed.",
  "provider.send_failed": "Provider reply failed. See routing diagnostics.",
  "provider.personal_media_unavailable": "LINE Personal attachment could not be captured.",
  "provider.personal_connection_failure": "LINE Personal connection attempt failed.",
  "provider.uncaught_error": "Unhandled provider error.",
  "provider.recovery_not_configured": "Provider recovery could not start because setup is incomplete.",
  "provider.checkpoint_failed": "Could not load the sync checkpoint.",
  "provider.recovery_requested": "Provider recovery request sent.",
  "provider.account_detection_timeout": "Provider account detection timed out.",
  "provider.account_detected": "Provider account detected on provider page.",
  "provider.account_detection_failed": "Provider account detection failed.",
  "provider.recovery_batch_processed": "Recovered message page processed.",
  "provider.recovery_batch_failed": "Recovered message page failed.",
  "provider.resume_failed": "Automatic sync resume failed.",
  "provider.realtime_processed": "Realtime provider event processed.",
  "provider.recovery_failed": "Provider recovery failed.",
  "provider.recovery_persistence_failed": "Shopee recovery persistence acknowledgement failed.",
  "provider.recovery_timeout": "Provider recovery stopped responding.",
  "provider.recovery_superseded": "Provider recovery superseded by reconnect.",
  "provider.recovery_completed": "Provider recovery completed.",
  "provider.socket_observed": "Provider realtime socket detected.",
  "provider.recovery_started": "Provider recovery started.",
  "provider.recovery_plan": "Provider recovery plan prepared.",
  "provider.conversation_started": "Checking one conversation for missed messages.",
  "provider.conversation_completed": "Conversation recovery check completed.",
  "provider.history_template_ready": "Provider history request template captured.",
  "provider.history_backfill_completed": "Configured conversation history was loaded.",
  "provider.history_window_completed": "Configured history window was loaded.",
  "provider.history_conversation_skipped": "Configured history conversation was not in the chat list.",
  "provider.list_template_ready": "Provider conversation-list request template captured.",
  "provider.send_route_fallback": "Legacy Shopee route resolution is deprecated; supply omnichat.routing. Falling back to cache/lookup. See routing diagnostics.",
  "provider.send_route_resolution": "Shopee reply routing checked.",
  "provider.content_unready": "Provider content bridge is not ready. Refresh the provider tab manually before retrying.",
  "provider.seller_centre_messages_observed": "Seller Centre realtime messages observed.",
  "provider.seller_centre_conversation_parse": "Seller Centre conversation response could not be parsed.",
  "provider.seller_centre_message_poll": "Seller Centre message polling failed.",
  "provider.seller_centre_sync_response": "Seller Centre realtime polling status updated.",
  "provider.seller_centre_chat_open_started": "Seller Centre mini-chat opening started.",
  "provider.seller_centre_chat_opened": "Seller Centre mini-chat opened before sync.",
  "provider.seller_centre_chat_open_failed": "Seller Centre mini-chat could not be opened.",
  "provider.surface_unready": "Provider chat surface is not ready for commands.",
  "provider.socket_connected": "Provider realtime socket connected.",
  "provider.bridge_reinjected": "Provider content bridge was reattached without refreshing the page.",
};
let mutationQueue = Promise.resolve();
const replyQueue = createReplyQueue();
const deliveryScheduler = createDeliveryScheduler(2);
let commandTabWriteQueue = Promise.resolve();
const rememberedCommandTabs = new Map();
const providerBridgeChecks = new Map();
const lineTabSyncs = new Map();
let logMutationQueue = Promise.resolve();
const syncCoordinator = createAccountSyncCoordinator();
const accountSyncs = syncCoordinator.jobs;
const liveConnections = new Map();
const liveCommandResults = new Map();
const apiPingAttempts = new Map();
const providerBridgeReinjections = new Map();
const sellerCentreLandingStarts = new Map();
const providerAutomaticRetryAttempts = new Map();
const providerAutomaticRetryAt = new Map();
const providerRecoveryTabLocks = new Map();
let providerHealthWatchdogPromise = null;
let sendPrerequisitesPromise = null;
const providerSessionEpochs = new Map();
const providerTabEpochs = new Map();
const providerPolicyTabIds = new Map();
const providerPolicyObservations = new Map();
let providerObservationSequence = 0;
const providerStatusProbes = new Map();
const providerPolicyContexts = new Map();
const providerWatchdogFailures = new Map();
const providerRepairAttempts = new Map();
const pollingOwner = createPollingOwner({
  load: async context => readAccountState((await readStorage([STORAGE.pollingOwners]))[STORAGE.pollingOwners], context.key, null),
  save: (context, owner) => updateScopedState(STORAGE.pollingOwners, context.key, owner),
  tabs: async context => orderProviderTabs(context.adapter,
    (await providerChatTabs(context.adapter)).filter(tab => providerAccountMatchesTab(context.adapter, context.account, tab))),
  verify: async (context, tab) => {
    const status = await providerTabStatus(tab);
    if (!providerTabCanSend(status, context)) return null;
    // A disconnected socket cannot own inbound capture. Mini-chat must still
    // be allowed to make its first poll before it can report healthy.
    if (context.adapter.id === "shopee" && status.surface !== "seller-centre"
      && !providerTabHealthy(status, context.adapter)) return null;
    return status;
  },
  contextOf: (context, tab) => providerTabContext(tab, context.adapter.id),
  canSwitch: context => context.adapter.id !== "shopee" || !replyQueue.isBusy(context.key),
  beforeHandover: async (context, previous) => {
    if (!await providerChatTabById(context.adapter, previous.tab_id)) return;
    const control = accountSyncs.get(context.key);
    if (control?.tabId === previous.tab_id && !control.controller.signal.aborted) {
      throw new Error("Waiting for the current sync to finish before moving polling.");
    }
    const stopped = await chrome.scripting.executeScript({
      target: { tabId: previous.tab_id }, world: "MAIN",
      args: [context.adapter.id, context.account.provider_account_id],
      func: (provider, accountId) => {
        const control = provider === "line_oa" ? window.__omnichatLineOABridgeControl : window.__omnichatRealtimeBridgeControl;
        if (provider === "line_oa") {
          if (typeof control?.stopPolling !== "function") return false;
          control.stopPolling(accountId);
        } else {
          if (typeof control?.resetRecovery !== "function") return false;
          control.resetRecovery("Polling moved to another verified tab.");
        }
        return true;
      },
    });
    if (stopped?.[0]?.result !== true) throw new Error("The previous polling tab could not be stopped.");
  },
});
const sessionEligibility = createSessionEligibility({
  onRecheck: () => ensureLiveConnection(),
  onEvent: (key, event, details) => {
    const context = providerPolicyContexts.get(key);
    return recordLog(event === "needs_attention" ? "warn" : "info", "readiness", event,
      event === "grace_started" ? "Provider check is temporarily unavailable; retaining recent readiness."
        : event === "recovered" ? "Provider readiness check recovered."
          : event === "grace_expired" ? "Provider readiness grace expired; replies are unavailable."
            : event === "needs_attention" ? "Provider checks have remained unavailable for sixty seconds."
              : "Provider readiness verification started.", {
        provider: context?.account.provider, provider_account_id: context?.account.provider_account_id, ...details,
      });
  },
});

function mutateLogs(task) {
  const result = logMutationQueue.then(task, task);
  logMutationQueue = result.then(() => undefined, () => undefined);
  return result;
}

let diagnosticsSuspended = false;
const diagnosticBuffer = createDiagnosticBuffer({
  persist: (rows) => mutateLogs(async () => {
    const stored = await readStorage([
      STORAGE.logs, STORAGE.logOutbox, STORAGE.serverInitialized,
      STORAGE.logUploadEnabled, STORAGE.config, STORAGE.detectedAccounts,
    ]);
    const local = chrome.storage.local;
    const [totalBytes, currentLogBytes] = await Promise.all([
      local.getBytesInUse(null), local.getBytesInUse([STORAGE.logs, STORAGE.logOutbox]),
    ]);
    const entries = rows.map(({ entry }) => {
      const context = accountContextFor(stored, entry.details?.provider_account_id, entry.details?.provider);
      return { ...entry, ...(context ? {
        account_key: context.key,
        details: { ...entry.details, ...sanitizeLogDetails({
          browser_provider_account_id: context.account.provider_account_id,
          canonical_provider_account_id: canonicalProviderAccountId(context),
        }) },
      } : {}) };
    });
    const budget = availableLogBudget(totalBytes, currentLogBytes, local.QUOTA_BYTES);
    const logs = pruneLogs([...entries.reverse(), ...(Array.isArray(stored[STORAGE.logs]) ? stored[STORAGE.logs] : [])], Date.now(), budget);
    const retained = new Set(logs.map((entry) => entry.id));
    const outbox = new Set((Array.isArray(stored[STORAGE.logOutbox]) ? stored[STORAGE.logOutbox] : []).filter((id) => retained.has(id)));
    for (const { entry } of rows) {
      if (retained.has(entry.id)) outbox.add(entry.id);
    }
    await writeStorage({ [STORAGE.logs]: logs, [STORAGE.logOutbox]: [...outbox] });
  }),
});

const filterDetectionLog = createDetectionLogFilter();
async function recordLog(level, area, event, message, details = {}) {
  try {
    if (diagnosticsSuspended) return false;
    details = filterDetectionLog(level, area, event, details);
    if (details === null) return true;
    return diagnosticBuffer.enqueue({ level, area, event, message, details });
  } catch {
    // Admission and persistence failures cannot interrupt message processing.
    return false;
  }
}

async function recordUnexpected(scope, error, details = {}) {
  const diagnostics = sanitizeSendDiagnostics(details) ?? sanitizeSendDiagnostics(error?.diagnostics);
  const structuredError = diagnostics ? {
    message: typeof error?.message === "string" ? error.message : String(error ?? "Unknown error."),
    name: error?.name,
    stack: error?.stack,
    cause: error?.cause,
    server_error_code: error?.server_error_code,
    http_status: error?.http_status,
    diagnostics,
  } : error;
  await recordLog("error", scope, "failed", "Extension operation failed.", {
    ...diagnosticErrorDetails(structuredError),
    ...details,
  });
}

function registerGlobalErrorHandlers() {
  if (typeof globalThis.addEventListener !== "function") return;
  globalThis.addEventListener("error", (event) => {
    void recordUnexpected("runtime", event?.error ?? event?.message ?? "Unhandled runtime error.", {
      error_kind: "error_event",
    });
  });
  globalThis.addEventListener("unhandledrejection", (event) => {
    void recordUnexpected("runtime", event?.reason ?? "Unhandled promise rejection.", {
      error_kind: "unhandled_rejection",
    });
  });
}

registerGlobalErrorHandlers();

function detectedAccounts(stored) {
  return Array.isArray(stored[STORAGE.detectedAccounts])
    ? stored[STORAGE.detectedAccounts]
      .filter((account) => providerAdapterForAccount(account) && messageProviderAccountId(account))
      .map((account) => ({
        ...account,
        provider: normalizedProviderId(account.provider),
        provider_account_id: messageProviderAccountId(account),
      }))
    : [];
}

function normalizedProviderId(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function providerAdapterForId(value) {
  const provider = normalizedProviderId(value);
  return provider ? providerAdapters.get(provider) : null;
}

function providerAdapterForAccount(account) {
  return providerAdapterForId(account?.provider);
}

function providerLabel(adapter) {
  return adapter?.displayName || adapter?.id || "Provider";
}

function messageProvider(message) {
  if (Object.hasOwn(message ?? {}, "provider")) return normalizedProviderId(message.provider);
  return shopeeAdapter.id;
}

function accountContextFor(stored, providerAccountId, provider = "") {
  const id = typeof providerAccountId === "string" || typeof providerAccountId === "number"
    ? String(providerAccountId).trim()
    : "";
  const providerId = normalizedProviderId(provider);
  if (!id) return null;
  const matches = detectedAccounts(stored).filter((item) => item.provider_account_id === id
    && (!providerId || item.provider === providerId));
  const account = matches.length === 1 ? matches[0] : null;
  const config = account ? findAccountConfig(stored[STORAGE.config], account) : (stored[STORAGE.config]?.accounts ?? []).find(
    (candidate) => ["line_oa", "line_personal"].includes(candidate?.provider)
      && canonicalProviderAccountId({ config: candidate, account: candidate }) === id
      && (!providerId || candidate.provider === providerId),
  );
  const configuredAccount = account ?? (config ? {
    provider: config.provider,
    provider_account_id: config.provider_account_id,
  } : null);
  if (!configuredAccount) return null;
  const key = accountConfigKey(configuredAccount);
  const adapter = providerAdapterForAccount(configuredAccount);
  return key && config && config.enabled !== false && adapter ? { key, config, account: { ...configuredAccount, ...(config.country ? { country: config.country } : {}) }, adapter } : null;
}

function configuredAccountContexts(stored) {
  const accounts = [...detectedAccounts(stored)];
  for (const config of stored[STORAGE.config]?.accounts ?? []) {
    if (!["line_oa", "line_personal"].includes(config.provider)) continue;
    if (accounts.some((account) => account.provider === config.provider
      && account.provider_account_id === config.provider_account_id)) continue;
    accounts.push({ provider: config.provider, provider_account_id: config.provider_account_id });
  }
  return accounts.map((account) => {
    const config = findAccountConfig(stored[STORAGE.config], account);
    const key = accountConfigKey(account);
    const adapter = providerAdapterForAccount(account);
    return key && config && config.enabled !== false && adapter ? { key, config, account: { ...account, ...(config.country ? { country: config.country } : {}) }, adapter } : null;
  }).filter(Boolean);
}

function liveCommandContexts(contexts) {
  return contexts.filter((context) => (context?.adapter?.sendCommands?.length ?? 0) > 0);
}

// A single observation drives status, session eligibility and command selection.
// Only a missing response can use evidence from the same tab/session context.
function providerSessionEpoch(provider) {
  return providerSessionEpochs.get(provider) ?? 0;
}

function providerTabContext(tab, provider) {
  return `${provider}:${providerSessionEpoch(provider)}:${tab.id}:${providerTabEpochs.get(tab.id) ?? 0}:${tab.url ?? ""}`;
}

// Message-type support is fixed by the adapter and selected Shopee surface.
function providerCommandCapabilities(status, context) {
  return context.adapter.sendCommands.filter(command => {
    if (context.adapter.id === "line_personal" && command === "send_image") return Boolean(context.config.image_server_url);
    return context.adapter.id !== "shopee" || command !== "send_video"
      || status?.surface === "new-webchat" || status?.surface === "seller-centre";
  });
}

function invalidateBridgeVerification(tabId) {
  const check = providerBridgeChecks.get(tabId);
  if (check) check.verified = false;
}

// A transport/probe failure is missing evidence, not a provider rejection.
function providerStatusEvidence(status) {
  // A failed inbound probe may leave send identity and capability independently
  // verified. Keep that evidence; an unverified account remains ineligible.
  if (status?.provider_check_outcome !== "unknown") return status;
  return status?.current_provider_account_id || (status?.account_access_verified === true && status?.accessible_account_ids?.length)
    ? status : null;
}

function providerReceiveReadiness(context, status, { denied, mismatch } = {}) {
  const provider = context.adapter.id;
  const accountId = context.account.provider_account_id;
  const sellerCentre = provider === "shopee" && status?.surface === "seller-centre";
  const usesPolling = provider === "line_oa" || provider === "line_personal" || sellerCentre;
  // LINE Personal's sync request can stay in flight for up to 195 seconds.
  const maxAge = provider === "line_personal" ? 195_000 : PROVIDER_HEALTH_STALE_MS;
  const checkedAt = Date.parse((usesPolling ? status?.last_successful_poll_at_by_account?.[accountId]
    : status?.last_provider_check_at) ?? "");
  const age = Date.now() - checkedAt;
  const accessDenied = denied || status?.access_denied_account_ids?.includes(accountId)
    || (provider === "line_oa" && status?.provider_check_outcome === "failed");
  const reason = accessDenied ? "provider_access_denied"
    : mismatch ? "provider_account_unverified"
      : !status ? "provider_status_unknown"
        : sellerCentre && status.chat_open === false ? "provider_realtime_disconnected"
          : !(age >= 0 && age < maxAge) ? provider === "line_oa" ? "inbound_poll_unverified" : "provider_status_stale"
            : !usesPolling && status.realtime_connected !== true ? "provider_realtime_disconnected"
              : provider === "shopee" && status.capabilities?.message_recovery !== true
                ? "message_recovery_unavailable" : "healthy";
  return { receive_ready: reason === "healthy", receive_reason_code: reason };
}

async function providerReadiness(context, { tabs, statuses, epoch, tabContexts, observation = ++providerObservationSequence } = {}) {
  const adapter = context.adapter;
  context.readinessDiagnostics = providerPolicyContexts.get(context.key)?.readinessDiagnostics;
  providerPolicyContexts.set(context.key, context);
  const observedEpoch = epoch ?? providerSessionEpoch(adapter.id);
  const countryAllowed = !(context.account.provider === "shopee" && context.account.country && context.account.country !== "TH")
    || await hasRegionalShopeePermission(globalThis.chrome, context.account);
  const candidateTabs = countryAllowed ? tabs ?? await providerChatTabs(adapter) : [];
  const observedIndexes = candidateTabs.flatMap((tab, index) => providerAccountMatchesTab(adapter, context.account, tab) ? [index] : []);
  const observedTabs = observedIndexes.map(index => candidateTabs[index]);
  const observedTabContexts = tabContexts ? observedIndexes.map(index => tabContexts[index]) : observedTabs.map((tab) => providerTabContext(tab, adapter.id));
  const reportedStatuses = statuses ? observedIndexes.map(index => statuses[index]) : await Promise.all(observedTabs.map(providerTabStatus));
  const observedStatuses = reportedStatuses.map(providerStatusEvidence);
  const storedOwners = await readStorage([STORAGE.pollingOwners, STORAGE.status]);
  const owner = readAccountState(storedOwners[STORAGE.pollingOwners], context.key, null);
  // Navigation/replacement invalidates pending reads; a late response never restores readiness.
  if (observedEpoch !== providerSessionEpoch(adapter.id)
    || observedTabs.some((tab, index) => observedTabContexts[index] !== providerTabContext(tab, adapter.id))) return sessionEligibility.state(context.key);
  if ((providerPolicyObservations.get(context.key) ?? 0) > observation) return sessionEligibility.state(context.key);
  providerPolicyObservations.set(context.key, observation);
  const previous = sessionEligibility.state(context.key);
  const identityMatches = (status) => adapter.id === "shopee"
    ? status?.current_provider_account_id === context.account.provider_account_id
    : status?.account_access_verified === true && status.accessible_account_ids?.includes(context.account.provider_account_id);
  // A known different Shopee account still blocks even when its polling check is unavailable.
  const identities = new Set(reportedStatuses.map((status) => status?.current_provider_account_id).filter(Boolean));
  const conflict = adapter.id === "shopee" && identities.size > 1;
  // A reply can arrive while the new receiver is being persisted. Keep its
  // original sender only while that tab still passes the normal identity checks.
  const senderId = previous?.last_evidence?.tab.id;
  const previousTabId = adapter.id === "shopee" && senderId && owner?.tab_id
    && senderId !== owner.tab_id && replyQueue.isBusy(context.key) ? senderId : owner?.tab_id ?? senderId;
  const isMatchingTab = (candidate) => {
    const status = observedStatuses[observedTabs.findIndex((tab) => tab.id === candidate.id)];
    return identityMatches(status) && providerTabCanSend(status, context);
  };
  // Browser focus and one missed probe must not move an account's sender.
  const previousTab = observedTabs.find((tab) => tab.id === previousTabId);
  const previousIndex = observedTabs.findIndex((tab) => tab.id === previousTabId);
  const retainDuringGrace = previousTab && !observedStatuses[previousIndex] && previous?.eligible
    && previous.context === providerTabContext(previousTab, adapter.id);
  const matchingTab = previousTab && isMatchingTab(previousTab) ? previousTab
    : orderProviderTabs(adapter, observedTabs).find(isMatchingTab) ?? (retainDuringGrace ? previousTab : null);
  const matchingIndex = matchingTab ? observedTabs.findIndex((tab) => tab.id === matchingTab.id) : -1;
  const matching = observedStatuses.findIndex(identityMatches);
  const index = matchingIndex >= 0 ? matchingIndex : previousIndex >= 0 ? previousIndex : matching >= 0 ? matching : 0;
  const tab = observedTabs[index];
  const status = observedStatuses[index] ?? null;
  const mismatch = conflict || (adapter.id === "shopee"
    ? identities.size > 0 && !identities.has(context.account.provider_account_id)
    : observedStatuses.some((item) => item?.account_access_verified === true) && matching < 0);
  if (mismatch) accountSyncs.get(context.key)?.controller.abort();
  const responded = Boolean(status);
  const verified = responded && identityMatches(status) && !conflict;
  const denied = status?.access_denied_account_ids?.includes(context.account.provider_account_id) === true
    || readAccountState(storedOwners[STORAGE.status], context.key, {}).account_access_denied === true;
  const ready = verified && !denied && providerTabCanSend(status, context);
  providerPolicyTabIds.set(context.key, tab?.id ?? null);
  const policy = sessionEligibility.observe(context.key, {
    hasTab: observedTabs.length > 0,
    verified: responded, // A confirmed negative cannot consume missing-response grace.
    account_verified: verified,
    explicitMismatch: mismatch,
    identity: mismatch ? adapter.id === "shopee" ? [...identities].sort().join(",") : "inaccessible" : context.account.provider_account_id,
    context: tab ? providerTabContext(tab, adapter.id) : `${adapter.id}:${observedEpoch}:missing`,
    ready,
    reason_code: denied ? "provider_access_denied" : !verified ? "provider_account_unverified" : !providerTabCanSend(status, context)
      ? "provider_capability_unavailable" : `${adapter.id}_realtime_disconnected`,
    evidence: ready ? { tab, status, expires_at: Date.parse(status.send_verified_at) + 120_000, command_capabilities: providerCommandCapabilities(status, context) } : null,
  });
  context.readinessDiagnostics = {
    ...readinessLogDetails(status, { provider: adapter.id, tabId: tab?.id,
      accountId: context.account.provider_account_id, ready: Boolean(policy.eligible && !policy.unknown) }),
    account_verified: verified,
    reason_code: policy.reason_code,
  };
  const active = policy.eligible;
  const receiveReadiness = providerReceiveReadiness(context,
    reportedStatuses[index] ?? policy.evidence?.status, { denied, mismatch });
  await updateLiveState(context, {
    ...receiveReadiness,
    send_ready: Boolean(policy.eligible && !policy.unknown),
    sync_ready: Boolean(!policy.unknown && (adapter.id !== "shopee" ? policy.eligible : status?.capabilities?.message_recovery === true)),
    eligibility_reason_code: policy.reason_code,
    session_generation: policy.generation,
    active_in_profile: active,
    active_provider_account_id: active ? context.account.provider_account_id : null,
    provider_session_reason_code: active ? null : conflict ? "session_conflict" : mismatch ? "account_mismatch" : policy.reason_code,
    readiness_grace_expires_at: policy.readiness_grace_expires_at ?? null,
    ...(!policy.retain_transport ? { socket: "inactive", leader: false, leader_installation_id: null,
      provider_recovery_state: null, provider_recovery_reason: null, provider_recovery_tab_id: null } : {}),
  });
  if (observedEpoch !== providerSessionEpoch(adapter.id)
    || observedTabs.some((tab, index) => observedTabContexts[index] !== providerTabContext(tab, adapter.id))) return sessionEligibility.state(context.key);
  return { ...policy, observed_status: status, observed_tab: tab, receiveReadiness };
}

async function lineSessionContexts(contexts, { refresh = false, forRecovery = true } = {}) {
  const line = contexts.filter((context) => context.adapter.id === "line_oa");
  if (!line.length) return contexts;
  const adapter = line[0].adapter;
  const epoch = providerSessionEpoch(adapter.id);
  const observation = ++providerObservationSequence;
  const tabs = await providerChatTabs(adapter);
  const tabContexts = tabs.map((tab) => providerTabContext(tab, adapter.id));
  const statuses = await Promise.all(tabs.map(async (tab) => {
    if (refresh) {
      try {
        await ensureProviderBridge(tab.id, adapter);
        const result = await sendProviderMessage(tab.id, { type: "detect_account_v3", provider: adapter.id }, {
          label: "LINE OA", operation: "access check", timeoutMs: 25_000,
        });
        if (!result?.ok) return { ok: false, provider_check_outcome: result?.provider_check_outcome };
      } catch { return null; }
    }
    return providerTabStatus(tab);
  }));
  const eligible = new Set();
  for (const context of line) {
    const policy = await providerReadiness(context, { tabs, statuses, epoch, tabContexts, observation });
    if (policy?.eligible || (forRecovery && policy?.account_verified)) eligible.add(context.key);
  }
  return contexts.filter((context) => context.adapter.id !== "line_oa" || eligible.has(context.key));
}

async function activeLiveCommandContexts(contexts, { forRecovery = false } = {}) {
  const candidates = await lineSessionContexts(liveCommandContexts(contexts), { forRecovery });
  const shopee = candidates.filter((context) => context.adapter.id === "shopee");
  if (!shopee.length) return candidates;
  const epoch = providerSessionEpoch("shopee");
  const observation = ++providerObservationSequence;
  const tabs = await providerChatTabs(shopeeAdapter);
  const tabContexts = tabs.map((tab) => providerTabContext(tab, "shopee"));
  let statuses = await Promise.all(tabs.map(providerTabStatus));
  if (new Set(statuses.map((status) => status?.current_provider_account_id).filter(Boolean)).size > 1) {
    const refreshed = await Promise.all(tabs.map(async (tab) => {
      try {
        const result = await sendProviderMessage(tab.id, { type: "detect_account_v3", provider: "shopee" }, {
          label: "Shopee", operation: "session check", timeoutMs: 15_000,
        });
        return result?.ok ? await providerTabStatus(tab) : null;
      } catch { return null; }
    }));
    if (refreshed.every((status) => status?.current_provider_account_id)) statuses = refreshed;
  }
  const eligible = new Set();
  for (const context of shopee) {
    const policy = await providerReadiness(context, { tabs, statuses, epoch, tabContexts, observation });
    if (policy?.eligible || (forRecovery && policy?.account_verified)) eligible.add(context.key);
  }
  return candidates.filter((context) => context.adapter.id !== "shopee" || eligible.has(context.key));
}

function messageProviderAccountId(message) {
  const value = message?.provider_account_id;
  return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
}

function canonicalProviderAccountId(context) {
  const accountId = context?.account?.provider_account_id ?? "";
  if (context?.account?.provider !== "line_oa") return accountId;
  const canonical = context?.config?.canonical_provider_account_id;
  if (typeof canonical === "string" && canonical.trim()) return canonical.trim();
  const apiUrl = context?.config?.api_url;
  if (!apiUrl) return accountId;
  const route = new URL(apiUrl).pathname.match(/^\/api\/omnichat\/line_oa\/([^/]+)\/([^/]+)\/?$/);
  if (!route) return accountId;
  return decodeURIComponent(route[2]);
}

function hasServerInitialized(stored) {
  return stored[STORAGE.serverInitialized] === true;
}

// Account containers share storage keys. Keep their read/modify/write operations
// ordered independently of the workflow queue, without holding this queue over provider or delivery requests.
let accountStorageQueue = Promise.resolve();
function serializeAccountStorage(task) {
  const operation = accountStorageQueue.then(task);
  accountStorageQueue = operation.catch(() => undefined);
  return operation;
}

async function updateScopedState(storageKey, key, patch) {
  return serializeAccountStorage(async () => {
    const stored = await readStorage([storageKey]);
    const current = readAccountState(stored[storageKey], key, {});
    await writeStorage({
      [storageKey]: writeAccountState(stored[storageKey], key, {
        ...current,
        ...(typeof patch === "function" ? patch(current) : patch),
      }),
    });
  });
}

let liveStateWriteQueue = Promise.resolve();
function queueLiveStateWrite(write) {
  const operation = liveStateWriteQueue.then(write);
  liveStateWriteQueue = operation.catch(() => undefined);
  return operation;
}

function updateLiveState(context, patch) {
  return queueLiveStateWrite(() => writeLiveState(context, patch));
}

async function writeLiveState(context, patch) {
  const stored = await readStorage([STORAGE.live]);
  const current = readAccountState(stored[STORAGE.live], context.key, {});
  if (Object.entries(patch).every(([key, value]) => current[key] === value)) return;
  await writeStorage({
    [STORAGE.live]: writeAccountState(stored[STORAGE.live], context.key, {
      ...current,
      ...patch,
      updated_at: new Date().toISOString(),
    }),
  });
  if (Object.hasOwn(patch, "leader_installation_id")
    && (current.leader_installation_id ?? null) !== (patch.leader_installation_id ?? null)) {
    void recordLog("info", "live", "leader_changed", "Provider account leader changed.", {
      provider: context.account.provider, provider_account_id: context.account.provider_account_id,
      previous_leader_installation_id: current.leader_installation_id ?? null,
      leader_installation_id: patch.leader_installation_id ?? null,
    });
  }
}

async function persistProviderSurfaceState(context, adapter, providerStatus, tab) {
  const surface = typeof providerStatus?.surface === "string" && providerStatus.surface.trim()
    ? providerStatus.surface.trim()
    : adapter?.surfaceForUrl?.(tab?.url) ?? null;
  if (!surface) return;
  await updateLiveState(context, {
    provider_surface: surface,
    provider_surface_ready: providerStatus?.surface_ready === true,
    provider_chat_open: typeof providerStatus?.chat_open === "boolean" ? providerStatus.chat_open : null,
    provider_realtime_connected: providerStatus?.realtime_connected === true,
    provider_realtime_transport: typeof providerStatus?.realtime_transport === "string"
      ? providerStatus.realtime_transport
      : null,
    provider_status_at: new Date().toISOString(),
    ...(providerTabCanSend(providerStatus, context) && providerTabHealthy(providerStatus, adapter) ? {
      provider_recovery_state: PROVIDER_RECOVERY_STATES.ready,
      provider_recovery_reason: null,
      provider_recovery_tab_id: tab?.id ?? null,
    } : {}),
  });
}

async function getAccountScanState(providerAccountId, provider = "") {
  return serializeAccountStorage(async () => {
    const stored = await readStorage([
      STORAGE.config,
      STORAGE.consent,
      STORAGE.detectedAccounts,
      STORAGE.scanState,
      STORAGE.status,
      STORAGE.targetCursor,
      STORAGE.lastResumeSyncAt,
    ]);
    const context = accountContextFor(stored, providerAccountId, provider);
    if (!hasLocalConsent(stored[STORAGE.consent]) || !context) {
      throw new Error("Provider browser bridge is not configured.");
    }
    const existing = readAccountState(stored[STORAGE.scanState], context.key, null);
    if (existing?.version === 1) return { context, state: existing, stored };
    const legacyCursor = readAccountState(stored[STORAGE.targetCursor], context.key, null);
    const legacyLastAutoAt = readAccountState(
      stored[STORAGE.lastResumeSyncAt],
      context.key,
      null,
    );
    // Pending captures are not evidence of a completed history interval.
    const state = migrateScanState(legacyCursor, [], legacyLastAutoAt);
    const scanState = writeAccountState(
      stored[STORAGE.scanState],
      context.key,
      state,
    );
    await writeStorage({ [STORAGE.scanState]: scanState });
    stored[STORAGE.scanState] = scanState;
    return { context, state, stored };
  });
}

async function clearDeliveryRetryAlarmIfIdle() {
  const stored = await readStorage([
    STORAGE.config,
    STORAGE.detectedAccounts,
    STORAGE.pending,
  ]);
  const hasPending = configuredAccountContexts(stored).some((context) => (
    readAccountState(stored[STORAGE.pending], context.key, []).length > 0
  ));
  if (!hasPending) await clearDeliveryRetryAlarm();
}

async function deleteAccountConfiguration(key) {
  return serializeAccountStorage(async () => {
    const fields = [STORAGE.scanState, STORAGE.status, STORAGE.targetCursor, STORAGE.lastResumeSyncAt];
    const stored = await readStorage([STORAGE.config, ...fields]);
    const current = stored[STORAGE.config];
    if (!key || !current?.accounts?.some(account => accountConfigKey(account) === key)) {
      throw new Error("Account configuration changed. Refresh and try again.");
    }
    if (accountSyncs.has(key)) throw new Error("Cancel sync before deleting this account.");
    const accounts = current.accounts.filter(account => accountConfigKey(account) !== key);
    const config = validateConfigFile({ ...current, accounts });
    const writes = { [STORAGE.config]: config };
    for (const field of fields) {
      const state = stored[field];
      if (state?.version !== 2 || !Object.hasOwn(state.accounts ?? {}, key)) continue;
      const remaining = { ...state.accounts };
      delete remaining[key];
      writes[field] = { ...state, accounts: remaining };
    }
    await writeStorage(writes);
    return config;
  });
}

async function discardPending(providerAccountId, provider = "") {
  const { context, discarded, discardWatermark } = await serializeAccountStorage(async () => {
    const stored = await readStorage([
      STORAGE.config,
      STORAGE.consent,
      STORAGE.detectedAccounts,
      STORAGE.pending,
      STORAGE.scanState,
      STORAGE.status,
      STORAGE.deliveryRetry,
    ]);
    const context = accountContextFor(stored, providerAccountId, provider);
    if (!hasLocalConsent(stored[STORAGE.consent]) || !context) {
      throw new Error("Provider browser bridge is not configured.");
    }
    const scanState = readAccountState(stored[STORAGE.scanState], context.key, null);
    const currentStatus = readAccountState(stored[STORAGE.status], context.key, {});
    if (scanState?.in_progress === true || ["discovering", "syncing"].includes(currentStatus.state)) {
      throw new Error("Cancel sync before discarding pending messages.");
    }
    const pending = readAccountState(stored[STORAGE.pending], context.key, []);
    const discarded = pending.length;
    const discardedAt = new Date().toISOString();
    const discardedAtMs = Date.parse(discardedAt);
    const currentWatermarkMs = Date.parse(scanState?.watermark ?? "");
    const discardWatermark = discarded > 0
      ? Number.isFinite(currentWatermarkMs) && currentWatermarkMs > discardedAtMs
        ? scanState.watermark
        : discardedAt
      : scanState?.watermark ?? null;
    const nextScanState = discarded > 0
      ? {
        ...(scanState && typeof scanState === "object" ? scanState : {}),
        version: 1,
        watermark: discardWatermark,
        conversations: scanState?.conversations ?? {},
        bootstrap: null,
        in_progress: false,
        last_auto_at: scanState?.last_auto_at ?? null,
        updated_at: discardedAt,
      }
      : scanState;
    const nextStatus = {
      ...currentStatus,
      ...(discarded > 0
        ? {
          state: "watching",
          phase: null,
          caught_up: true,
          sync_error: null,
          sync_error_at: null,
        }
        : {}),
      delivery_error: null,
      delivery_error_at: null,
      pending: 0,
      ...(currentStatus.last_result
        ? { last_result: { ...currentStatus.last_result, pending: 0 } }
        : {}),
    };
    const writes = {
      [STORAGE.pending]: writeAccountState(stored[STORAGE.pending], context.key, []),
      [STORAGE.deliveryRetry]: writeAccountState(
        stored[STORAGE.deliveryRetry],
        context.key,
        { attempt: 0, next_at: null },
      ),
      [STORAGE.status]: writeAccountState(stored[STORAGE.status], context.key, nextStatus),
    };
    if (nextScanState) {
      writes[STORAGE.scanState] = writeAccountState(
        stored[STORAGE.scanState],
        context.key,
        nextScanState,
      );
    }
    await writeStorage(writes);
    return { context, discarded, discardWatermark };
  });
  await clearDeliveryRetryAlarmIfIdle();
  if (discarded) {
    await recordLog("warn", "delivery", "discarded", "Pending messages discarded by user; sync watermark advanced.", {
      provider: context.account.provider,
      provider_account_id: context.account.provider_account_id,
      discarded,
      watermark: discardWatermark,
      watermark_advanced: true,
    });
  }
  return { discarded, pending: 0, watermark: discardWatermark };
}

async function writeAccountScanState(context, patch) {
  return updateScopedState(STORAGE.scanState, context.key, (current) => ({
    ...(typeof patch === "function" ? patch(current) : patch),
    version: 1,
    updated_at: new Date().toISOString(),
  }));
}

function bootstrapConversation(value) {
  const id = String(value?.id ?? "").trim();
  if (!id) return null;
  return {
    id,
    shop_id: String(value?.shop_id ?? "").trim(),
    biz_id: String(value?.biz_id ?? "0").trim() || "0",
    last_message_time: value?.last_message_time ?? null,
    created_timestamp: value?.created_timestamp ?? null,
    to_id: String(value?.to_id ?? "").trim(),
    to_shop_id: String(value?.to_shop_id ?? "").trim(),
    to_name: String(value?.to_name ?? "").trim(),
    to_avatar: String(value?.to_avatar ?? "").trim(),
  };
}

async function saveBootstrapSelection(providerAccountId, conversations, provider = "", assertCurrent = () => {}, startedAt = null) {
  const { context, state } = await getAccountScanState(providerAccountId, provider);
  if (Date.parse(state.watermark) > 0 || state.bootstrap?.started_at) return;
  const selected = (Array.isArray(conversations) ? conversations : [])
    .map(bootstrapConversation)
    .filter(Boolean)
    .slice(0, 10);
  await writeAccountScanState(context, () => {
    assertCurrent();
    return { bootstrap: { conversations: selected, started_at: Number.isFinite(Date.parse(startedAt)) ? startedAt : new Date().toISOString() }, in_progress: true };
  });
}

async function recordHistoryWindow(providerAccountId, historyDays, provider = "", assertCurrent = () => {}) {
  const days = Number(historyDays);
  if (!Number.isInteger(days) || days < 1) return;
  const { context, state } = await getAccountScanState(providerAccountId, provider);
  const previous = Number(state.history_window_days) || 0;
  if (previous >= days) return;
  await writeAccountScanState(context, () => {
    assertCurrent();
    return { history_window_days: days };
  });
}

async function recordHistoryBackfill(providerAccountId, conversationId, historyDays, provider = "", assertCurrent = () => {}) {
  const id = String(conversationId ?? "").trim();
  const days = Number(historyDays);
  if (!id || !Number.isInteger(days) || days < 1) return;
  const { context, state } = await getAccountScanState(providerAccountId, provider);
  const previous = Number(state.history_backfill?.[id]) || 0;
  if (previous >= days) return;
  await writeAccountScanState(context, (current) => {
    assertCurrent();
    return { history_backfill: { ...(current.history_backfill ?? {}), [id]: days } };
  });
}

async function advanceScanCursor(providerAccountId, conversationId, cursor, provider = "", assertCurrent = () => {}) {
  const id = String(conversationId ?? "").trim();
  if (!id) return;
  const { context } = await getAccountScanState(providerAccountId, provider);
  await writeAccountScanState(context, (current) => {
    assertCurrent();
    const previous = current.conversations?.[id];
    const next = cursor && compareMessageCursor(cursor, previous) > 0
      ? { event_timestamp: cursor.event_timestamp, message_id: cursor.message_id }
      : { ...(previous ?? {}) };
    delete next.summary_token;
    if (!next.event_timestamp) return {};
    return { conversations: { ...(current.conversations ?? {}), [id]: next } };
  });
}

async function completeScan(providerAccountId, watermark, provider = "", assertCurrent = () => {}) {
  const boundary = Date.parse(watermark);
  if (!Number.isFinite(boundary) || boundary <= 0 || boundary > Date.now()) throw new Error("Invalid recovery watermark.");
  const { context } = await getAccountScanState(providerAccountId, provider);
  await writeAccountScanState(context, (current) => {
    assertCurrent();
    const previous = Date.parse(current.watermark);
    return { watermark: Number.isFinite(previous) && previous > boundary ? current.watermark : watermark,
      bootstrap: null, in_progress: false, completed_at: new Date().toISOString() };
  });
}

function exclusive(task) {
  const result = mutationQueue.then(task, task);
  mutationQueue = result.then(() => undefined, () => undefined);
  return result;
}

function currentExtensionVersion() {
  return chrome.runtime.getManifest().version;
}

function updateStateForCurrentVersion(state) {
  return state?.installed_version === currentExtensionVersion() ? state : null;
}

async function storeExtensionUpdate(state) {
  await writeStorage({ [STORAGE.extensionUpdate]: { ...state, installed_version: currentExtensionVersion() } });
}

async function checkForExtensionUpdate({ force = false } = {}) {
  const stored = await readStorage([STORAGE.extensionUpdate]);
  const state = updateStateForCurrentVersion(stored[STORAGE.extensionUpdate]);
  const now = Date.now();
  if (!force && state?.status === "current" && now - state.checked_at < UPDATE_CHECK_CACHE_MS) return state;
  if (!force && state?.attempted_at && now - state.attempted_at < UPDATE_RETRY_DELAY_MS) return state;

  try {
    const result = await chrome.runtime.requestUpdateCheck();
    const next = {
      status: result.status === "update_available" ? "available" : result.status === "no_update" ? "current" : "unknown",
      ...(typeof result.version === "string" ? { available_version: result.version } : {}),
      attempted_at: now,
      ...(result.status === "no_update" ? { checked_at: now } : {}),
    };
    await storeExtensionUpdate(next);
    return { ...next, installed_version: currentExtensionVersion() };
  } catch {
    const next = { status: "unknown", attempted_at: now };
    await storeExtensionUpdate(next);
    return { ...next, installed_version: currentExtensionVersion() };
  }
}

async function repairIdleProviderTab(adapter, tab, accounts, { replacePage = false } = {}) {
  const repair = async () => {
    const current = await getTab(tab.id);
    if (!current || current.url !== tab.url || !adapter.matchesUrl(current.url)) return false;
    if ([...accountSyncs.values()].some(control => control.adapter?.id === adapter.id)) return false;
    invalidateProviderTab(tab.id, "provider_bridge_repair");
    if (replacePage && !await reinjectProviderBridge(tab.id, adapter, { replacePage })) return false;
    await ensureProviderBridge(tab.id, adapter);
    return true;
  };
  const reserve = index => index < accounts.length
    ? replyQueue.runIfIdle(accounts[index].key, () => reserve(index + 1))
    : repair();
  return reserve(0);
}

let manualBridgeRepair = null;

// A manual pass is shared by every popup. Healthy tabs are probed without
// reserving reply queues; replacement only runs while provider accounts are idle.
async function repairOpenProviderTabs() {
  if (manualBridgeRepair) return manualBridgeRepair;
  manualBridgeRepair = (async () => {
    const stored = await readStorage([STORAGE.config, STORAGE.consent, STORAGE.detectedAccounts]);
    if (!hasLocalConsent(stored[STORAGE.consent])) throw new Error("Enable Omnichat before syncing.");
    const contexts = configuredAccountContexts(stored);
    const failed_tabs = [];
    for (const adapter of providerAdapters.list()) {
      const accounts = contexts.filter(context => context.adapter.id === adapter.id);
      for (const tab of await providerChatTabs(adapter)) {
        try {
          await verifyProviderBridge(tab.id, adapter, false);
          continue;
        } catch { /* An unresponsive or incompatible bridge needs repair. */ }
        try {
          if (!await repairIdleProviderTab(adapter, tab, accounts)) failed_tabs.push({ tab_id: tab.id, provider: adapter.id, title: tab.title || null, busy: true });
        } catch (error) {
          failed_tabs.push({ tab_id: tab.id, provider: adapter.id, title: tab.title || null, busy: false });
          await recordUnexpected("provider_bridge_reinject", error, { provider: adapter.id, tab_id: tab.id });
        }
      }
    }
    await ensureLiveConnection();
    return { ok: true, failed_tabs };
  })().finally(() => { manualBridgeRepair = null; });
  return manualBridgeRepair;
}

async function applyExtensionUpdate() {
  const stored = await readStorage([STORAGE.extensionUpdate]);
  if (updateStateForCurrentVersion(stored[STORAGE.extensionUpdate])?.status !== "available") {
    throw new Error("No extension update is ready to install.");
  }
  await storeExtensionUpdate({ status: "updating", attempted_at: Date.now() });
  try {
    await replyQueue.pauseAndDrain();
    await syncCoordinator.drain();
    await exclusive(async () => {
      chrome.runtime.reload();
    });
  } catch (error) {
    replyQueue.resume();
    throw error;
  }
}

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  if (message?.type === "provider_tab_message") {
    if (!_sender.url?.startsWith(chrome.runtime.getURL(""))
      || !["ping_v3", "detect_account_v3", "get_provider_status_v3"].includes(message.message?.type)) return false;
    const adapter = providerAdapterForId(message.provider);
    void providerChatTabById(adapter, message.tab_id).then((tab) => {
      if (!tab) throw new Error("Provider tab is unavailable.");
      return providerMessenger.send(tab.id, { ...message.message, provider: adapter.id });
    }).then(respond, () => respond({ ok: false, error: "Provider tab is unavailable." }));
    return true;
  }
  if (message?.type === "send_readiness_changed") {
    const adapter = providerAdapterForId(message.provider);
    if (!_sender.tab || !adapter?.matchesUrl(_sender.tab.url)) return false;
    void ensureLiveConnection().then(() => respond({ ok: true }), () => respond({ ok: false }));
    return true;
  }
  if (message?.type === "repair_provider_tabs") {
    void repairOpenProviderTabs().then(respond,
      error => respond({ ok: false, error: error.message || "Could not repair provider tabs." }));
    return true;
  }
  if (message?.type === "sync_line_tab") {
    void syncLineTab(message.tab_id, { retry_access: message.retry_access }).then(respond,
      error => respond({ ok: false, error: error.message || "LINE sync failed." }));
    return true;
  }
  if (message?.type === "cache_profiles") {
    void exclusive(async () => {
      const stored = await readStorage([STORAGE.config, STORAGE.consent, STORAGE.detectedAccounts]);
      if (metadataErasing || !hasLocalConsent(stored[STORAGE.consent])) return { ok: false };
      const adapter = providerAdapterForId(message.provider);
      if (!_sender.tab || !adapter?.matchesUrl(_sender.tab.url)) return { ok: false };
      const routeGroups = new Map();
      let routesCached = true;
      for (const profile of (Array.isArray(message.profiles) ? message.profiles : []).slice(0, 100)) {
        const context = accountContextFor(stored, profile.provider_account_id, message.provider);
        if (!context) {
          if (profile.omnichat?.routing) routesCached = false;
          continue;
        }
        if (profile.display_name || profile.avatar_url) await customerMetadata.enrich(await metadataScope(context), {
          conversation_id: profile.conversation_id, participant: profile,
        });
        if (adapter.id === "shopee" && routingRecipient(profile)) {
          const group = routeGroups.get(context.key) ?? { context, profiles: [] };
          group.profiles.push(profile);
          routeGroups.set(context.key, group);
        }
      }
      for (const { context, profiles } of routeGroups.values()) await persistShopeeRoutes(context, profiles);
      return routesCached ? { ok: true } : { ok: true, routes_cached: false };
    }).then(respond, () => respond({ ok: false }));
    return true;
  }
  if (message?.type === "check_extension_update") {
    void checkForExtensionUpdate().then(
      (update) => respond({ ok: true, update }),
      (error) => respond({ ok: false, error: String(error) }),
    );
    return true;
  }
  if (message?.type === "apply_extension_update") {
    void applyExtensionUpdate().then(
      () => respond({ ok: true }),
      (error) => respond({ ok: false, error: String(error) }),
    );
    return true;
  }
  if (message?.type === "accounts_detected") {
    void exclusive(async () => {
      const provider = normalizedProviderId(message.provider);
      const adapter = providerAdapterForId(provider);
      if (!adapter?.supports("account_detection")) {
        throw new Error(`Unsupported provider account detection: ${provider || "<unknown>"}.`);
      }
      const accounts = Array.isArray(message.accounts) ? message.accounts : [];
      if (!accounts.length || accounts.some((account) => account?.provider !== provider)) {
        throw new Error("Detected provider accounts are invalid.");
      }
      const stored = await readStorage([STORAGE.consent, STORAGE.detectedAccounts]);
      if (!hasLocalConsent(stored[STORAGE.consent])) {
        throw new Error("Provider browser bridge is not configured.");
      }
      const previous = stored[STORAGE.detectedAccounts] ?? [];
      const detectedAccounts = mergeDetectedAccounts(previous, accounts);
      const needsWrite = accounts.some((account) => {
        const cached = previous.find((item) => item.provider === account.provider
          && item.provider_account_id === account.provider_account_id);
        return !cached || ["display_name", "avatar_url"].some((field) => !cached[field] && account[field]);
      });
      if (needsWrite) await writeStorage({ [STORAGE.detectedAccounts]: detectedAccounts });
      return { accounts: detectedAccounts };
    }).then(
      (result) => respond({ ok: true, ...result }),
      (error) => respond({ ok: false, error: String(error) }),
    );
    return true;
  }
  if (message?.type === "record_log") {
    const area = message.area === "popup" ? "popup" : "provider";
    const safeMessage = INBOUND_LOG_MESSAGES[`${area}.${message.event}`];
    if (!safeMessage) {
      respond({ ok: false, error: "Unsupported log event." });
      return false;
    }
    void recordLog(
      message.level,
      area,
      message.event,
      safeMessage,
      {
        ...(area === "popup" && message.details?.scope === "manual_sync"
          ? [...providerPolicyContexts.values()].find(context =>
            context.readinessDiagnostics?.tab_id === message.details?.tab_id)?.readinessDiagnostics
          : {}),
        ...message.details,
        ...(message.event === "status_probe" && _sender.tab?.id
          ? { tab_id: _sender.tab.id, document_id: _sender.documentId ?? null } : {}),
      },
    ).then((recorded) => respond({ ok: recorded === true }));
    return true;
  }
  if (message?.type === "erase_local_data") {
    preemptAutomaticLogUpload();
    diagnosticsSuspended = true;
    metadataErasing = true;
    metadataEpoch += 1;
    const metadataDisposed = customerMetadata.dispose();
    void Promise.all([diagnosticBuffer.discard(), metadataDisposed]).then(() => exclusive(() => mutateLogs(async () => {
      await chrome.alarms.clear(DELIVERY_RETRY_ALARM);
      await chrome.alarms.clear(PROVIDER_HEALTH_ALARM);
      await chrome.alarms.clear(LOG_UPLOAD_ALARM);
      await chrome.storage.local.clear();
      await chrome.storage.session?.clear();
      await clearPersonalSessions();
    }))).then(
      () => respond({ ok: true }),
      () => respond({ ok: false, error: "Could not erase local extension data." }),
    ).finally(() => {
      customerMetadata = newCustomerMetadataCache();
      metadataErasing = false;
      diagnosticsSuspended = false;
    });
    return true;
  }
  if (message?.type === "submit_logs") {
    void submitLogs().then(respond, () => respond({ ok: false, submitted: 0, error: "Could not submit logs." }));
    return true;
  }
  if (message?.type === "flush_logs") {
    void diagnosticBuffer.drain().then(
      () => respond({ ok: true, diagnostics: diagnosticBuffer.stats() }),
      () => respond({ ok: false, error: "Diagnostic persistence is unavailable." }),
    );
    return true;
  }
  if (message?.type === "clear_logs") {
    preemptAutomaticLogUpload();
    void diagnosticBuffer.drain().then(() => mutateLogs(async () => {
      await writeStorage({
        [STORAGE.logs]: [],
        [STORAGE.logOutbox]: [],
      });
    })).then(
      () => respond({ ok: true }),
      (error) => respond({ ok: false, error: String(error) }),
    );
    return true;
  }
  if (message?.type === "account_access_denied") {
    void (async () => {
      if (!_sender.tab || message.provider !== "line_oa" || typeof message.denied !== "boolean") throw new Error("Invalid account access report.");
      const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts]);
      const context = accountContextFor(stored, message.provider_account_id, message.provider);
      if (!context || !context.adapter.matchesUrl(_sender.tab.url)) throw new Error("Provider account is not configured.");
      if (!message.denied) {
        const control = accountSyncs.get(context.key);
        if (!control?.retryAccess || control.controller.signal.aborted || control.tabId !== _sender.tab.id
          || control.providerRequestId !== message.request_id) throw new Error("Access retry is no longer active.");
      }
      await updateScopedState(STORAGE.status, context.key, { account_access_denied: message.denied });
      return { ok: true };
    })().then(respond, () => respond({ ok: false }));
    return true;
  }
  if (message?.type === "get_sync_state") {
    const polling = String(message.request_id ?? "").startsWith("poll:") && _sender.tab;
    let stage = "tab_verification";
    const startedAt = Date.now();
    let verificationMs;
    const logCheckpoint = (reasonCode) => {
      void recordLog("warn", "recovery", "poll_checkpoint", "Polling checkpoint was slow or failed.", {
        provider: message.provider,
        provider_account_id: message.provider_account_id,
        request_id: message.request_id,
        reason_code: reasonCode,
        execution_stage: stage,
        verification_ms: verificationMs ?? Date.now() - startedAt,
        ...(stage === "checkpoint_read" && verificationMs !== undefined
          ? { storage_ms: Date.now() - startedAt - verificationMs } : {}),
        duration_ms: Date.now() - startedAt,
      });
    };
    void (async () => {
      if (polling) {
        const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts, STORAGE.consent, STORAGE.status]);
        const context = accountContextFor(stored, message.provider_account_id, message.provider);
        if (!context || !hasLocalConsent(stored[STORAGE.consent])) throw new Error("Provider account is not configured.");
        if (readAccountState(stored[STORAGE.status], context.key, {}).account_access_denied === true) return { polling_allowed: false, reason_code: "provider_access_denied" };
        const owner = await pollingOwner.select(context, _sender.tab);
        if (!owner || owner.tab.id !== _sender.tab.id) return { polling_allowed: false };
      }
      verificationMs = Date.now() - startedAt;
      // Seller Centre checks ownership before fetching its list. Only a changed
      // conversation needs cursors, which are read separately at capture time.
      if (polling && message.provider === "shopee" && String(message.request_id).startsWith("poll:list-")) {
        return { checkpoint: {} };
      }
      stage = "checkpoint_read";
      const readCheckpoint = async () => {
        const { state } = await getAccountScanState(message.provider_account_id, message.provider);
        const watermark = Date.parse(state.watermark ?? "");
        // Limit normal catch-up without advancing durable coverage before success.
        const checkpoint = watermark > 0 ? { ...state,
          watermark: new Date(Math.max(watermark, Date.now() - 7 * 24 * 60 * 60 * 1_000)).toISOString(),
        } : state;
        const stored = await readStorage([STORAGE.config]);
        let history = null;
        try {
          const config = stored[STORAGE.config];
          const account = findAccountConfig(config, message);
          history = historySyncSettings(config, account);
        } catch {
          history = null;
        }
        return {
          checkpoint,
          ...(history ? {
            history_days: history.days,
            history_since_ms: historySinceMs(history.days),
            ...(history.conversation_ids.length
              ? { history_conversation_ids: history.conversation_ids }
              : {}),
          } : {}),
        };
      };
      // Scan state already uses the account storage queue, including legacy migration.
      return polling ? readCheckpoint() : exclusive(readCheckpoint);
    })().then(
      (result) => {
        respond({ ok: true, ...result });
        if (polling && result.polling_allowed !== false && Date.now() - startedAt >= PROVIDER_STATUS_RESPONSE_TIMEOUT_MS) {
          logCheckpoint("slow_checkpoint");
        }
      },
      (error) => {
        respond({ ok: false, error: String(error) });
        if (polling) logCheckpoint("checkpoint_failed");
      }
    );
    return true;
  }
  if (message?.type === "delete_account_configuration") {
    if (!_sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
    void exclusive(() => deleteAccountConfiguration(message.key)).then(
      config => respond({ ok: true, config }),
      error => respond({ ok: false, error: error.message }),
    );
    return true;
  }
  if (message?.type === "discard_pending") {
    void exclusive(() => discardPending(message.provider_account_id, message.provider)).then(
      (result) => respond({ ok: true, ...result }),
      (error) => respond({ ok: false, error: String(error) })
    );
    return true;
  }
  if (message?.type === "queue_messages") {
    void exclusive(() => queueMessages(
      message.messages,
      Boolean(message.flush),
    ).then(async (result) => {
      if (message.recovery_page === true) {
        const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts]);
        const context = accountContextFor(stored, message.provider_account_id, message.provider);
        if (context) await serializeAccountStorage(async () => {
          const current = await readStorage([STORAGE.status]);
          const status = readAccountState(current[STORAGE.status], context.key, {});
          await writeStorage({ [STORAGE.status]: writeAccountState(current[STORAGE.status], context.key, {
            ...status, pages_fetched: (status.pages_fetched ?? 0) + 1,
            last_progress_at: new Date().toISOString(),
          }) });
        });
      }
      return result;
    })).then(
      (result) => respond({ ok: true, ...result }),
      (error) => respond({ ok: false, error: String(error) })
    );
    return true;
  }
  if (message?.type === "flush_now") {
    void attemptAllDeliveries({ resetBackoff: true }).then(
      (result) => respond({ ok: true, ...result }),
      (error) => respond({ ok: false, error: String(error) })
    );
    return true;
  }
  if (message?.type === "flush_pending") {
    void flushAccountPending(message.provider_account_id, message.provider).then(
      (result) => respond({ ok: true, ...result }),
      (error) => respond({ ok: false, error: String(error) })
    );
    return true;
  }
  if (message?.type === "cancel_sync") {
    void cancelActiveSync(message.provider, message.tab_id).then(
      (result) => respond({ ok: true, ...result }),
      (error) => respond({ ok: false, error: String(error) })
    );
    return true;
  }
  if (message?.type === "sync_account") {
    void retryProviderAccount(message).then(
      (result) => respond({ ok: true, ...result }),
      (error) => {
        if (error?.syncReason) void recordLog("error", "sync", "tab_unavailable", "Shopee sync could not select a ready tab.", {
          provider: "shopee", provider_account_id: message.provider_account_id,
          tab_id: message.tab_id, reason_code: error.syncReason,
        });
        respond({ ok: false, error: String(error), reason_code: error?.syncReason });
      },
    );
    return true;
  }
  if (message?.type === "sync_now") {
    void initializeAndStartSync("manual", message.provider).then(
      (result) => respond({ ok: true, ...result }),
      (error) => respond({ ok: false, error: String(error) })
    );
    return true;
  }
  if (message?.type === "auto_sync_now") {
    void startUnattendedSellerCentreSync(message, _sender).then(
      (result) => respond({ ok: true, ...result }),
      (error) => respond({ ok: false, error: String(error) })
    );
    return true;
  }
  if (message?.type === "resume_sync") {
    void resumeSync(message, _sender).then(
      (result) => respond({ ok: true, ...result }),
      (error) => respond({ ok: false, error: String(error) })
    );
    return true;
  }
  if (message?.type === "sync_complete") {
    respond(completeProviderRecovery(message, _sender?.tab?.id));
    return false;
  }
  if (message?.type === "sync_activity") {
    const control = syncControlForMessage(message, _sender?.tab?.id);
    if (control) {
      control.touchRecovery?.();
    }
    respond({ ok: true });
    return false;
  }
  if (message?.type === "sync_progress" || message?.type === "sync_phase") {
    const attempt = syncControlForMessage(message, _sender?.tab?.id);
    if (!attempt || message.provider !== attempt.adapter?.id
      || message.provider_account_id !== attempt.providerAccountId) {
      respond({ ok: true, skipped: "superseded" });
      return false;
    }
    attempt.touchRecovery?.();
    void exclusive(() => readStorage([STORAGE.config, STORAGE.detectedAccounts, STORAGE.status]).then((stored) => {
      if (!isCurrentSyncControl(attempt) || attempt.controller.signal.aborted) return;
      const context = accountContextFor(stored, message.provider_account_id, message.provider);
      if (!context) throw new Error("Provider account is not detected.");
      return updateScopedState(STORAGE.status, context.key, current => {
        if (!isCurrentSyncControl(attempt) || attempt.controller.signal.aborted
          || !["discovering", "syncing"].includes(current.state)) return {};
        const patch = { state: "syncing", last_progress_at: new Date().toISOString() };
        if (typeof message.phase === "string") patch.phase = message.phase;
        for (const field of ["completed_conversations", "total_conversations", "conversation_pages"]) {
          if (Number.isInteger(message[field]) && message[field] >= 0) patch[field] = message[field];
        }
        if (message.conversation_id) patch.active_conversation_id = message.conversation_id;
        return patch;
      });
    })).then(
      () => respond({ ok: true }),
      (error) => respond({ ok: false, error: String(error) })
    );
    return true;
  }
  if (message?.type === "record_sync_plan") {
    const conversations = Array.isArray(message.conversations) ? message.conversations.slice(0, 50) : [];
    const details = {
      mode: message.mode === "bootstrap" ? "bootstrap" : "incremental",
      candidates: conversations.length,
      history_jobs: conversations.filter((item) => item?.decision === "history_job").length,
      probes: conversations.filter((item) => item?.decision === "probe").length,
      skipped: conversations.filter((item) => item?.decision === "skip").length,
      checkpoint_present: Boolean(message.checkpoint),
      provider: message.provider,
      provider_account_id: message.provider_account_id,
    };
    void recordLog("info", "sync", "plan_created", "Sync plan created.", details).then(
      () => respond({ ok: true }),
      (error) => respond({ ok: false, error: String(error) })
    );
    return true;
  }
  if (["record_history_window", "record_history_backfill", "advance_scan_cursor", "save_bootstrap", "complete_scan"].includes(message?.type)) {
    void persistSyncCheckpoint(message, _sender?.tab?.id).then(
      () => respond({ ok: true }),
      error => respond({ ok: false, error: error.message || "Recovery was superseded." }),
    );
    return true;
  }
  if (message?.type === "detect_account") {
    void detectOpenProviderAccount(message?.provider || shopeeAdapter.id, message?.tab_id).then(
      async (result) => {
        const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts]);
        await activeLiveCommandContexts(configuredAccountContexts(stored));
        respond(result);
        void ensureLiveConnection().catch((error) => recordUnexpected("live_connection", error));
      },
      (error) => respond({ ok: false, error: String(error) })
    ).catch((error) => respond({ ok: false, error: String(error) }));
    return true;
  }
  if (providerAdapterForCommand(message)?.supportsSend(message?.type)) {
    void replyQueue.run(`${messageProvider(message)}:${messageProviderAccountId(message)}`, () => sendViaProvider(message)).then(
      (result) => respond(result),
      async (error) => {
        await recordUnexpected("send_message", error, {
          provider: providerAdapterForCommand(message)?.id,
          command_type: message.type,
          request_id: message.request_id,
          provider_account_id: messageProviderAccountId(message),
        });
        respond({ ok: false, error: String(error) });
      }
    );
    return true;
  }
  if (message?.type === "get_live_state") {
    void readStorage([STORAGE.serverInitialized]).then((stored) => {
      if (!hasServerInitialized(stored)) return { ok: true, initialized: false };
      return ensureLiveConnection().then(() => getLiveState());
    }).then(respond, async (error) => {
      await recordUnexpected("live_state", error);
      respond({ ok: false, error: String(error) });
    });
    return true;
  }
  if (message?.type === "claim_leader") {
    void claimLeader(message.tab_id, message.provider, message.provider_account_id).then(respond, async (error) => {
      await recordUnexpected("claim_leader", error);
      respond({ ok: false, error: String(error) });
    });
    return true;
  }
  if (message?.type === "release_leader") {
    void releaseLeader(message.provider, message.provider_account_id).then(respond, async (error) => {
      await recordUnexpected("release_leader", error);
      respond({ ok: false, error: String(error) });
    });
    return true;
  }
  if (message?.type === "open_leader_tab") {
    void openCommandTab().then(respond, (error) => respond({ ok: false, error: String(error) }));
    return true;
  }
  return undefined;
});

function isCurrentSyncControl(control) {
  return Boolean(control && accountSyncs.get(control.accountKey) === control);
}

function syncControlForMessage(message, tabId) {
  const requestId = String(message.request_id ?? "").split(":")[0];
  return [...accountSyncs.values()].find((control) => control
    && !control.controller.signal.aborted
    && control.tabId === tabId && control.providerRequestId === requestId);
}

function completeProviderRecovery(message, tabId) {
  const control = syncControlForMessage(message, tabId);
  const completion = control?.recoveryCompletion;
  if (!completion || message.provider !== control.adapter?.id
    || message.provider_account_id !== control.providerAccountId
    || message.request_id !== control.providerRequestId || typeof message.result?.ok !== "boolean") return { ok: true, skipped: "superseded" };
  completion.resolve(message.result);
  return { ok: true };
}

// Routine polls outlive recovery jobs and service-worker lifetimes. Verify
// their live page identity instead of granting authority to the poll prefix alone.
async function pollingCheckpointGuard(message, tabId) {
  const adapter = providerAdapterForId(message.provider);
  const tab = await providerChatTabById(adapter, tabId);
  if (!tab) throw syncCancelledError();
  const epoch = providerTabContext(tab, adapter.id);
  const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts, STORAGE.consent]);
  const context = accountContextFor(stored, message.provider_account_id, adapter.id);
  if (!context || !hasLocalConsent(stored[STORAGE.consent])) throw syncCancelledError();
  const status = await providerTabStatus(tab);
  const requestId = String(message.request_id).split(":").slice(0, 2).join(":");
  const accountVerified = adapter.id === "shopee"
    ? status?.current_provider_account_id === message.provider_account_id
    : status?.account_access_verified && status.accessible_account_ids?.includes(message.provider_account_id);
  if (!accountVerified
    || status.provider_polling_request_id !== requestId
    || status.provider_polling_account_id !== message.provider_account_id) throw syncCancelledError();
  return () => {
    if (epoch !== providerTabContext(tab, adapter.id) || !pollingOwner.isCurrent(context.key, tabId, epoch)) throw syncCancelledError();
  };
}

async function persistSyncCheckpoint(message, tabId) {
  const control = syncControlForMessage(message, tabId);
  const assertCurrent = ["line_oa", "shopee"].includes(message.provider) && String(message.request_id ?? "").startsWith("poll:")
    ? await pollingCheckpointGuard(message, tabId)
    : () => {
      if (!control || !isCurrentSyncControl(control) || control.controller.signal.aborted
        || control.adapter.id !== message.provider || control.providerAccountId !== message.provider_account_id) {
        throw syncCancelledError();
      }
    };
  assertCurrent();
  return exclusive(() => {
    assertCurrent();
    if (message.type === "record_history_window") return recordHistoryWindow(message.provider_account_id, message.history_days, message.provider, assertCurrent);
    if (message.type === "record_history_backfill") return recordHistoryBackfill(message.provider_account_id, message.conversation_id, message.history_days, message.provider, assertCurrent);
    if (message.type === "advance_scan_cursor") return advanceScanCursor(message.provider_account_id, message.conversation_id, message.cursor, message.provider, assertCurrent);
    if (message.type === "complete_scan") return completeScan(message.provider_account_id, message.watermark, message.provider, assertCurrent);
    return saveBootstrapSelection(message.provider_account_id, message.conversations, message.provider, assertCurrent, message.started_at);
  });
}

async function initializeAndStartSync(trigger, provider = null) {
  if (!providerAdapterForId(provider)?.supports("message_recovery")) throw new Error("Select a provider tab to sync.");
  await queueLiveStateWrite(() => writeStorage({
    [STORAGE.serverInitialized]: true,
    [STORAGE.logUploadEnabled]: true,
  }));
  await recordLog(
    "info",
    "sync",
    trigger === "automatic" ? "automatic_requested" : "requested",
    trigger === "automatic"
      ? "Automatic sync requested by unattended recovery."
      : "Manual sync requested.",
  );
  if (trigger === "manual") {
    for (const connection of liveConnections.values()) {
      if (connection.context?.account?.provider !== provider) continue;
      clearTimeout(connection.reconnectTimer);
      connection.reconnectTimer = null;
      connection.reconnectAttempt = 0;
    }
  }
  // Ticket/reconnect backoff must not hold up a user-requested retry.
  void ensureLiveConnection().catch((error) => recordUnexpected("live_connection", error));
  const adapter = providerAdapterForId(provider);
  const tab = await findReadyProviderChatTab(adapter) ?? await findProviderChatTab(adapter);
  if (!tab) throw new Error(`Open ${providerLabel(adapter)} to sync.`);
  return syncAccountsForTab(provider, tab.id, trigger);
}

async function startUnattendedSellerCentreSync(message, sender) {
  return resumeSync(message, sender);
}

function rememberCommandTab(account, tabId) {
  if (rememberedCommandTabs.get(account) === tabId) return Promise.resolve();
  // A queued replacement makes the old memo stale immediately.
  rememberedCommandTabs.delete(account);
  // Different reply accounts can select tabs concurrently. Merge only while
  // holding this short storage queue, never during provider/network work.
  const result = commandTabWriteQueue.then(async () => {
    if (rememberedCommandTabs.get(account) === tabId) return;
    const stored = await readStorage([STORAGE.commandTab]);
    if (readAccountState(stored[STORAGE.commandTab], account, null) !== tabId) {
      await writeStorage({ [STORAGE.commandTab]: writeAccountState(stored[STORAGE.commandTab], account, tabId) });
    }
    rememberedCommandTabs.set(account, tabId);
  });
  commandTabWriteQueue = result.catch(() => undefined);
  return result;
}

async function selectSendContext(context, { expectedGeneration } = {}) {
  const adapter = context?.adapter ?? providerAdapterForAccount(context?.account);
  if (!adapter) throw new Error("Provider adapter is unavailable.");
  const originalEpoch = providerSessionEpoch(adapter.id);
  if (expectedGeneration !== undefined && sessionEligibility.generation(context.key) !== expectedGeneration) {
    throw Object.assign(new Error("Provider session changed while this command was queued. Verify the account and retry."), { code: "OMNICHAT_BRIDGE_NOT_READY" });
  }
  const policy = sessionEligibility.state(context.key);
  const tab = policy?.evidence?.tab;
  if (!policy?.eligible || policy.unknown || !tab?.id
    || policy.context !== providerTabContext(tab, adapter.id)
    || !providerTabCanSend(policy.evidence.status, context)
    || !providerAccountMatchesTab(adapter, context.account, tab)) {
    void runProviderHealthWatchdog().catch(error => recordUnexpected("provider_watchdog", error));
    throw Object.assign(new Error(`${providerLabel(adapter)} send readiness is unavailable or stale. Background verification scheduled.`), { code: "OMNICHAT_BRIDGE_NOT_READY" });
  }
  if (originalEpoch !== providerSessionEpoch(adapter.id)) {
    throw Object.assign(new Error("Provider session changed while this command was queued. Verify the account and retry."), { code: "OMNICHAT_BRIDGE_NOT_READY" });
  }
  if (!sessionEligibility.isCurrent(context.key, policy.generation)) {
    throw Object.assign(new Error("Provider session changed during tab selection. Verify the account and retry."), { code: "OMNICHAT_BRIDGE_NOT_READY" });
  }
  // Carry this generation through dispatch; never adopt a replacement session.
  return { tab, generation: policy.generation };
}

async function commandTab(context, { createIfMissing = false, prepareForSend = false } = {}) {
  const adapter = context?.adapter ?? providerAdapterForAccount(context?.account);
  if (!adapter) throw new Error("Provider adapter is unavailable.");
  if (prepareForSend) return (await selectSendContext(context)).tab;
  const label = providerLabel(adapter);
  const stored = await readStorage([STORAGE.commandTab, STORAGE.providerRecoveryTabs]);
  const tabId = readAccountState(stored[STORAGE.commandTab], context.key, null);
  const tabs = await providerChatTabs(adapter);
  const recoveryTabId = providerRecoveryRecord(stored[STORAGE.providerRecoveryTabs], providerRecoveryKey(adapter, context.account))?.tab_id;
  const trackedTab = await getTab(recoveryTabId);
  const selectedTab = trackedTab
    || (Number.isInteger(tabId) ? tabs.find((tab) => tab.id === tabId) ?? null : null);
  const orderedTabs = orderProviderTabs(
    adapter,
    trackedTab && !tabs.some((tab) => tab.id === trackedTab.id) ? [trackedTab, ...tabs] : tabs,
    trackedTab?.id ?? tabId,
  );
  let tab = null;
  for (const candidate of orderedTabs) {
    if (adapter.matchesUrl(candidate.url) && providerAccountMatchesTab(adapter, context.account, candidate) && providerTabCanSend(await providerTabStatus(candidate), context)) {
      tab = candidate;
      break;
    }
  }
  if (!tab) tab = orderedTabs[0] ?? selectedTab ?? null;
  const chatUrl = typeof adapter.chatUrlForAccount === "function"
    ? adapter.chatUrlForAccount(context.account)
    : adapter.chatUrl;
  if (!tab && createIfMissing && typeof chatUrl === "string" && chatUrl.trim()) {
    const recovery = await ensureProviderRecoveryTab(adapter, context, true);
    tab = recovery.tab;
  }
  if (!tab?.id) {
    await recordLog("warn", "provider", "tab_missing", `${label} chat tab is unavailable for an outbound reply.`, {
      provider: adapter.id,
      provider_account_id: context.account.provider_account_id,
    });
    throw new Error(`The browser selected to send this reply has no ${label} tab open. Open the matching chat on that browser or use a ready browser as leader.`);
  }
  if (!providerTabCanSend(await providerTabStatus(tab), context)) {
    await recordLog("warn", "provider", "surface_unready", `${label} chat surface is not ready for commands.`, {
      provider: adapter.id,
      surface: adapter.surfaceForUrl?.(tab.url) ?? null,
    });
  }
  await rememberCommandTab(context.key, tab.id);
  return tab;
}

function providerAdapterForCommand(message) {
  return providerAdapterForId(messageProvider(message));
}

const activeProviderSendAccounts = new Set();

async function sendViaProvider(message, options = {}) {
  const started = (globalThis.performance?.now() ?? Date.now());
  const state = { ...options, dispatchStarted: false };
  const accountKey = `${message.provider}:${messageProviderAccountId(message)}`;
  activeProviderSendAccounts.add(accountKey);
  try {
    const result = await prepareAndSendViaProvider(message, state);
    return { ...result, diagnostics: { diagnostic_version: 1, ...result?.diagnostics, preparation_duration_ms: Math.round((state.dispatchStartedAt ?? (globalThis.performance?.now() ?? Date.now())) - started), total_duration_ms: Math.round((globalThis.performance?.now() ?? Date.now()) - started) } };
  } catch (error) {
    const timing = { preparation_duration_ms: Math.round((state.dispatchStartedAt ?? (globalThis.performance?.now() ?? Date.now())) - started), total_duration_ms: Math.round((globalThis.performance?.now() ?? Date.now()) - started) };
    if (state.dispatchStarted) return { ok: false, uncertain: true, execution_stage: "provider_dispatch", dispatch_started: true, retryable: false, error: String(error), diagnostics: { diagnostic_version: 1, ...timing } };
    return { ok: false, execution_stage: "preparation", dispatch_started: false,
      retryable: error?.name === "TimeoutError" || error?.code === "OMNICHAT_BRIDGE_NOT_READY",
      error_code: error?.name === "TimeoutError" ? "OMNICHAT_PREPARATION_TIMEOUT"
        : error?.code === "OMNICHAT_BRIDGE_NOT_READY" ? error.code : "OMNICHAT_PREPARATION_FAILED",
      error: error instanceof Error ? error.message : String(error),
      diagnostics: { diagnostic_version: 1, ...timing, stage: "preparation", duration_ms: Math.round((globalThis.performance?.now() ?? Date.now()) - started), native_attempted: false } };
  } finally { activeProviderSendAccounts.delete(accountKey); }
}

async function prepareAndSendViaProvider(message, state = {}) {
  const { expectedGeneration } = state;
  const adapter = providerAdapterForCommand(message);
  if (!adapter?.supportsSend(message?.type)) return { ok: false, error: "Unsupported provider reply command." };
  const requestId = typeof message?.request_id === "string" ? message.request_id : "";
  const conversationId = typeof message?.conversation_id === "string" ? message.conversation_id : "";
  const clientMessageId = typeof message?.client_message_id === "string" ? message.client_message_id : "";
  const commandType = typeof message?.type === "string" ? message.type : "";
  if (!requestId || !conversationId || !adapter.supportsSend(commandType)) {
    return { ok: false, error: "Reply command is invalid." };
  }
  if (Number.isFinite(message.deadline_at_ms) && message.deadline_at_ms <= Date.now()) return { ok: false, error: "Reply deadline expired before sending.", execution_stage: "preparation", dispatch_started: false, retryable: true, error_code: "OMNICHAT_DEADLINE_EXPIRED" };
  const deadlineAt = Math.min(Number.isFinite(message.deadline_at_ms) ? message.deadline_at_ms : Infinity, Date.now() + 30_000);
  const withinDeadline = (operation) => withRequestTimeout(operation, Math.max(1, deadlineAt - Date.now()));
  const stageLog = (stage, details = {}) => void recordLog("info", "live_command", "preparation_stage", "Reply preparation progressed.", {
    request_id: requestId, provider: adapter.id, provider_account_id: messageProviderAccountId(message), execution_stage: stage, remaining_budget_ms: Math.max(0, deadlineAt - Date.now()), ...details,
  });
  stageLog("storage");
  const stored = await withinDeadline(() => readStorage([STORAGE.config, STORAGE.detectedAccounts]));
  const context = accountContextFor(stored, messageProviderAccountId(message), adapter.id);
  if (!context) return { ok: false, error: `${providerLabel(adapter)} browser bridge is not configured.` };
  stageLog("tab_selection");
  const { tab, generation: selectedGeneration } = await withinDeadline(() => selectSendContext(context, { expectedGeneration }));
  stageLog("cached_send_context", { tab_id: tab.id, surface: adapter.surfaceForUrl?.(tab.url) ?? "unknown", document_generation: providerTabEpochs.get(tab.id) ?? 0, tab_discarded: tab.discarded === true, tab_backgrounded: tab.active !== true });
  let imagePayload = {};
  if (["send_image", "send_video", "send_file"].includes(commandType)) {
    const imageUrl = typeof (message.image_url ?? message.media_url) === "string" ? (message.image_url ?? message.media_url) : "";
    let parsedUrl;
    try { parsedUrl = new URL(imageUrl); } catch { /* Validated below. */ }
    if (parsedUrl?.protocol !== "https:") {
      return { ok: false, error: "Reply image URL is invalid." };
    }
    if (!context.config.image_server_url) {
      return { ok: false, error: "Reply image server is not configured." };
    }
    if (parsedUrl.origin !== new URL(context.config.image_server_url).origin) {
      return { ok: false, error: "Reply image URL is not from the configured image server." };
    }
    const { response, imageType, bytes } = await withRequestTimeout(async (signal) => {
      const response = await fetch(parsedUrl, { ...(["line_oa", "line_personal"].includes(adapter.id) ? { redirect: "error" } : {}), signal });
      const imageType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
      const valid = response.ok && (commandType !== "send_image" || imageType.startsWith("image/"))
        && !(adapter.id === "shopee" && commandType === "send_video" && imageType !== "video/mp4");
      return { response, imageType, bytes: valid ? new Uint8Array(await response.arrayBuffer()) : null };
    }, Math.max(1, Math.min(20_000, deadlineAt - Date.now())));
    if (!bytes) {
      return { ok: false, error: "Could not load reply image.", diagnostics: {
        diagnostic_version: 1, provider: adapter.id, operation: "upload", stage: "media_download", command_type: commandType,
        http_status: response.status, native_attempted: false, delivery_uncertain: false,
        failure_kind: "pre_dispatch_failure",
      } };
    }
    if (!bytes.byteLength || bytes.byteLength > (commandType === "send_video" && adapter.id === "shopee" ? 5 * 1024 * 1024 : adapter.id === "line_oa" ? (commandType === "send_image" ? 20 : 32) * 1024 * 1024 : MAX_REPLY_IMAGE_BYTES)) {
      return { ok: false, error: adapter.id === "shopee" && commandType === "send_video" ? "Shopee video must be 5 MB or smaller." : adapter.id === "line_oa" ? `Reply attachment must be ${commandType === "send_image" ? 20 : 32} MB or smaller.` : "Reply image must be 10 MB or smaller." };
    }
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 32_768) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
    }
    imagePayload = commandType === "send_image"
      ? { image_base64: btoa(binary), image_type: imageType }
      : { media_base64: btoa(binary), media_type: imageType };
  }
  let cachedRouting;
  if (adapter.id === "shopee" && !adapter.normalizeRouting?.(message.omnichat?.routing)?.fields.to_id) {
    cachedRouting = await withinDeadline(async () => {
      const stored = await readStorage([STORAGE.shopeeRoutes]);
      return readShopeeRoute(stored[STORAGE.shopeeRoutes], context.key, conversationId);
    }).catch(() => undefined);
  }
  if (!sessionEligibility.isCurrent(context.key, selectedGeneration)) {
    return { ok: false, error: "Provider readiness or session changed before the reply attempt. Verify the account and retry.",
      execution_stage: "preparation", dispatch_started: false, retryable: true, error_code: "OMNICHAT_BRIDGE_NOT_READY" };
  }
  const currentConfig = await withinDeadline(() => readStorage([STORAGE.config, STORAGE.status]));
  const enabledConfig = findAccountConfig(currentConfig[STORAGE.config], context.account);
  if (!enabledConfig || enabledConfig.enabled === false
    || readAccountState(currentConfig[STORAGE.status], context.key, {}).account_access_denied === true) {
    return { ok: false, error: "Provider account is disabled, removed, or needs a manual access retry.", execution_stage: "preparation", dispatch_started: false, retryable: false };
  }
  if (deadlineAt <= Date.now()) return { ok: false, error: "Reply deadline expired before sending.", execution_stage: "preparation", dispatch_started: false, retryable: true, error_code: "OMNICHAT_DEADLINE_EXPIRED" };
  let result;
  stageLog("provider_dispatch");
  state.dispatchStartedAt = globalThis.performance?.now() ?? Date.now();
  state.dispatchStarted = true;
  try {
    result = await withRequestTimeout(() => providerMessenger.send(tab.id, {
      ...message,
      ...(cachedRouting ? { cached_shopee_routing: cachedRouting } : {}),
      deadline_at_ms: deadlineAt,
      ...imagePayload,
      provider: adapter.id,
      type: "send_api_v3",
      command_type: commandType,
      request_id: requestId,
      conversation_id: conversationId,
      ...(adapter.id === "line_oa" ? { browser_provider_account_id: context.account.provider_account_id } : {}),
      ...(clientMessageId ? { client_message_id: clientMessageId } : {}),
    }), Math.max(1, deadlineAt - Date.now()));
  } catch (error) {
    if (error?.name !== "TimeoutError") return { ok: false, uncertain: true, dispatch_started: true, execution_stage: "provider_dispatch", retryable: false, error: String(error) };
    // The page may have submitted the reply. Release the queue without retrying.
    return { ok: false, uncertain: true, dispatch_started: true, execution_stage: "provider_dispatch", retryable: false, error: "Provider reply confirmation timed out. Check provider history before retrying.",
      diagnostics: { diagnostic_version: 1, provider: adapter.id, operation: "send",
        command_type: commandType, delivery_uncertain: true, failure_kind: "transport_failure", timed_out: true } };
  }
  // Once the command reaches the provider tab, an absent or malformed response
  // cannot prove the provider did not accept it. Never turn this into a
  // pre-dispatch rejection that could be sent again on another installation.
  if (!result || typeof result !== "object" || Array.isArray(result) || typeof result.ok !== "boolean") return {
    ok: false, uncertain: true, dispatch_started: true,
    execution_stage: "provider_dispatch", retryable: false,
    error_code: "OMNICHAT_PROVIDER_RESULT_MISSING",
    error: "Provider reply result was missing. Check provider history before retrying.",
  };
  const { diagnostics, ...reply } = result;
  const safeDiagnostics = sanitizeSendDiagnostics(diagnostics);
  return { dispatch_started: true, execution_stage: reply.ok ? "completed" : "provider_dispatch", retryable: false, ...reply, ...(safeDiagnostics ? { diagnostics: safeDiagnostics } : {}) };
}

async function selectCommandTab(context, tabId) {
  if (!Number.isInteger(tabId)) return;
  const adapter = context?.adapter ?? providerAdapterForAccount(context?.account);
  const tab = await chrome.tabs.get(tabId);
  if (!Number.isInteger(tab.id) || !adapter?.matchesUrl(tab.url)) {
    throw new Error(`Open ${providerLabel(adapter)} chat in this tab first.`);
  }
  await rememberCommandTab(context.key, tab.id);
}

// WIP alternative only. Do not call this from the command path: it needs the target
// conversation open and competes with the user's provider UI.
async function sendTextByUiClick_WIP(message) {
  const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts]);
  const adapter = providerAdapterForCommand(message);
  const context = accountContextFor(stored, messageProviderAccountId(message), adapter?.id);
  if (!context) return { ok: false, error: `${providerLabel(adapter)} browser bridge is not configured.` };
  const tab = await commandTab(context, { createIfMissing: false, prepareForSend: true });
  await ensureProviderBridge(tab.id, context.adapter);
  return providerMessenger.send(tab.id, { ...message, type: "send_text_ui_click_wip_v3" });
}

function liveEndpoint(config) {
  const api = apiEndpoint(config, "tickets");
  if (api) return api;
  if (typeof config?.commands_url !== "string") return null;
  try {
    const url = new URL(config.commands_url);
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function apiEndpoint(config, action) {
  if (typeof config?.api_url !== "string") return null;
  try {
    const url = new URL(config.api_url);
    if (url.protocol !== "https:") return null;
    const basePath = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
    url.pathname = `${basePath}/${action}`;
    return url;
  } catch {
    return null;
  }
}

function leaderEndpoint(config) {
  const control = apiEndpoint(config, "control");
  if (control) return control;
  const url = liveEndpoint(config);
  if (!url) return null;
  const pathSegments = url.pathname.split("/").filter(Boolean);
  const fallbackPath = pathSegments.length >= 4 ? "/control" : "/leader";
  url.pathname = url.pathname.replace(/\/tickets$/, fallbackPath);
  return url;
}

async function signedApiPing(context) {
  const url = apiEndpoint(context.config, "ping");
  if (!url) throw new Error("API endpoint is not configured.");
  const body = JSON.stringify({
    schema: "omnichat.ping",
    version: 1,
    provider: context.account.provider,
    installation_id: await installationId(),
  });
  const timestamp = new Date().toISOString();
  const nonce = crypto.randomUUID();
  const bodyHash = await sha256Hex(body);
  const signature = await hmacHex(context.config.hmac_secret, `POST\n${url.pathname}\n${timestamp}\n${nonce}\n${bodyHash}`);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), API_PING_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-omnichat-timestamp": timestamp,
        "x-omnichat-nonce": nonce,
        "x-omnichat-signature": signature,
      },
      body,
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`API ping returned ${response.status}.`);
    const result = await response.json();
    if (result?.schema !== "omnichat.ping_ack" || result?.version !== 1 || result?.ok !== true) {
      throw new Error("API ping returned an invalid acknowledgement.");
    }
    return result;
  } finally {
    clearTimeout(timeoutId);
  }
}

function pingAccountApi(context, { force = false } = {}) {
  const url = apiEndpoint(context.config, "ping");
  if (!url) return null;
  const urlString = url.toString();
  const previous = apiPingAttempts.get(context.key);
  if (previous?.url === urlString
    && (previous.promise || (!force && Date.now() - previous.at < API_PING_COOLDOWN_MS))) {
    return previous.promise;
  }
  const details = {
    provider: context.account.provider,
    provider_account_id: context.account.provider_account_id,
  };
  const promise = signedApiPing(context)
    .then(() => recordLog("debug", "api", "ping_succeeded", "Omnichat API ping succeeded.", details))
    .catch((error) => recordUnexpected("api_ping", error, details))
    .finally(() => {
      const current = apiPingAttempts.get(context.key);
      if (current?.promise === promise) {
        apiPingAttempts.set(context.key, { url: urlString, at: Date.now(), promise: null });
      }
    });
  apiPingAttempts.set(context.key, { url: urlString, at: Date.now(), promise });
  return promise;
}

function ensureApiPings(contexts, options) {
  for (const context of contexts) void pingAccountApi(context, options);
}

function apiPingContexts(contexts) {
  return contexts.filter((context) => apiEndpoint(context.config, "ping"));
}

async function ensureApiPingAlarm(shouldRun) {
  if (!shouldRun) {
    await chrome.alarms.clear(API_PING_ALARM);
    return;
  }
  const existing = await chrome.alarms.get(API_PING_ALARM);
  if (Number(existing?.periodInMinutes) === API_PING_INTERVAL_MINUTES) return;
  chrome.alarms.create(API_PING_ALARM, {
    delayInMinutes: API_PING_INTERVAL_MINUTES,
    periodInMinutes: API_PING_INTERVAL_MINUTES,
  });
}

async function ensureProviderHealthAlarm(shouldRun) {
  if (!shouldRun) {
    await chrome.alarms.clear(PROVIDER_HEALTH_ALARM);
    return;
  }
  const existing = await chrome.alarms.get(PROVIDER_HEALTH_ALARM);
  if (Number(existing?.periodInMinutes) === PROVIDER_HEALTH_INTERVAL_MINUTES) return;
  await chrome.alarms.create(PROVIDER_HEALTH_ALARM, {
    delayInMinutes: PROVIDER_HEALTH_INTERVAL_MINUTES,
    periodInMinutes: PROVIDER_HEALTH_INTERVAL_MINUTES,
  });
}

function providerRecoveryKey(adapter, account) {
  const country = adapter.id === "shopee" ? String(account?.country ?? "TH").toUpperCase() : "TH";
  return country === "TH" ? adapter.id : `${adapter.id}:${country}`;
}

function providerAccountMatchesTab(adapter, account, tab) {
  return typeof adapter.matchesAccountUrl !== "function" || adapter.matchesAccountUrl(tab?.url, account);
}

function providerRecoveryUrl(adapter, account) {
  if (typeof adapter?.recoveryUrlForAccount === "function") {
    return adapter.recoveryUrlForAccount(account);
  }
  if (typeof adapter?.chatUrlForAccount === "function") {
    return adapter.chatUrlForAccount(account);
  }
  return adapter?.chatUrl;
}

function providerRecoveryContexts(contexts, adapter) {
  return contexts.filter((context) => context.adapter.id === adapter.id);
}

async function updateProviderRecoveryLiveState(contexts, adapter, {
  state = null,
  reason = null,
  tabId = null,
} = {}) {
  for (const context of providerRecoveryContexts(contexts, adapter)) {
    await updateLiveState(context, {
      provider_recovery_state: state,
      provider_recovery_reason: reason,
      provider_recovery_tab_id: Number.isInteger(tabId) ? tabId : null,
    });
  }
}

async function updateProviderRecoveryTabState(provider, patch) {
  return exclusive(async () => {
    const stored = await readStorage([STORAGE.providerRecoveryTabs]);
    const next = updateProviderRecoveryRecord(stored[STORAGE.providerRecoveryTabs], provider, patch);
    await writeStorage({ [STORAGE.providerRecoveryTabs]: next });
    return providerRecoveryRecord(next, provider);
  });
}

async function clearProviderRecoveryLiveState() {
  // Share the readiness write queue with first Sync initialization so cleanup
  // cannot cross the point where the user enables a new connection.
  return queueLiveStateWrite(async () => {
    const stored = await readStorage([
      STORAGE.config, STORAGE.detectedAccounts, STORAGE.consent, STORAGE.serverInitialized,
    ]);
    const contexts = configuredAccountContexts(stored);
    if (contexts.length && hasServerInitialized(stored) && hasLocalConsent(stored[STORAGE.consent])) {
      return false;
    }
    for (const context of contexts) {
      await writeLiveState(context, {
        provider_recovery_state: null,
        provider_recovery_reason: null,
        provider_recovery_tab_id: null,
      });
    }
    stopLiveConnection();
    return true;
  });
}

async function getTab(tabId) {
  if (!Number.isInteger(tabId)) return null;
  try {
    return await chrome.tabs.get(tabId);
  } catch {
    return null;
  }
}

const recoveryTemplateReloads = new Map();

async function resolveProviderRecoveryTab(adapter, context, allowTabRecovery) {
  const recoveryKey = providerRecoveryKey(adapter, context?.account);
  const stored = await readStorage([STORAGE.providerRecoveryTabs]);
  let record = providerRecoveryRecord(stored[STORAGE.providerRecoveryTabs], recoveryKey);
  const listedTabs = (await providerChatTabs(adapter)).filter(tab => providerAccountMatchesTab(adapter, context?.account, tab));
  let trackedTab = await getTab(record?.tab_id);
  // A failed lookup alone does not prove closure. If Chrome cannot enumerate
  // tabs either, fail this check instead of creating a speculative replacement.
  if (!trackedTab && Number.isInteger(record?.tab_id)) {
    trackedTab = (await chrome.tabs.query({})).find((tab) => tab.id === record.tab_id) ?? null;
  }

  if (!trackedTab && record?.tab_id !== null && record?.tab_id !== undefined) {
    record = await updateProviderRecoveryTabState(recoveryKey, {
      state: PROVIDER_RECOVERY_STATES.needsAttention,
      tab_id: null,
      reason: "The tracked provider tab is no longer open. A replacement will be created when recovery is enabled.",
    });
  }

  // Keep a healthy tracked tab regardless of browser focus or surface.
  const orderedTabs = orderProviderTabs(adapter, listedTabs, record?.tab_id);
  const tabs = trackedTab
    ? [trackedTab, ...orderedTabs.filter((tab) => tab.id !== trackedTab.id)]
    : orderedTabs;
  const candidates = [];
  const healthyCandidate = ({ status }) => providerTabHealthy(status, adapter)
    && (adapter.id !== "shopee" || status?.capabilities?.message_recovery !== false)
    && (adapter.id !== "shopee"
      || (status?.chat_open !== false && status?.current_provider_account_id === context?.account?.provider_account_id));
  let blockedReason = null;
  for (const tab of tabs) {
    if (!adapter.matchesUrl(tab.url) || !providerAccountMatchesTab(adapter, context?.account, tab)) {
      if (tab.id === trackedTab?.id) {
        blockedReason = `${providerLabel(adapter)} recovery tab needs attention. Return to the provider or sign in using the existing tab.`;
      }
      continue;
    }
    const status = await providerTabStatus(tab);
    if (adapter.id === "shopee" && status?.current_provider_account_id
      && status.current_provider_account_id !== context?.account?.provider_account_id) {
      if (tab.id === trackedTab?.id) {
        blockedReason = `${providerLabel(adapter)} recovery tab is signed into a different account. Open the matching account in the existing tab.`;
      }
      continue;
    }
    candidates.push({ tab, status });
    if (healthyCandidate({ status })) break;
  }
  const selected = candidates.find(healthyCandidate)
    ?? (trackedTab ? candidates.find(({ tab }) => tab.id === trackedTab.id) : candidates[0]);
  if (!selected && trackedTab) {
    record = await updateProviderRecoveryTabState(recoveryKey, {
      state: PROVIDER_RECOVERY_STATES.needsAttention, reason: blockedReason,
    });
    return { tab: null, record, reason: blockedReason };
  }
  trackedTab = selected?.tab ?? null;
  // An already-open customer tab may never replay initialization requests.
  // Create one owned chat only for a confirmed matching session, never unknown identity.
  const initializeOwnedChat = adapter.id === "shopee" && allowTabRecovery
    && selected?.status?.current_provider_account_id === context?.account?.provider_account_id
    && selected.status.capabilities?.message_recovery === false
    && !(record?.opened_by_extension === true && record.tab_id === trackedTab?.id)
    && !activeProviderSendAccounts.has(context.key);
  if (trackedTab && !initializeOwnedChat) {
    const isHealthy = healthyCandidate(selected);
    const reload = recoveryTemplateReloads.get(recoveryKey) ?? (record?.template_reload_at ? { tabId: record.tab_id, at: record.template_reload_at } : null);
    if (!isHealthy && adapter.id === "shopee" && allowTabRecovery
      && record?.opened_by_extension === true && record.tab_id === trackedTab.id
      && selected.status?.safe_to_reload === true && trackedTab.active === false
      && !activeProviderSendAccounts.has(context.key)
      && (!reload || reload.tabId !== trackedTab.id)) {
      // Reserve the same queue as sends before persisting the reload attempt.
      // Yield if a send arrives during persistence, before invalidating its
      // session or closing the socket that must acknowledge that command.
      await replyQueue.runIfIdle(context.key, async (isUncontended) => {
        const previousReloadState = {
          template_reload_at: record?.template_reload_at ?? null,
          next_retry_at: record?.next_retry_at ?? null,
          reason: record?.reason ?? null,
        };
        const at = Date.now();
        record = await updateProviderRecoveryTabState(recoveryKey, {
          template_reload_at: at, next_retry_at: at + 60_000,
          reason: "Preparing Shopee chat request templates.",
        });
        const currentTab = await getTab(trackedTab.id);
        const currentStatus = currentTab?.url === trackedTab.url && currentTab?.active === false
          ? await providerTabStatus(currentTab) : null;
        if (!isUncontended() || currentStatus?.safe_to_reload !== true
          || currentStatus.current_provider_account_id !== context.account.provider_account_id
          || healthyCandidate({ status: currentStatus })) {
          record = await updateProviderRecoveryTabState(recoveryKey, previousReloadState);
          return false;
        }
        recoveryTemplateReloads.set(recoveryKey, { tabId: trackedTab.id, at });
        invalidateProviderTab(trackedTab.id, "provider_recovery_reload");
        await chrome.tabs.reload(trackedTab.id);
      });
    }
    if (!isHealthy && reload?.tabId === trackedTab.id && Date.now() - reload.at < 60_000) {
      return { tab: null, record, reason: "Shopee chat initialization is cooling down." };
    }
    if (record?.tab_id !== trackedTab.id
      || (isHealthy && record?.state !== PROVIDER_RECOVERY_STATES.ready)) {
      record = await updateProviderRecoveryTabState(recoveryKey, {
        state: isHealthy ? PROVIDER_RECOVERY_STATES.ready : PROVIDER_RECOVERY_STATES.needsAttention,
        tab_id: trackedTab.id,
        opened_by_extension: record?.tab_id === trackedTab.id ? record?.opened_by_extension === true : false,
        opened_at: record?.opened_at ?? null,
        failure_count: isHealthy ? 0 : record?.failure_count ?? 0,
        last_failure_at: isHealthy ? null : record?.last_failure_at ?? null,
        next_retry_at: isHealthy ? null : record?.next_retry_at ?? null,
        reason: isHealthy ? null : "An existing provider tab needs recovery.",
      });
    }
    return { tab: trackedTab, record };
  }

  // An existing provider session for another account cannot be fixed by
  // opening more tabs into the same session.
  if (orderedTabs.length && !initializeOwnedChat) {
    return { tab: null, record, reason: `${providerLabel(adapter)} is signed into a different shop or account. Open the matching account in the existing tab.` };
  }

  if (!allowTabRecovery) {
    return {
      tab: null,
      record,
      reason: `Open ${providerLabel(adapter)} in Chrome to start syncing.`,
    };
  }

  if (record && !recoveryRetryDue(record)) {
    return {
      tab: null,
      record,
      reason: record.reason || `${providerLabel(adapter)} recovery is waiting before the next retry.`,
    };
  }

  const openingAt = Date.now();
  record = await updateProviderRecoveryTabState(recoveryKey, {
    state: PROVIDER_RECOVERY_STATES.opening,
    tab_id: null,
    opened_by_extension: true,
    opened_at: openingAt,
    failure_count: record?.failure_count ?? 0,
    reason: null,
  });
  let chatUrl;
  try {
    chatUrl = providerRecoveryUrl(adapter, context?.account);
  } catch (error) {
    record = await updateProviderRecoveryTabState(recoveryKey, {
      state: PROVIDER_RECOVERY_STATES.needsAttention,
      reason: `${providerLabel(adapter)} recovery URL could not be resolved. ${String(error).slice(0, 180)}`,
      failure_count: (record?.failure_count ?? 0) + 1,
      last_failure_at: Date.now(),
      next_retry_at: Date.now() + recoveryRetryDelay((record?.failure_count ?? 0) + 1),
    });
    return { tab: null, record, reason: record.reason, error };
  }
  if (typeof chatUrl !== "string" || !chatUrl.trim()) {
    record = await updateProviderRecoveryTabState(recoveryKey, {
      state: PROVIDER_RECOVERY_STATES.needsAttention,
      reason: `${providerLabel(adapter)} recovery URL is not configured.`,
      failure_count: (record?.failure_count ?? 0) + 1,
      last_failure_at: Date.now(),
      next_retry_at: Date.now() + recoveryRetryDelay((record?.failure_count ?? 0) + 1),
    });
    return { tab: null, record, reason: record.reason };
  }
  try {
    const created = await chrome.tabs.create({ url: chatUrl, active: false });
    if (!Number.isInteger(created?.id)) throw new Error("Chrome did not return a recovery tab ID.");
    record = await updateProviderRecoveryTabState(recoveryKey, {
      state: PROVIDER_RECOVERY_STATES.opening,
      tab_id: created.id,
      opened_by_extension: true,
      opened_at: openingAt,
      failure_count: 0,
      last_failure_at: null,
      next_retry_at: openingAt + 60_000,
      reason: null,
    });
    await recordLog("info", "recovery", "provider_tab_opened", `${providerLabel(adapter)} tab opened for automatic recovery.`, {
      provider: adapter.id,
      tab_id: created.id,
    });
    return { tab: created, record };
  } catch (error) {
    record = await updateProviderRecoveryTabState(recoveryKey, {
      state: PROVIDER_RECOVERY_STATES.needsAttention,
      reason: `${providerLabel(adapter)} tab could not be opened. ${String(error).slice(0, 180)}`,
      failure_count: (record?.failure_count ?? 0) + 1,
      last_failure_at: Date.now(),
      next_retry_at: Date.now() + recoveryRetryDelay((record?.failure_count ?? 0) + 1),
    });
    return { tab: null, record, reason: record.reason, error };
  }
}

function ensureProviderRecoveryTab(adapter, context, allowTabRecovery) {
  const recoveryKey = providerRecoveryKey(adapter, context?.account);
  const existing = providerRecoveryTabLocks.get(recoveryKey);
  if (existing) return existing;
  const operation = resolveProviderRecoveryTab(adapter, context, allowTabRecovery);
  providerRecoveryTabLocks.set(recoveryKey, operation);
  void operation.then(() => {
    if (providerRecoveryTabLocks.get(recoveryKey) === operation) providerRecoveryTabLocks.delete(recoveryKey);
  }, () => {
    if (providerRecoveryTabLocks.get(recoveryKey) === operation) providerRecoveryTabLocks.delete(recoveryKey);
  });
  return operation;
}

function providerRecoveryFailureReason(adapter, tab, status, error) {
  if (tab?.status === "loading") return `${providerLabel(adapter)} is still loading.`;
  if (!adapter.matchesUrl(tab?.url)) {
    return `${providerLabel(adapter)} tab is on a redirect or sign-in page.`;
  }
  if (error) return `${providerLabel(adapter)} bridge is unavailable. ${String(error).slice(0, 180)}`;
  if (!status) return `${providerLabel(adapter)} bridge did not respond to a health check.`;
  if (status.realtime_connected !== true) return `${providerLabel(adapter)} is connected to the extension but not ready to sync.`;
  return `${providerLabel(adapter)} is not ready to sync.`;
}

async function markClosedProviderRecoveryTab(tabId) {
  const changedProviders = await exclusive(async () => {
    const stored = await readStorage([STORAGE.providerRecoveryTabs]);
    const states = normalizeProviderRecoveryTabs(stored[STORAGE.providerRecoveryTabs]);
    const changed = [];
    let next = states;
    for (const [provider, record] of Object.entries(states.providers)) {
      if (record.tab_id !== tabId) continue;
      next = updateProviderRecoveryRecord(next, provider, {
        state: PROVIDER_RECOVERY_STATES.needsAttention,
        tab_id: null,
        last_failure_at: Date.now(),
        next_retry_at: null,
        reason: "The tracked provider tab was closed. Recovery will create one replacement on its next retry.",
      });
      changed.push(provider);
    }
    if (changed.length) await writeStorage({ [STORAGE.providerRecoveryTabs]: next });
    return changed;
  });
  if (!changedProviders.length) return;
  const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts]);
  const contexts = configuredAccountContexts(stored);
  for (const provider of changedProviders) {
    const adapter = providerAdapters.get(provider.split(":")[0]);
    if (!adapter) continue;
    const record = providerRecoveryRecord((await readStorage([STORAGE.providerRecoveryTabs]))[STORAGE.providerRecoveryTabs], provider);
    const affected = await activeLiveCommandContexts(contexts.filter(context => providerRecoveryKey(context.adapter, context.account) === provider));
    await updateProviderRecoveryLiveState(affected, adapter, {
      state: PROVIDER_RECOVERY_STATES.needsAttention,
      reason: record?.reason,
      tabId: null,
    });
    await recordLog("info", "recovery", "provider_tab_closed", `${providerLabel(adapter)} tracked recovery tab was closed.`, {
      provider,
      tab_id: tabId,
    });
  }
}

async function handleProviderRecoveryFailure(adapter, tab, status, recovery, error, contexts) {
  const previousCount = recovery.record?.failure_count ?? 0;
  const failureCount = previousCount + 1;
  const now = Date.now();
  const reason = providerRecoveryFailureReason(adapter, tab, status, error);
  const record = await updateProviderRecoveryTabState(providerRecoveryKey(adapter, contexts[0]?.account), {
    state: PROVIDER_RECOVERY_STATES.needsAttention,
    tab_id: tab?.id ?? recovery.record?.tab_id ?? null,
    failure_count: failureCount,
    last_failure_at: now,
    next_retry_at: null,
    reason,
  });
  await updateProviderRecoveryLiveState(
    contexts,
    adapter,
    { state: PROVIDER_RECOVERY_STATES.needsAttention, reason, tabId: record.tab_id },
  );
}

function startUnattendedProviderSync(tab, context, catchUpAt) {
  const tabId = tab?.id;
  const recoveryKey = context?.key;
  if (!Number.isInteger(tabId) || !recoveryKey) return;
  if (accountSyncs.has(recoveryKey)) return accountSyncs.get(recoveryKey).completion;
  if ((providerAutomaticRetryAt.get(recoveryKey) ?? 0) > Date.now()) return;
  const operation = requestAccountSync(context, "automatic", {
    tab_id: tabId, shared_session: context.adapter.id === "line_oa", restorePolling: true,
  });
  void operation.then(async (result) => {
    if (result?.error) throw new Error(result.error);
    // A failed, skipped or superseded scan must leave the handover pending.
    if (catchUpAt && !result?.skipped) {
      await updateScopedState(STORAGE.pollingOwners, recoveryKey, current =>
        current.tab_id === tabId && current.catch_up_at === catchUpAt ? { catch_up_at: null } : {});
    }
    providerAutomaticRetryAttempts.delete(recoveryKey);
    providerAutomaticRetryAt.delete(recoveryKey);
  }).catch(async (error) => {
    if (error?.name === "AbortError") return;
    const attempts = (providerAutomaticRetryAttempts.get(recoveryKey) ?? 0) + 1;
    providerAutomaticRetryAttempts.set(recoveryKey, attempts);
    providerAutomaticRetryAt.set(recoveryKey, Date.now() + Math.min(30 * 60_000, 60_000 * (2 ** Math.min(attempts - 1, 5))));
    await recordUnexpected("provider_unattended_sync", error, {
      provider: context.adapter.id, provider_account_id: context.account.provider_account_id,
      tab_id: tabId, recovery_attempt: attempts,
    });
  });
  return operation;
}

// Verify send prerequisites before entering any recovery/polling work.
async function refreshSendPrerequisites(contexts) {
  for (const adapter of providerAdapters.list()) {
    const selected = contexts.filter(context => context.adapter.id === adapter.id);
    if (!selected.length) continue;
    const epoch = providerSessionEpoch(adapter.id);
    const observation = ++providerObservationSequence;
    const tabs = await providerChatTabs(adapter);
    const tabContexts = tabs.map(tab => providerTabContext(tab, adapter.id));
    const statuses = await Promise.all(tabs.map(async tab => {
      try {
        await ensureProviderBridge(tab.id, adapter, { reuseVerified: true });
        const detected = await sendProviderMessage(tab.id, { type: "detect_account_v3", provider: adapter.id }, {
          label: providerLabel(adapter), operation: "send readiness refresh", timeoutMs: 15_000,
        });
        return detected?.ok ? await providerTabStatus(tab) : null;
      } catch { return null; }
    }));
    for (const context of selected) await providerReadiness(context, { tabs, statuses, epoch, tabContexts, observation });
  }
  await ensureLiveConnection();
}

async function runProviderHealthWatchdogOnce() {
  const stored = await readStorage([
    STORAGE.config,
    STORAGE.consent,
    STORAGE.detectedAccounts,
    STORAGE.serverInitialized,
    STORAGE.unattendedRecovery,
  ]);
  const contexts = configuredAccountContexts(stored);
  const enabled = contexts.length > 0
    && hasServerInitialized(stored)
    && hasLocalConsent(stored[STORAGE.consent]);
  if (!enabled) {
    if (await clearProviderRecoveryLiveState() === false) return runProviderHealthWatchdogOnce();
    await ensureProviderHealthAlarm(false);
    return;
  }
  const allowTabRecovery = stored[STORAGE.unattendedRecovery] === true;
  for (const adapter of providerAdapters.list()) {
    const allProviderContexts = providerRecoveryContexts(contexts, adapter);
    if (adapter.id === "line_personal") {
      // Personal owns polling in its extension page. Never start the LINE OA
      // history controller or create an unscoped tab for a paused session.
      if (allowTabRecovery) {
        try {
          await monitorPersonal(allProviderContexts.map(item => item.account), recordLog, async id => {
            const latest = await readStorage([STORAGE.config, STORAGE.consent, STORAGE.serverInitialized, STORAGE.unattendedRecovery]);
            return latest[STORAGE.unattendedRecovery] === true && hasServerInitialized(latest)
              && hasLocalConsent(latest[STORAGE.consent]) && configuredAccountContexts(latest).some(item =>
                item.adapter.id === "line_personal" && item.account.provider_account_id === id);
          });
        } catch (error) {
          await recordUnexpected("provider_watchdog", error, { provider: adapter.id });
        }
      }
      continue;
    }
    const recoveryKeys = [...new Set(allProviderContexts.map(context => providerRecoveryKey(adapter, context.account)))];
    for (const recoveryKey of recoveryKeys) {
      const providerContexts = allProviderContexts.filter(context => providerRecoveryKey(adapter, context.account) === recoveryKey);
      if (providerContexts[0]?.account.provider === "shopee" && providerContexts[0].account.country
        && providerContexts[0].account.country !== "TH"
        && !await hasRegionalShopeePermission(globalThis.chrome, providerContexts[0].account)) continue;
      let matchingContexts = adapter.id === "line_oa"
        ? await lineSessionContexts(providerContexts)
        : await activeLiveCommandContexts(providerContexts, { forRecovery: true });
      if (adapter.id === "shopee" && providerContexts.length && !matchingContexts.length) {
        // A missing content bridge is not an account conflict. Repair it before
        // deciding which shop can recover; never infer identity from configuration.
        let repaired = false;
        for (const tab of await providerChatTabs(adapter)) {
          if (!providerAccountMatchesTab(adapter, providerContexts[0].account, tab)) continue;
          const probe = await providerTabStatus(tab);
          if (probe && probe.ok !== false) continue;
          // A timed-out page probe returns an error object. Retry the bridge
          // without navigating an unverified tab, even when the port is alive.
          const lastRepair = providerRepairAttempts.get(tab.id);
          if (lastRepair && Date.now() < lastRepair.retryAt) continue;
          const attempt = Math.min((lastRepair?.attempt ?? 0) + 1, 5);
          providerRepairAttempts.set(tab.id, { attempt, retryAt: Date.now() + recoveryRetryDelay(attempt) });
          await recordLog("warn", "recovery", "provider_probe_unavailable", "Checking an unresponsive Shopee tab.", {
            provider: adapter.id, tab_id: tab.id, recovery_attempt: attempt,
            tab_discarded: tab.discarded === true, tab_backgrounded: tab.active === false,
            reason_code: probe ? "page_status_failed" : "bridge_unavailable",
          });
          try {
            // A successful ping can mask a broken page listener. Reattach
            // after repeated failures, without interrupting a send or sync.
            if (attempt > 1 && !tab.discarded
              && !await repairIdleProviderTab(adapter, tab, providerContexts, { replacePage: true })) continue;
            await reconnectProviderTab(tab);
            repaired = true;
          } catch (error) {
            await recordUnexpected("provider_bridge_reinject", error, { provider: adapter.id, tab_id: tab.id });
          }
        }
        if (repaired) matchingContexts = await activeLiveCommandContexts(providerContexts, { forRecovery: true });
      }
      if (!matchingContexts.length) {
        // Missing tabs may still be restored by the existing opt-in recovery.
        // Opening a generic chat page does not make any configured shop ready.
        if (["shopee", "line_oa"].includes(adapter.id) && providerContexts.length && allowTabRecovery
          && !(await providerChatTabs(adapter)).some(tab => providerAccountMatchesTab(adapter, providerContexts[0].account, tab))) {
          await ensureProviderRecoveryTab(adapter, providerContexts[0], true);
        }
        continue;
      }
      const context = matchingContexts[0];
      let recovery;
      try {
        recovery = await ensureProviderRecoveryTab(adapter, context, allowTabRecovery);
      } catch (error) {
        await recordUnexpected("provider_watchdog", error, { provider: adapter.id });
        await updateProviderRecoveryLiveState(matchingContexts, adapter, {
          state: PROVIDER_RECOVERY_STATES.needsAttention,
          reason: `${providerLabel(adapter)} recovery check failed. ${String(error).slice(0, 180)}`,
        });
        continue;
      }
      if (recovery.error) {
        await recordUnexpected("provider_watchdog", recovery.error, { provider: adapter.id });
      }
      if (!recovery.tab) {
        await updateProviderRecoveryLiveState(matchingContexts, adapter, {
          state: allowTabRecovery
            ? recovery.record?.state ?? PROVIDER_RECOVERY_STATES.needsAttention
            : PROVIDER_RECOVERY_STATES.needsAttention,
          reason: recovery.reason,
          tabId: recovery.record?.tab_id,
        });
        continue;
      }
      const tab = recovery.tab;
      const closedChatStatus = adapter.id === "shopee" ? await providerTabStatus(tab) : null;
      if (closedChatStatus?.surface === "seller-centre" && closedChatStatus.chat_open === false) {
        for (const item of matchingContexts) await persistProviderSurfaceState(item, adapter, closedChatStatus, tab);
        const reason = "Open Shopee mini-chat to continue syncing.";
        await updateProviderRecoveryTabState(recoveryKey, {
          state: PROVIDER_RECOVERY_STATES.needsAttention,
          reason, failure_count: 0, last_failure_at: null, next_retry_at: null,
        });
        await updateProviderRecoveryLiveState(matchingContexts, adapter, {
          state: PROVIDER_RECOVERY_STATES.needsAttention, reason, tabId: tab.id,
        });
        continue;
      }
      try {
        if (!adapter.matchesUrl(tab.url)) {
          await recordLog("warn", "recovery", "provider_tab_redirected", `${providerLabel(adapter)} tracked tab is on a redirect or sign-in page.`, {
            provider: adapter.id,
            tab_id: tab.id,
          });
          throw new Error(`${providerLabel(adapter)} tab is on a redirect or sign-in page.`);
        }
        // The prerequisite pass already renewed identity for open Shopee tabs.
        // Reconnect only if the selected document lacks fresh matching evidence.
        let status = closedChatStatus;
        if (!status || !providerTabCanSend(status, context)) {
          await reconnectProviderTab(tab);
          status = await providerTabStatus(tab);
        } else if (status.surface === "seller-centre" && !providerTabHealthy(status, adapter)) {
          await autoStartSellerCentreTab(tab);
          status = await providerTabStatus(tab);
        }
        if (adapter.id === "shopee" && status?.current_provider_account_id !== context.account.provider_account_id) {
          await activeLiveCommandContexts(providerContexts);
          continue;
        }
        if (!providerTabHealthy(status, adapter)) {
          throw new Error(status?.ok === true
            ? `${providerLabel(adapter)} responded but is not ready.`
            : `${providerLabel(adapter)} did not return a successful health response.`);
        }
        providerWatchdogFailures.delete(tab.id);
        providerRepairAttempts.delete(tab.id);
        const record = recovery.record?.tab_id === tab.id
          ? await updateProviderRecoveryTabState(recoveryKey, {
            state: PROVIDER_RECOVERY_STATES.ready,
            reason: null,
            failure_count: 0,
            last_failure_at: null,
            next_retry_at: null,
          })
          : recovery.record;
        for (const item of matchingContexts) {
          const owner = await pollingOwner.select(item, tab, adapter.id === "shopee"
            ? candidate => providerTabHealthy(candidate, adapter) && candidate.chat_open !== false
            : undefined);
          if (!owner) continue;
          const pollingStatus = owner.status;
          const polling = adapter.id === "shopee"
            ? pollingStatus.current_provider_account_id === item.account.provider_account_id
            : (pollingStatus.provider_polling_active === true
            && Array.isArray(pollingStatus.provider_polling_account_ids)
            && pollingStatus.provider_polling_account_ids.includes(item.account.provider_account_id));
          // Restoring polling in a verified open tab does not require permission to open tabs.
          if (!polling || owner.catchUpAt) startUnattendedProviderSync(owner.tab, item, owner.catchUpAt);
          await updateProviderRecoveryLiveState([item], adapter, {
            state: polling ? PROVIDER_RECOVERY_STATES.ready : PROVIDER_RECOVERY_STATES.needsAttention,
            reason: polling ? null : adapter.id === "shopee"
              ? "Shopee account changed. Check the connection for this browser."
              : "Restoring LINE OA polling for this account.",
            tabId: owner.tab.id,
          });
        }
      } catch (error) {
        const status = await providerTabStatus(tab);
        const details = readinessLogDetails(status, { provider: adapter.id, tabId: tab.id,
          accountId: context.account.provider_account_id });
        const failureKey = JSON.stringify([error.message, details]);
        // Recovery retries continue normally; unchanged failures need only one log.
        if (providerWatchdogFailures.get(tab.id) !== failureKey) {
          if (providerWatchdogFailures.size >= 100) providerWatchdogFailures.delete(providerWatchdogFailures.keys().next().value);
          providerWatchdogFailures.set(tab.id, failureKey);
          await recordUnexpected("provider_watchdog", error, details);
        }
        await handleProviderRecoveryFailure(adapter, tab, status, recovery, error, matchingContexts);
      }
    }
  }
  await ensureLiveConnection();
  void attemptAllDeliveries({ resetBackoff: false })
    .catch((error) => recordUnexpected("message_delivery", error));
}

async function runProviderHealthWatchdog() {
  // Minute ticks must renew send evidence even while an earlier recovery is busy.
  if (!sendPrerequisitesPromise) {
    const operation = (async () => {
      const stored = await readStorage([STORAGE.config, STORAGE.consent, STORAGE.detectedAccounts, STORAGE.serverInitialized]);
      if (hasServerInitialized(stored) && hasLocalConsent(stored[STORAGE.consent])) {
        await refreshSendPrerequisites(configuredAccountContexts(stored));
      }
    })();
    sendPrerequisitesPromise = operation;
    void operation.finally(() => {
      if (sendPrerequisitesPromise === operation) sendPrerequisitesPromise = null;
    }).catch(() => {});
  }
  await sendPrerequisitesPromise;
  if (providerHealthWatchdogPromise) return providerHealthWatchdogPromise;
  const operation = runProviderHealthWatchdogOnce();
  providerHealthWatchdogPromise = operation;
  try {
    return await operation;
  } finally {
    if (providerHealthWatchdogPromise === operation) providerHealthWatchdogPromise = null;
  }
}

async function pingConfiguredAccountApis() {
  const stored = await readStorage([
    STORAGE.config,
    STORAGE.consent,
    STORAGE.detectedAccounts,
    STORAGE.serverInitialized,
  ]);
  const contexts = apiPingContexts(await activeLiveCommandContexts(configuredAccountContexts(stored)));
  const shouldRun = contexts.length > 0
    && hasServerInitialized(stored)
    && hasLocalConsent(stored[STORAGE.consent]);
  if (!shouldRun) {
    await ensureApiPingAlarm(false);
    return;
  }
  ensureApiPings(contexts, { force: true });
}

async function signedLeaderRequest(context, action, signal) {
  if (!context) throw new Error("Provider browser bridge is not configured.");
  const initialized = await readStorage([STORAGE.serverInitialized]);
  if (!hasServerInitialized(initialized)) throw new Error("Sync messages before using live replies.");
  const url = leaderEndpoint(context.config);
  if (!context || !url) throw new Error("Leader endpoint is not configured.");
  const providerAccountId = canonicalProviderAccountId(context);
  const body = JSON.stringify({
    provider: context.account.provider,
    provider_account_id: providerAccountId,
    installation_id: await installationId(),
    action,
  });
  const timestamp = new Date().toISOString();
  const nonce = crypto.randomUUID();
  const signature = await hmacHex(context.config.hmac_secret, `POST\n${url.pathname}\n${timestamp}\n${nonce}\n${await sha256Hex(body)}`);
  const response = await fetch(url, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      "x-omnichat-provider-account-id": providerAccountId,
      "x-omnichat-timestamp": timestamp,
      "x-omnichat-nonce": nonce,
      "x-omnichat-signature": signature,
    },
    body,
  });
  if (!response.ok) throw new Error(`Leader endpoint returned ${response.status}.`);
  const result = await response.json();
  const connection = liveConnections.get(context.key);
  await updateLiveState(context, {
    socket: connection?.socket?.readyState === WebSocket.OPEN ? "connected" : "connecting",
    leader: result?.leader_installation_id === await installationId(),
    leader_installation_id: result?.leader_installation_id ?? null,
  });
  return { ok: true, ...result };
}

async function getLiveState(providerAccountId, provider = "") {
  const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts, STORAGE.serverInitialized]);
  const configuredContexts = providerAccountId
    ? [accountContextFor(stored, providerAccountId, provider)].filter(Boolean)
    : configuredAccountContexts(stored);
  const contexts = await activeLiveCommandContexts(configuredContexts);
  if (!contexts.length) return { ok: false, error: "No configured provider accounts support live commands." };
  const results = [];
  for (const context of contexts) {
    try {
      results.push(await signedLeaderRequest(context, "status"));
    } catch (error) {
      const connection = liveConnections.get(context.key);
      await updateLiveState(context, {
        socket: connection?.socket?.readyState === WebSocket.OPEN ? "connected" : "reconnecting",
        leader: false,
        leader_installation_id: null,
      });
      if (providerAccountId) throw error;
      results.push({
        ok: false,
        provider: context.account.provider,
        provider_account_id: context.account.provider_account_id,
        error: String(error),
      });
    }
  }
  if (providerAccountId) return results[0];
  return {
    ok: results.some((result) => result.ok),
    leader: results.some((result) => result.leader),
    accounts: results,
  };
}

function providerLiveCommandContexts(contexts, provider) {
  const providerId = normalizedProviderId(provider);
  return liveCommandContexts(contexts).filter((context) => !providerId || context.adapter.id === providerId);
}

async function claimLeader(tabId, provider = "", accountId = "") {
  const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts]);
  const contexts = providerLiveCommandContexts(await activeLiveCommandContexts(configuredAccountContexts(stored)), provider)
    .filter(context => !accountId || context.account.provider_account_id === accountId);
  if (!contexts.length) throw new Error("No configured provider accounts support live commands.");
  const results = [];
  for (const context of contexts) {
    await selectCommandTab(context, tabId);
    results.push(await signedLeaderRequest(context, "claim"));
  }
  return results.at(-1) ?? { ok: true };
}

async function releaseLeader(provider = "", accountId = "") {
  const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts]);
  const contexts = providerLiveCommandContexts(await activeLiveCommandContexts(configuredAccountContexts(stored)), provider)
    .filter(context => !accountId || context.account.provider_account_id === accountId);
  if (!contexts.length) throw new Error("No configured provider accounts support live commands.");
  const results = [];
  for (const context of contexts) results.push(await signedLeaderRequest(context, "release"));
  return results.at(-1) ?? { ok: true };
}

async function openCommandTab() {
  const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts]);
  const context = liveCommandContexts(configuredAccountContexts(stored))[0];
  if (!context) throw new Error("No configured provider accounts support live commands.");
  const tab = await commandTab(context, { createIfMissing: true });
  if (!tab.id) throw new Error(`${providerLabel(context.adapter)} chat tab is unavailable.`);
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  return { ok: true };
}

function stopAccountLiveConnection(key, connection, reason = "provider_context_removed") {
  liveConnections.delete(key);
  void recordLog("info", "live", "local_cleanup", "Live channel closed after local context teardown.", {
    provider: connection.context?.account.provider, provider_account_id: connection.context?.account.provider_account_id,
    reason_code: reason,
    reconnect_attempt: connection.reconnectAttempt,
    open_duration_ms: connection.openedAt == null ? null : Date.now() - connection.openedAt,
  });
  connection.ticketController?.abort();
  clearTimeout(connection.ticketTimer);
  clearTimeout(connection.stableTimer);
  clearTimeout(connection.handshakeTimer);
  clearTimeout(connection.reconnectTimer);
  clearInterval(connection.heartbeatTimer);
  clearTimeout(connection.leaderStatusTimer);
  connection.statusReporter?.close();
  connection.socket?.close(1000);
}

function stopLiveConnection(reason = "configuration_or_consent_unavailable") {
  for (const [key, connection] of liveConnections) stopAccountLiveConnection(key, connection, reason);
}

function scheduleLiveReconnect(context) {
  const connection = liveConnections.get(context.key);
  if (!connection) return;
  clearTimeout(connection.reconnectTimer);
  const cap = Math.min(60_000, 1_000 * 2 ** Math.min(connection.reconnectAttempt, 6));
  const delay = Math.round(cap * (0.5 + Math.random() * 0.5));
  connection.reconnectAttempt += 1;
  connection.reconnectTimer = setTimeout(() => {
    connection.reconnectTimer = null;
    if (liveConnections.get(context.key) === connection) void ensureAccountLiveConnection(context);
  }, delay);
}

async function signedLiveTicket(context, signal) {
  const { config, account } = context;
  const url = liveEndpoint(config);
  if (!url) throw new Error("Live reply endpoint is not configured.");
  const providerAccountId = canonicalProviderAccountId(context);
  const body = JSON.stringify({
    provider: account.provider,
    provider_account_id: providerAccountId,
    installation_id: await installationId(),
  });
  const timestamp = new Date().toISOString();
  const nonce = crypto.randomUUID();
  const bodyHash = await sha256Hex(body);
  const signature = await hmacHex(config.hmac_secret, `POST\n${url.pathname}\n${timestamp}\n${nonce}\n${bodyHash}`);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-omnichat-provider-account-id": providerAccountId,
      "x-omnichat-timestamp": timestamp,
      "x-omnichat-nonce": nonce,
      "x-omnichat-signature": signature,
    },
    body,
    signal,
  });
  if (!response.ok) throw new Error(`Live reply endpoint returned ${response.status}.`);
  const ticket = await response.json();
  if (typeof ticket?.ticket !== "string" || !ticket.ticket) throw new Error("Live reply endpoint returned an invalid ticket.");
  let socketUrl;
  try {
    socketUrl = new URL(ticket.socket_url);
  } catch {
    throw new Error("Live reply endpoint returned an invalid socket URL.");
  }
  if (socketUrl.protocol !== "wss:") throw new Error("Live reply endpoint returned an invalid socket URL.");
  return { ticket: ticket.ticket, socketUrl };
}

async function connectionStatusSnapshot(context) {
  const stored = await readStorage([
    STORAGE.deviceName,
    STORAGE.detectedAccounts,
    STORAGE.pending,
    STORAGE.status,
  ]);
  const adapter = context.adapter ?? providerAdapterForAccount(context.account);
  const policy = await providerReadiness({ ...context, adapter });
  const providerStatus = policy?.evidence?.status ?? policy?.observed_status ?? null;
  const providerStatusTab = policy?.evidence?.tab ?? policy?.observed_tab ?? null;
  await persistProviderSurfaceState(context, adapter, providerStatus, providerStatusTab);
  const status = readAccountState(stored[STORAGE.status], context.key, {});
  const pending = readAccountState(stored[STORAGE.pending], context.key, []);
  const deviceName = normalizeDeviceName(stored[STORAGE.deviceName]);
  const health = buildConnectionHealth({
    provider: context.account.provider,
    tabCount: providerStatusTab ? 1 : 0,
    contentReady: Boolean(policy?.eligible),
    accountDetected: Boolean(policy?.eligible),
    accountMatches: Boolean(policy?.eligible),
    realtimeConnected: Boolean(policy?.eligible),
    lastRealtimeConnectedAt: providerStatus?.last_realtime_connected_at,
    pendingMessages: pending.length,
    status,
  });
  const commandCapabilities = policy?.eligible ? policy.evidence?.command_capabilities : [];
  const platform = await chrome.runtime.getPlatformInfo();
  const id = await installationId();
  const current = sessionEligibility.state(context.key);
  const samePolicy = current?.generation === policy?.generation && current?.context === policy?.context;
  const ready = samePolicy && current?.eligible === true;
  const sendReady = ready && !current?.unknown;
  const receive = samePolicy
    ? policy?.receiveReadiness ?? providerReceiveReadiness(context, current?.evidence?.status)
    : providerReceiveReadiness(context, null);

  return {
    type: "connection_status",
    schema: "omnichat.connection_status",
    version: 1,
    provider: context.account.provider,
    provider_account_id: canonicalProviderAccountId(context),
    installation_id: id,
    device_name: deviceName || null,
    extension_version: chrome.runtime.getManifest().version,
    reported_at: new Date().toISOString(),
    ready,
    send_ready: sendReady,
    send_reason_code: sendReady ? "healthy" : !samePolicy ? "checking_session" : current?.reason_code ?? "provider_unready",
    ...receive,
    sync_ready: Boolean(!current?.unknown && (adapter.id !== "shopee" ? ready : providerStatus?.capabilities?.message_recovery === true)),
    reason_code: !samePolicy ? "checking_session" : current?.reason_code === "ready" ? health.reason_code : current?.reason_code ?? "checking_session",
    ...(ready && current?.readiness_grace_expires_at ? { readiness_grace_expires_at: current.readiness_grace_expires_at } : {}),
    client: { platform: platform.os },
    last_sync_at: health.last_sync_at,
    ...(Array.isArray(commandCapabilities) ? { command_capabilities: ready ? commandCapabilities : [] } : {}),
  };
}

function statusPublishKey(status) {
  return JSON.stringify({
    ready: status.ready,
    send_ready: status.send_ready,
    send_reason_code: status.send_reason_code,
    receive_ready: status.receive_ready,
    receive_reason_code: status.receive_reason_code,
    sync_ready: status.sync_ready,
    reason_code: status.reason_code,
    readiness_grace_expires_at: status.readiness_grace_expires_at ?? null,
    device_name: status.device_name,
    command_capabilities: status.command_capabilities ?? null,
    extension_version: status.extension_version ?? null,
    os: status.client?.platform ?? null,
    last_sync_at: status.last_sync_at ?? null,
  });
}

async function sendConnectionStatus(socket, context) {
  const status = await connectionStatusSnapshot(context);
  const connection = liveConnections.get(context.key);
  const stateKey = statusPublishKey(status);
  const key = `${stateKey}:${Math.floor(Date.now() / 60_000)}`;
  if (socket.readyState !== WebSocket.OPEN || connection?.socket !== socket) return;
  if (!connection.statusReporter) {
    connection.statusReporter = createStatusReporter({
      send: (report) => {
        if (liveConnections.get(context.key)?.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
        socket.send(JSON.stringify(report));
        connection.lastActivityAt = Date.now();
        scheduleKeepalive(context, socket);
      },
      onExhausted: () => void recordLog("warn", "live", "status_unacknowledged", "Readiness report was not acknowledged within the retry budget.", {
        provider: context.account.provider, provider_account_id: context.account.provider_account_id,
      }),
    });
  }
  if (status.reason_code === "messages_pending" && status.ready && status.send_ready && status.receive_ready
    && connection.lastStatusKey === statusPublishKey({ ...status, reason_code: "healthy" })) {
    connection.statusReporter.deferPending(publish);
    return;
  }
  publish();

  function publish() {
    if (socket.readyState !== WebSocket.OPEN || liveConnections.get(context.key)?.socket !== socket) return;
    if (!connection.statusReporter.publish(status, key)) return;
    scheduleLeaderStatusRefresh(context, socket);
    const changed = connection.lastStatusKey !== stateKey;
    if (!changed && Date.now() - (connection.lastReadinessLogAt ?? 0) < 5 * 60_000) return;
    connection.lastStatusKey = stateKey;
    connection.lastReadinessLogAt = Date.now();
    void recordLog("info", "live", changed ? "readiness_changed" : "readiness_snapshot", "Live command channel readiness reported.", {
      provider: context.account.provider,
      provider_account_id: context.account.provider_account_id,
      ...providerPolicyContexts.get(context.key)?.readinessDiagnostics,
      ready: status.ready,
      send_ready: status.send_ready,
      send_reason_code: status.send_reason_code,
      receive_ready: status.receive_ready,
      receive_reason_code: status.receive_reason_code,
      reason_code: status.reason_code,
      readiness_grace_expires_at: status.readiness_grace_expires_at ?? null,
    });
  }
}

function scheduleKeepalive(context, socket) {
  const connection = liveConnections.get(context.key);
  if (connection?.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
  clearTimeout(connection.heartbeatTimer);
  const remaining = Math.max(1, KEEPALIVE_INTERVAL_MS - (Date.now() - connection.lastActivityAt));
  connection.heartbeatTimer = setTimeout(() => {
    if (liveConnections.get(context.key)?.socket !== socket) return;
    sendKeepalive(socket);
    scheduleKeepalive(context, socket);
  }, remaining);
}

function sendKeepalive(socket) {
  const connection = [...liveConnections.values()].find((item) => item.socket === socket);
  if (!connection || socket.readyState !== WebSocket.OPEN) return;
  if (Date.now() - (connection.lastActivityAt ?? 0) < KEEPALIVE_INTERVAL_MS) return;
  socket.send(JSON.stringify({ type: "keepalive" }));
  connection.lastActivityAt = Date.now();
  // Reuse the worker heartbeat when Chrome slows background page timers.
  // The page checks its own poll clock and still needs the ownership grant.
  const context = connection.context;
  if (context?.adapter?.id !== "shopee") return;
  const evidence = sessionEligibility.state(context.key)?.evidence;
  if (evidence?.status.surface === "seller-centre" && evidence.status.chat_open !== false) {
    void providerTabStatus(evidence.tab).catch(error => recordUnexpected("provider_poll_wakeup", error, {
      provider: "shopee", tab_id: evidence.tab.id,
    }));
  }
}

async function ensureLiveConnection() {
  const stateKeys = [
    STORAGE.config,
    STORAGE.consent,
    STORAGE.detectedAccounts,
    STORAGE.serverInitialized,
    STORAGE.unattendedRecovery,
  ];
  const stored = await readStorage(stateKeys);
  const configuredContexts = configuredAccountContexts(stored);

  const contexts = hasServerInitialized(stored) && hasLocalConsent(stored[STORAGE.consent])
    ? await activeLiveCommandContexts(configuredContexts) : [];
  if (hasServerInitialized(stored) && hasLocalConsent(stored[STORAGE.consent])) {
    for (const context of configuredContexts) {
      if (contexts.some((item) => item.key === context.key)) continue;
      const existing = liveConnections.get(context.key);
      if (sessionEligibility.state(context.key)?.retain_transport
        && existing?.socket?.readyState === WebSocket.OPEN) {
        contexts.push(context);
      }
    }
  }
  const pingContexts = apiPingContexts(contexts);
  const canPing = pingContexts.length > 0
    && hasServerInitialized(stored)
    && hasLocalConsent(stored[STORAGE.consent]);
  await ensureApiPingAlarm(canPing);
  const canWatch = configuredContexts.length > 0
    && hasServerInitialized(stored)
    && hasLocalConsent(stored[STORAGE.consent]);
  await ensureProviderHealthAlarm(canWatch);
  // First Sync can initialize the extension while the alarm/status checks
  // above are pending. Never clean up sockets or readiness from that old view.
  const current = await readStorage(stateKeys);
  if (stateKeys.some((key) => JSON.stringify(current[key]) !== JSON.stringify(stored[key]))) {
    return ensureLiveConnection();
  }
  if (!canWatch && await clearProviderRecoveryLiveState() === false) return ensureLiveConnection();
  if (canPing) {
    ensureApiPings(pingContexts);
  }
  if (!hasServerInitialized(stored)
    || !hasLocalConsent(stored[STORAGE.consent])
    || !contexts.length) {
    if (canWatch) stopLiveConnection();
    void recordLog("debug", "live", "not_started", "Live connection is not ready.", {
      consented: hasLocalConsent(stored[STORAGE.consent]),
      configured: configuredContexts.length > 0,
      live_capable: contexts.length > 0,
    });
    return;
  }
  const contextKeys = new Set(contexts.map((context) => context.key));
  for (const [key, connection] of liveConnections) {
    if (contextKeys.has(key)) continue;
    stopAccountLiveConnection(key, connection);
  }
  for (const context of contexts) await ensureAccountLiveConnection(context);
}

async function ensureAccountLiveConnection(context) {
  if (context.account?.provider === "shopee" && context.account.country && context.account.country !== "TH"
    && !await hasRegionalShopeePermission(globalThis.chrome, context.account)) {
    const connection = liveConnections.get(context.key);
    if (connection) stopAccountLiveConnection(context.key, connection, "regional_permission_required");
    return;
  }
  return ensureAccountTransportConnection(context);
}

async function ensureAccountTransportConnection(context) {
  const endpoint = liveEndpoint(context.config);
  if (!endpoint) return;
  let existing = liveConnections.get(context.key) ?? {
    socket: null,
    reconnectTimer: null,
    heartbeatTimer: null,
    leaderStatusTimer: null,
    lastStatusKey: null,
    reconnectAttempt: 0,
    connecting: false,
  };
  if (existing.config && JSON.stringify(existing.config) !== JSON.stringify(context.config)) {
    stopAccountLiveConnection(context.key, existing, "configuration_changed");
    existing = { socket: null, reconnectTimer: null, heartbeatTimer: null, leaderStatusTimer: null,
      lastStatusKey: null, reconnectAttempt: 0, connecting: false };
  }
  existing.config = context.config;
  existing.context = context;
  liveConnections.set(context.key, existing);
  if (existing.socket?.readyState === WebSocket.OPEN) {
    void sendConnectionStatus(existing.socket, context).catch((error) => recordUnexpected("connection_status", error, {
      provider_account_id: context.account.provider_account_id,
    }));
    return;
  }
  if (existing.connecting || existing.reconnectTimer || existing.socket?.readyState === WebSocket.CONNECTING) return;
  // Claim the attempt before storage or ticket requests can yield to another event.
  existing.connecting = true;
  const attemptStartedAt = Date.now();
  try {
    await updateLiveState(context, { socket: "connecting" });
    await recordLog("debug", "live", "connecting", "Connecting live command channel.", {
      provider_account_id: context.account.provider_account_id,
      reconnect_attempt: existing.reconnectAttempt,
    });
    existing.ticketController = new AbortController();
    const ticketTimeout = new Promise((_, reject) => {
      existing.ticketTimer = setTimeout(() => {
        existing.ticketController.abort();
        reject(new Error("Live reply ticket request timed out."));
      }, 10_000);
    });
    const { ticket, socketUrl } = await Promise.race([signedLiveTicket(context, existing.ticketController.signal), ticketTimeout]);
    clearTimeout(existing.ticketTimer);
    if (liveConnections.get(context.key) !== existing) return;
    socketUrl.searchParams.set("ticket", ticket);
    const socket = new WebSocket(socketUrl);
    existing.socket = socket;
    existing.handshakeTimer = setTimeout(() => {
      if (liveConnections.get(context.key)?.socket === socket && socket.readyState === WebSocket.CONNECTING) {
        disconnectReason = "handshake_timeout";
        socket.close();
      }
    }, 10_000);
    let openedAt = null;
    let disconnectReason = "connection_closed";
    socket.addEventListener("open", () => {
      if (liveConnections.get(context.key)?.socket !== socket) {
        socket.close();
        return;
      }
      clearTimeout(existing.handshakeTimer);
      openedAt = existing.openedAt = Date.now();
      existing.lastActivityAt = openedAt;
      existing.lastInboundAt = openedAt;
      existing.stableTimer = setTimeout(() => {
        if (liveConnections.get(context.key)?.socket === socket) existing.reconnectAttempt = 0;
      }, 30_000);
      void updateLiveState(context, { socket: "connected", endpoint_not_found: false });
      void recordLog("info", "live", "connected", "Live command channel connected.", {
        provider_account_id: context.account.provider_account_id,
        connect_duration_ms: openedAt - attemptStartedAt,
      });
      existing.lastStatusKey = null;
      existing.statusReporter?.close();
      existing.statusReporter = null;
      scheduleKeepalive(context, socket);
      void sendConnectionStatus(socket, context)
        .catch((error) => recordUnexpected("connection_status", error, {
          provider_account_id: context.account.provider_account_id,
        }));
    });
    socket.addEventListener("message", (event) => {
      if (liveConnections.get(context.key)?.socket !== socket) return;
      existing.lastActivityAt = Date.now();
      existing.lastInboundAt = existing.lastActivityAt;
      scheduleKeepalive(context, socket);
      void handleLiveCommand(event.data, context, socket);
    });
    socket.addEventListener("close", (event) => {
      if (liveConnections.get(context.key)?.socket === socket) {
        clearTimeout(existing.handshakeTimer);
        clearTimeout(existing.stableTimer);
        existing.statusReporter?.close();
        existing.statusReporter = null;
        existing.socket = null;
        existing.openedAt = null;
        clearInterval(existing.heartbeatTimer);
        existing.heartbeatTimer = null;
        clearTimeout(existing.leaderStatusTimer);
        existing.leaderStatusTimer = null;
        void updateLiveState(context, { socket: "reconnecting", leader: false, leader_installation_id: null });
        void recordLog("warn", "live", "disconnected", "Live command channel disconnected.", {
          provider_account_id: context.account.provider_account_id,
          reconnect_attempt: existing.reconnectAttempt + 1,
          reason_code: disconnectReason,
          close_code: event.code,
          was_clean: event.wasClean,
          open_duration_ms: openedAt === null ? null : Date.now() - openedAt,
          since_last_inbound_ms: existing.lastInboundAt == null ? null : Date.now() - existing.lastInboundAt,
        });
        scheduleLiveReconnect(existing.context);
      }
    });
    socket.addEventListener("error", () => {
      disconnectReason = "transport_error";
      socket.close();
    });
  } catch (error) {
    if (liveConnections.get(context.key) !== existing) return;
    await updateLiveState(context, {
      socket: "reconnecting",
      endpoint_not_found: error?.message === "Live reply endpoint returned 404.",
    });
    await recordUnexpected("live_connection", error, {
      provider_account_id: context.account.provider_account_id,
    });
    scheduleLiveReconnect(existing.context);
  } finally {
    clearTimeout(existing.ticketTimer);
    existing.ticketController = null;
    existing.connecting = false;
  }
}

function scheduleLeaderStatusRefresh(context, socket, attemptsRemaining = 2) {
  const connection = liveConnections.get(context.key);
  if (!connection || connection.socket !== socket) return;
  clearTimeout(connection.leaderStatusTimer);
  connection.leaderStatusTimer = setTimeout(() => {
    void getLiveState(context.account.provider_account_id, context.account.provider).then((result) => {
      if (result?.leader_installation_id || attemptsRemaining <= 0 || socket.readyState !== WebSocket.OPEN) return;
      scheduleLeaderStatusRefresh(context, socket, attemptsRemaining - 1);
    }).catch((error) => recordUnexpected("leader_status", error, {
      provider: context.account.provider,
      provider_account_id: context.account.provider_account_id,
    }));
  }, 1_000);
}

async function handleLiveCommand(raw, context, socket) {
  let command;
  try { command = JSON.parse(raw); } catch { return; }
  if (command?.type === "connection_status_ack") {
    const current = liveConnections.get(context.key);
    if (current?.socket === socket && current.statusReporter?.acknowledge(command) === true && command.ok === true) {
      // Persistence may succeed after the initial leader probes have finished.
      // Refresh the server's actual election result, never infer leadership from ACK.
      scheduleLeaderStatusRefresh(context, socket);
    }
    return;
  }
  const adapter = providerAdapterForCommand(command);
  if (!adapter?.supportsSend(command?.type) || adapter.id !== context.account.provider) return;
  if (messageProviderAccountId(command) !== canonicalProviderAccountId(context)) return;
  if (typeof command.request_id !== "string" || !command.request_id) return;
  // Convert the worker's relative budget once, before queueing. Never compare
  // clocks across devices or give queued commands a fresh execution window.
  const needsMediaUploadBudget = command.type === "send_video" || command.type === "send_file"
    || (adapter.id === "line_personal" && command.type === "send_image");
  const maxTimeoutMs = needsMediaUploadBudget ? 25_000 : 8_000;
  const localTimeoutMs = command.execution_budget_ms === undefined ? maxTimeoutMs
    : Number.isFinite(command.execution_budget_ms) ? Math.max(0, Math.min(maxTimeoutMs, command.execution_budget_ms)) : 0;
  command.deadline_at_ms = Date.now() + localTimeoutMs;
  let acknowledgementStatus = "socket_unavailable";
  const acknowledge = (result) => {
    if (socket.readyState !== WebSocket.OPEN) { acknowledgementStatus = "socket_unavailable"; return; }
    try {
      socket.send(JSON.stringify(result));
      acknowledgementStatus = "submitted_to_socket";
      const connection = liveConnections.get(context.key);
      if (connection?.socket === socket) {
        connection.lastActivityAt = Date.now();
        scheduleKeepalive(context, socket);
      }
    } catch { acknowledgementStatus = "submission_failed"; }
  };
  const key = `${context.key}:${command.request_id}`;
  const now = Date.now();
  for (const [cachedKey, cached] of liveCommandResults) {
    if (cached.expiresAt <= now) liveCommandResults.delete(cachedKey);
  }
  let cached = liveCommandResults.get(key);
  const duplicate = Boolean(cached);
  const selectedGeneration = sessionEligibility.generation(context.key);
  const receivedAt = (globalThis.performance?.now() ?? Date.now());
  let queueDurationMs = 0;
  void recordLog("info", "live_command", "received", "Reply command received.", {
    request_id: command.request_id, provider: adapter.id,
    provider_account_id: context.account.provider_account_id,
    remaining_budget_ms: Math.max(0, command.deadline_at_ms - Date.now()),
    timeout_origin: command.execution_budget_ms === undefined ? "extension_local" : "worker_budget",
  });
  if (!cached) {
    if (liveCommandResults.size >= 200) {
      acknowledge({ type: "send_result", request_id: command.request_id, ok: false, error: "Command channel is busy. Retry after current commands finish." });
      void recordLog("info", "live_command", "completed", "Reply command rejected before execution.", { request_id: command.request_id, provider: adapter.id, command_type: command.type, provider_account_id: context.account.provider_account_id, installation_id: await installationId(), outcome: "rejected", acknowledgement_status: acknowledgementStatus, total_duration_ms: Math.round((globalThis.performance?.now() ?? Date.now()) - receivedAt) });
      return;
    }
    cached = {
      expiresAt: Infinity,
      result: replyQueue.run(context.key, async () => {
        void recordLog("info", "live_command", "queue_started", "Reply command left queue.", { request_id: command.request_id, provider: adapter.id, provider_account_id: context.account.provider_account_id, queue_duration_ms: Math.round((globalThis.performance?.now() ?? Date.now()) - receivedAt) });
        queueDurationMs = Math.round((globalThis.performance?.now() ?? Date.now()) - receivedAt);
        const sent = await sendViaProvider(command, { expectedGeneration: selectedGeneration });
        // A pending extension restart may run as soon as this reply operation exits.
        if (sent?.ok && socket.readyState === WebSocket.OPEN) {
          acknowledge({ type: "send_result", request_id: command.request_id,
            ok: true, provider_message_id: sent.provider_message_id });
        }
        return sent;
      }, { waitMs: localTimeoutMs }).catch((error) => ({
        ok: false, error: error instanceof Error ? error.message : String(error),
        ...(error?.name === "QueueTimeoutError" ? { execution_stage: "queue", dispatch_started: false,
          retryable: true, error_code: "OMNICHAT_DEADLINE_EXPIRED" } : {}),
        ...(sanitizeSendDiagnostics(error?.diagnostics) ? { diagnostics: sanitizeSendDiagnostics(error.diagnostics) } : {}),
      })),
    };
    cached.result = cached.result.then((result) => {
      cached.expiresAt = Date.now() + 120_000;
      return result;
    });
    liveCommandResults.set(key, cached);
  }
  const result = await cached.result;
  if (duplicate && result?.ok && socket.readyState === WebSocket.OPEN) {
    acknowledge({ type: "send_result", request_id: command.request_id,
      ok: true, provider_message_id: result.provider_message_id });
  }
  if (!result?.ok) acknowledge({
    type: "send_result", request_id: command.request_id, ok: false,
    error: result?.error ?? "Reply failed.",
    execution_stage: result?.execution_stage ?? "preparation",
    ...(typeof result?.dispatch_started === "boolean" ? { dispatch_started: result.dispatch_started } : {}),
    retryable: result?.retryable === true,
    ...(result?.error_code ? { error_code: result.error_code } : {}),
    ...(result?.uncertain === true ? { uncertain: true } : {}),
  });
  const sampleSuccess = Array.from(command.request_id).reduce((sum, char) => sum + char.charCodeAt(0), 0) % 20 === 0;
  if (!result?.ok || acknowledgementStatus !== "submitted_to_socket" || sampleSuccess) {
    void recordLog("info", "live_command", "completed", "Reply command completed.", {
      ...sanitizeSendDiagnostics(result?.diagnostics),
      request_id: command.request_id, provider: adapter.id, command_type: command.type,
      provider_account_id: context.account.provider_account_id, installation_id: await installationId(),
      queue_duration_ms: queueDurationMs,
      total_duration_ms: Math.round((globalThis.performance?.now() ?? Date.now()) - receivedAt),
      outcome: result?.ok ? "accepted" : result?.uncertain ? "uncertain" : "rejected",
      acknowledgement_status: acknowledgementStatus,
    });
  }
  if (!result?.ok) {
    await recordUnexpected("live_command", result?.error ?? "Reply failed.", {
      ...sanitizeSendDiagnostics(result?.diagnostics),
      provider: adapter.id,
      command_type: command.type,
      provider_account_id: context.account.provider_account_id,
      request_id: command.request_id,
      installation_id: await installationId(),
    });
    void sendConnectionStatus(socket, context).catch((error) => recordUnexpected("connection_status", error));
  }

}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes[STORAGE.commandTab] || changes[STORAGE.config]) rememberedCommandTabs.clear();
  if (changes[STORAGE.forwardLog] || changes[STORAGE.logUploadEnabled] || changes[STORAGE.serverInitialized] || changes[STORAGE.consent]) {
    preemptAutomaticLogUpload();
    void reconcileLogForwarding().catch(() => {});
  }
  if (changes[STORAGE.config]) {
    void refreshRegionalShopeePermissions().catch(error => recordUnexpected("provider_permissions", error));
  }
  if (changes[STORAGE.consent]) {
    for (const adapter of providerAdapters.list()) invalidateProviderSession(adapter.id, "configuration_or_consent_changed");
  } else if (changes[STORAGE.config]) {
    void reconcileAccountConfiguration(changes[STORAGE.config]).catch(error => recordUnexpected("account_configuration", error));
  }
  if (changes[STORAGE.unattendedRecovery]) {
    void runProviderHealthWatchdog().catch((error) => recordUnexpected("provider_watchdog", error));
  }
  const connectionKeys = [STORAGE.config, STORAGE.consent, STORAGE.detectedAccounts,
    STORAGE.unattendedRecovery, STORAGE.deviceName, STORAGE.status, STORAGE.pending];
  if (connectionKeys.some((key) => changes[key])) {
    void ensureLiveConnection().catch((error) => recordUnexpected("connection_status", error));
  }
});

chrome.permissions.onAdded.addListener(() => {
  void refreshRegionalShopeePermissions().catch(error => recordUnexpected("provider_permissions", error));
});
chrome.permissions.onRemoved.addListener(() => {
  void refreshRegionalShopeePermissions().catch(error => recordUnexpected("provider_permissions", error));
});

// Configuration controls affect one account without resetting peers sharing its tab.
async function reconcileAccountConfiguration({ oldValue, newValue }) {
  const next = new Map((newValue?.accounts ?? []).map(account => [accountConfigKey(account), account]));
  for (const config of oldValue?.accounts ?? []) {
    const key = accountConfigKey(config);
    const replacement = next.get(key);
    if (config.enabled === false || (replacement?.enabled !== false && JSON.stringify(config) === JSON.stringify(replacement))) continue;
    const adapter = providerAdapterForAccount(config);
    if (!key || !adapter) continue;
    const control = accountSyncs.get(key);
    control?.controller.abort();
    sessionEligibility.reset(key);
    const tabId = providerPolicyTabIds.get(key);
    providerPolicyTabIds.delete(key);
    providerPolicyContexts.delete(key);
    providerAutomaticRetryAttempts.delete(key);
    providerAutomaticRetryAt.delete(key);
    const connection = liveConnections.get(key);
    if (connection) stopAccountLiveConnection(key, connection, "configuration_changed");
    const tabs = await providerChatTabs(adapter);
    const targets = new Set([tabId, control?.tabId, control?.lockedTabId, ...tabs.map(tab => tab.id)]);
    await Promise.allSettled([...targets].filter(Number.isInteger).map(id => sendProviderMessage(id, {
      type: "cancel_sync_v3", provider: config.provider, provider_account_id: config.provider_account_id,
    }, { timeoutMs: PROVIDER_STATUS_RESPONSE_TIMEOUT_MS })));
  }
  await ensureLiveConnection();
  await clearDeliveryRetryAlarmIfIdle();
}

async function refreshRegionalShopeePermissions() {
  const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts, STORAGE.commandTab, STORAGE.providerRecoveryTabs]);
  await reconcileRegionalShopeeScripts(chrome, stored[STORAGE.config]);
  for (const context of configuredAccountContexts(stored)) {
    if (await hasRegionalShopeePermission(globalThis.chrome, context.account)) continue;
    const tabIds = new Set([providerPolicyTabIds.get(context.key),
      readAccountState(stored[STORAGE.commandTab], context.key, null),
      providerRecoveryRecord(stored[STORAGE.providerRecoveryTabs], providerRecoveryKey(context.adapter, context.account))?.tab_id,
      ...[...accountSyncs.values()]
        .filter(control => control?.accountKey === context.key).map(control => control.tabId)]);
    for (const tabId of tabIds) {
      if (!Number.isInteger(tabId)) continue;
      void cancelActiveSync("shopee", tabId).catch(() => {});
      void providerMessenger.send(tabId, { type: "cancel_sync_v3", provider: "shopee",
        provider_account_id: context.account.provider_account_id }).catch(() => {});
    }
    sessionEligibility.reset(context.key);
    providerPolicyTabIds.delete(context.key);
    const connection = liveConnections.get(context.key);
    if (connection) stopAccountLiveConnection(context.key, connection, "regional_permission_required");
    await updateLiveState(context, { provider_recovery_state: "needs_attention",
      provider_recovery_reason: "Allow access to this Shopee country in extension settings." });
  }
  await reattachOpenProviderBridges();
}

async function reconnectProviderTab(tab) {
  const tabId = tab?.id;
  if (!Number.isInteger(tabId)) return;
  const adapter = providerAdapters.list().find((candidate) => candidate.matchesUrl(tab.url));
  if (!adapter) return;
  await ensureProviderBridge(tabId, adapter);
  if (adapter.supports("account_detection")) {
    const stored = await readStorage([STORAGE.consent]);
    if (hasLocalConsent(stored[STORAGE.consent])) {
      const result = await detectOpenProviderAccount(adapter.id, tabId);
      if (!result?.ok && adapter.id !== "shopee") {
        throw new Error(result?.error ?? `${providerLabel(adapter)} account detection failed.`);
      }
    }
  }
  await autoStartSellerCentreTab(tab);
  await ensureLiveConnection();
}

function invalidateProviderSession(provider, reason) {
  for (const control of accountSyncs.values()) {
    if (control.adapter.id === provider) control.controller.abort();
  }
  if (provider === "line_oa") for (const batch of lineTabSyncs.values()) batch.controller.abort();
  for (const [tabId, check] of providerBridgeChecks) {
    if (check.provider === provider) providerBridgeChecks.delete(tabId);
  }
  providerSessionEpochs.set(provider, providerSessionEpoch(provider) + 1);
  for (const [key, context] of providerPolicyContexts) {
    if (context.adapter.id !== provider) continue;
    sessionEligibility.reset(key);
    const connection = liveConnections.get(key);
    if (connection) stopAccountLiveConnection(key, connection, reason);
  }
}

function invalidateProviderTab(tabId, reason, loadingUrl) {
  lineTabSyncs.get(tabId)?.controller.abort();
  providerBridgeChecks.delete(tabId);
  providerTabEpochs.set(tabId, (providerTabEpochs.get(tabId) ?? 0) + 1);
  for (const control of [...accountSyncs.values()]) {
    if (loadingUrl && control?.reloadUrl === loadingUrl && control.tabId === tabId) {
      control.reloadUrl = null; // Only the requested same-URL reload may continue this preparation.
      continue;
    }
    if (control?.tabId === tabId || control?.lockedTabId === tabId) {
      control.recoveryCompletion?.reject(Object.assign(new Error("Page changed. Sync again."), { reason_code: "provider_page_changed" }));
      control.controller.abort();
    }
  }
  // Unused tabs cannot tear down another tab's validated account connection.
  for (const [key, evidenceTabId] of providerPolicyTabIds) {
    if (evidenceTabId !== tabId) continue;
    sessionEligibility.reset(key);
    providerPolicyTabIds.delete(key);
    const connection = liveConnections.get(key);
    if (connection) stopAccountLiveConnection(key, connection, reason);
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === "loading") invalidateProviderTab(tabId, "provider_tab_navigated", changeInfo.url ? undefined : tab.url);
  if (changeInfo.url) {
    void ensureLiveConnection().catch((error) => recordUnexpected("connection_status", error));
  }
  if (changeInfo.status !== "complete") return;
  const adapter = providerAdapters.list().find((candidate) => candidate.matchesUrl(tab.url));
  if (!adapter) return;
  void reconnectProviderTab({ ...tab, id: tabId })
    .then(() => runProviderHealthWatchdog())
    .catch((error) => recordUnexpected("provider_bridge_startup", error, { provider: adapter.id }));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  providerRepairAttempts.delete(tabId);
  const wasOwner = pollingOwner.ownsTab(tabId) || [...providerPolicyTabIds.values()].includes(tabId);
  invalidateProviderTab(tabId, "provider_tab_closed");
  sellerCentreLandingStarts.delete(tabId);
  void markClosedProviderRecoveryTab(tabId)
    .then(() => wasOwner ? runProviderHealthWatchdog() : ensureLiveConnection())
    .catch((error) => recordUnexpected("provider_watchdog", error, { tab_id: tabId }));
});

chrome.tabs.onReplaced?.addListener((_addedTabId, removedTabId) => {
  const wasOwner = pollingOwner.ownsTab(removedTabId) || [...providerPolicyTabIds.values()].includes(removedTabId);
  invalidateProviderTab(removedTabId, "provider_tab_replaced");
  void (wasOwner ? runProviderHealthWatchdog() : ensureLiveConnection())
    .catch((error) => recordUnexpected("provider_watchdog", error));
});

chrome.runtime.onStartup.addListener(() => {
  void recordLog("info", "extension", "started", "Extension service worker started.");
  void reconcileLogForwarding().catch(() => {});
  void ensureLiveConnection();
  void refreshRegionalShopeePermissions()
    .catch((error) => recordUnexpected("provider_bridge_startup", error))
    .then(() => runProviderHealthWatchdog())
    .catch((error) => recordUnexpected("provider_watchdog", error));
  void attemptAllDeliveries({ resetBackoff: false });
  void persistShopeeRoutes().catch(error => recordUnexpected("shopee_route_cache", error));
});

chrome.runtime.onUpdateAvailable.addListener((details) => {
  void storeExtensionUpdate({
    status: "available",
    available_version: details.version,
    attempted_at: Date.now(),
  });
});

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason !== "update" || !isVersionBefore(details.previousVersion, DETECTED_ACCOUNTS_RESET_VERSION)) return;
  void reinitializeAfterUpgrade().catch((error) => {
    void recordUnexpected("storage_upgrade", error);
  });
});

void recordLog("info", "extension", "loaded", "Extension service worker loaded.");
void reconcileLogForwarding().catch(() => {});
void ensureLiveConnection();
void refreshRegionalShopeePermissions().catch((error) => recordUnexpected("provider_bridge_startup", error));
void resumeInterruptedSync().catch((error) => recordUnexpected("sync_resume", error));

function isVersionBefore(value, target) {
  const current = String(value ?? "").split(".").map(Number);
  const expected = String(target).split(".").map(Number);
  if (current.length !== expected.length || current.some((part) => !Number.isInteger(part))) return false;
  for (let index = 0; index < expected.length; index += 1) {
    if (current[index] !== expected[index]) return current[index] < expected[index];
  }
  return false;
}

async function reinitializeAfterUpgrade() {
  if (!await resetDetectedAccountsFromConfig()) return;
  let bridgesReady = true;
  for (const adapter of providerAdapters.list()) {
    if (!adapter.supports("account_detection")) continue;
    const tabs = await chrome.tabs.query(
      adapter.tabQueryPattern ? { url: adapter.tabQueryPattern } : {},
    );
    const chatTabs = tabs.filter((tab) => tab.id && adapter.matchesUrl(tab.url));
    for (const tab of chatTabs) {
      try {
        await ensureProviderBridge(tab.id, adapter);
        const result = await providerMessenger.send(tab.id, {
          type: "detect_account_v3",
          provider: adapter.id,
        });
        if (!result?.ok) {
          await recordLog("warn", "account", "detection_failed", `${providerLabel(adapter)} account was not detected after extension upgrade.`, {
            provider: adapter.id,
          });
        }
      } catch (error) {
        bridgesReady = false;
        await recordUnexpected("storage_upgrade", error, { provider: adapter.id });
      }
    }
  }
  if (bridgesReady) await chrome.storage.local.remove(LEGACY_STORAGE.detectedAccount);
}

async function providerChatTabById(adapter, tabId) {
  const id = Number(tabId);
  if (!Number.isInteger(id) || id <= 0) return null;
  try {
    const tab = await chrome.tabs.get(id);
    return tab?.id && adapter.matchesUrl(tab.url) ? tab : null;
  } catch {
    return null;
  }
}

function syncLineTab(tabId, { retry_access } = {}) {
  if (lineTabSyncs.has(tabId)) return lineTabSyncs.get(tabId).task;
  const batch = { controller: new AbortController(), task: null, retryAccess: retry_access !== false };
  lineTabSyncs.set(tabId, batch);
  batch.task = runLineTabSync(tabId, batch).finally(() => {
    if (lineTabSyncs.get(tabId) === batch) lineTabSyncs.delete(tabId);
  });
  return batch.task;
}

async function runLineTabSync(tabId, batch) {
  return syncAccountsForTab("line_oa", tabId, "manual", { controller: batch.controller, retry_access: batch.retryAccess });
}

async function exactProviderAccountTab(context, tabId, { shared_session = false } = {}) {
  if (!Number.isInteger(tabId) || tabId <= 0) throw new Error("A valid provider tab is required.");
  const tab = await providerChatTabById(context.adapter, tabId);
  if (!tab) throw new Error("The selected provider tab is no longer open.");
  if (context.adapter.matchesAccountUrl && !context.adapter.matchesAccountUrl(tab.url, context.account)) throw new Error("The selected provider tab is in a different country.");
  const tabContext = providerTabContext(tab, context.adapter.id);
  await ensureProviderBridge(tab.id, context.adapter);
  const status = await providerTabStatus(tab);
  const current = await providerChatTabById(context.adapter, tabId);
  if (!current || current.url !== tab.url || tabContext !== providerTabContext(tab, context.adapter.id)) {
    throw new Error("The selected provider tab changed. Retry from its current page.");
  }
  if (context.adapter.id === "line_oa") {
    const botId = context.account.bot_id || context.config.bot_id;
    let openBotId = "";
    try { openBotId = decodeURIComponent(new URL(tab.url).pathname.split("/")[1] ?? ""); } catch { /* Invalid URL cannot identify an account. */ }
    if ((!shared_session && (!botId || openBotId !== botId)) || status?.account_access_verified !== true
      || !status.accessible_account_ids?.includes(context.account.provider_account_id)) {
      throw new Error("Open this LINE account in the selected tab before syncing.");
    }
  } else if (status?.current_provider_account_id !== context.account.provider_account_id) {
    throw new Error("The selected provider tab is signed in to a different account.");
  }
  return tab;
}

function shopeeSyncError(reason, message) {
  return Object.assign(new Error(message), { syncReason: reason });
}

async function syncTabPolicy(context, signal) {
  const policy = await providerReadiness(context);
  // A confirmed mismatch also cancels the job. Preserve the actionable reason.
  if (policy?.reason_code === "wrong_account" && context.adapter.id === "shopee") {
    throw shopeeSyncError("shop_conflict", "Check the signed-in shops before syncing.");
  }
  throwIfSyncCancelled(signal);
  if (policy?.reason_code === "wrong_account") throw new Error("Provider account access changed or tabs report conflicting accounts. Verify the account and try Sync again.");
  return policy;
}

function canSyncTab(status, context) {
  return providerTabCanSend(status, context) && status?.capabilities?.message_recovery === true
    && !(status.surface === "seller-centre" && status.chat_open === false);
}

function shopeeSyncBlocker(status) {
  if (status.surface === "seller-centre" && status.chat_open === false) return "chat_closed";
  if (status.list_ready === false) return "list_missing";
  if (status.history_ready === false) return "history_missing";
  return "tab_unready";
}

async function syncTabCandidates(context, source) {
  const { adapter, account } = context;
  const peers = (await providerChatTabs(adapter))
    .filter(tab => tab.id !== source.id && providerAccountMatchesTab(adapter, account, tab));
  return [source, ...orderProviderTabs(adapter, peers)];
}

function missingShopeeList(status, accountId) {
  return status?.current_provider_account_id === accountId && ["webchat", "new-webchat"].includes(status.surface)
    && status.list_ready === false && status.history_ready === true;
}

// A single wait budget for the whole shop. Never combine evidence across tabs.
async function waitForShopeeSyncTab(context, source, signal, reloadControl) {
  let preparationStarted = false;
  const deadline = Date.now() + 15_000;
  const accountId = context.account.provider_account_id;
  let reason = "tab_unready";
  while (Date.now() < deadline) {
    throwIfSyncCancelled(signal);
    const candidates = await syncTabCandidates(context, source);
    const statuses = await Promise.all(candidates.map(providerTabStatus));
    throwIfSyncCancelled(signal);
    if (statuses.some(status => status?.current_provider_account_id && status.current_provider_account_id !== accountId)) {
      throw shopeeSyncError("shop_conflict", "Check the signed-in shops before syncing.");
    }
    const matching = statuses.filter(status => status?.current_provider_account_id === accountId);
    // Ignore evidence from the old document until Chrome reports the reload.
    // A verified peer can take over while the source is still initializing.
    const offset = reloadControl?.reloadUrl ? 1 : 0;
    if (statuses.slice(offset).some(status => status?.current_provider_account_id === accountId
      && canSyncTab(status, context))) return candidates.slice(offset);
    reason = matching.length ? shopeeSyncBlocker(matching[0]) : "tab_unready";
    // Undefined means no reload yet. Navigation consumes the URL by setting it to null.
    if (reloadControl?.retryAccess && reloadControl.reloadUrl === undefined
      && missingShopeeList(statuses[0], accountId)
      && await reloadMissingShopeeList(context, source, reloadControl, signal, deadline)) continue;
    // Only open the verified source panel. Keep checking peers while it initializes.
    if (!preparationStarted && statuses[0]?.current_provider_account_id === accountId
      && shopeeSyncBlocker(statuses[0]) === "chat_closed") {
      preparationStarted = true;
      void prepareProviderTab(source, context.adapter, signal).catch(error => {
        if (!signal?.aborted) return recordUnexpected("shopee_sync_preparation", error, { provider: "shopee", tab_id: source.id });
      });
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(750, Math.max(0, deadline - Date.now()))));
  }
  throwIfSyncCancelled(signal);
  throw shopeeSyncError(reason, "Shopee chat is not ready for sync.");
}

async function reloadMissingShopeeList(context, source, control, signal, deadline) {
  return replyQueue.runIfIdle(context.key, async isUncontended => {
    await syncTabPolicy(context, signal);
    const tab = await providerChatTabById(context.adapter, source.id);
    if (!tab || tab.url !== source.url || tab.status !== "complete") return false;
    const status = await providerTabStatus(tab);
    throwIfSyncCancelled(signal);
    if (!missingShopeeList(status, context.account.provider_account_id)
      || Date.now() >= deadline || !isUncontended() || activeProviderSendAccounts.has(context.key)) return false;
    if (status.safe_to_reload !== true) throw shopeeSyncError("reload_blocked", "Check Shopee for unsent drafts before retrying.");
    control.reloadUrl = tab.url;
    await chrome.tabs.reload(tab.id);
    await recordLog("info", "sync", "list_reload", "Reloaded Shopee to recover the conversation list.", {
      provider: "shopee", provider_account_id: context.account.provider_account_id, tab_id: tab.id,
    });
    return true;
  });
}

// Manual Sync keeps its freshly verified account scope, but may use a ready peer tab.
async function manualSyncTab(context, sourceTabId, { shared_session = false, verified_context, signal, control } = {}) {
  const adapter = context.adapter;
  const source = await providerChatTabById(adapter, sourceTabId);
  if (!source) {
    if (adapter.id === "shopee") throw shopeeSyncError("chat_closed", "Open Shopee chat.");
    throw new Error("Open this account's chat, then try Sync.");
  }
  if (!providerAccountMatchesTab(adapter, context.account, source)) throw new Error("The selected provider tab is in a different country.");
  const sourceContext = providerTabContext(source, adapter.id);
  if (verified_context && verified_context !== sourceContext) throw syncCancelledError();
  if (!verified_context) {
    const detection = await detectOpenProviderAccount(adapter.id, sourceTabId);
    throwIfSyncCancelled(signal);
    if (!detection?.ok) throw new Error(detection?.error || "Could not verify the selected provider account.");
    if (!detection.accounts?.some(account => account.provider_account_id === context.account.provider_account_id)) {
      if (adapter.id === "shopee") throw shopeeSyncError("wrong_shop", "Verify the selected Shopee shop.");
      throw new Error("The selected provider tab is signed in to a different account.");
    }
  }
  const currentSource = await providerChatTabById(adapter, sourceTabId);
  if (!currentSource || sourceContext !== providerTabContext(currentSource, adapter.id)) throw syncCancelledError();
  await syncTabPolicy(context, signal);
  const candidates = await syncTabCandidates(context, source);
  const ready = await selectSyncTab(context, candidates, source, shared_session, signal);
  if (ready) return ready;
  if (adapter.id !== "shopee") throw new Error("Open this account's chat, then try Sync.");

  const refreshed = await waitForShopeeSyncTab(context, source, signal, control);
  if (control?.reloadUrl !== null && sourceContext !== providerTabContext(source, adapter.id)) throw syncCancelledError();
  // A status probe is only a hint. Repeat the full identity and policy checks.
  const recovered = await selectSyncTab(context, refreshed, source, shared_session, signal);
  if (!recovered) throw shopeeSyncError("tab_unready", "Refresh Shopee and retry Sync.");
  return recovered;
}

async function selectSyncTab(context, candidates, source, shared_session, signal) {
  const adapter = context.adapter;
  const sourceTabId = source.id;
  for (const candidate of candidates) {
    throwIfSyncCancelled(signal);
    let tab, epoch, status;
    try {
      tab = await exactProviderAccountTab(context, candidate.id, { shared_session });
      epoch = providerTabContext(tab, adapter.id);
      status = await providerTabStatus(tab);
    } catch {
      throwIfSyncCancelled(signal);
      continue; // Inaccessible peers cannot widen the requested account scope.
    }
    throwIfSyncCancelled(signal);
    if (epoch !== providerTabContext(tab, adapter.id)) continue;
    if (!canSyncTab(status, context)) continue;
    const currentPolicy = await syncTabPolicy(context, signal);
    if (!currentPolicy?.eligible || currentPolicy.unknown || epoch !== providerTabContext(tab, adapter.id)) continue;
    if (candidate.id !== sourceTabId) await recordLog("info", "sync", "tab_fallback", "Manual Sync selected another ready tab for the same account.", {
      provider: adapter.id, provider_account_id: context.account.provider_account_id,
      source_tab_id: sourceTabId, tab_id: tab.id,
      source_surface: adapter.surfaceForUrl?.(source.url) ?? adapter.id,
      surface: status.surface ?? adapter.id, reason_code: "selected_tab_unready",
    });
    return { tab, epoch, generation: currentPolicy.generation };
  }
  return null;
}

// Display metadata is applied only to the same configured account/session that requested it.
// A combined scan bounds acquisition to 30 seconds; message recovery may finish later.
async function persistAccountMetadata(result, context, { startedEpoch, epoch, tab, tabContext, signal }) {
  const provider = context.adapter.id;
  const providerAccountId = context.account.provider_account_id;
  return exclusive(async () => {
    const current = await readStorage([STORAGE.config, STORAGE.consent, STORAGE.detectedAccounts]);
    throwIfSyncCancelled(signal);
    const currentContext = accountContextFor(current, providerAccountId, provider);
    const scope = await metadataScope(context);
    const currentScope = currentContext ? await metadataScope(currentContext) : null;
    throwIfSyncCancelled(signal);
    if (metadataErasing || startedEpoch !== metadataEpoch || epoch !== providerSessionEpoch(provider)
      || tabContext !== providerTabContext(tab, provider) || !currentContext
      || !hasLocalConsent(current[STORAGE.consent]) || scope !== currentScope) {
      throw new Error("Account context changed during refresh.");
    }
    if (!result?.ok) return { ok: false, customer_count: 0, error: "Metadata refresh failed. Cached information was kept." };
    const account = result.account?.provider_account_id === providerAccountId
      ? { ...result.account, provider } : null;
    if (account) await writeStorage({ [STORAGE.detectedAccounts]: mergeDetectedAccounts(
      current[STORAGE.detectedAccounts], [account], { refreshMetadata: true }) });
    const profiles = (Array.isArray(result.profiles) ? result.profiles : []).slice(0, 100)
      .filter((profile) => profile.provider_account_id === providerAccountId);
    throwIfSyncCancelled(signal);
    const count = await customerMetadata.refresh(scope, profiles);
    let persistenceFailed = false;
    try { await customerMetadata.flush(); } catch {
      persistenceFailed = true;
      if (!metadataCacheWarningReported) {
        metadataCacheWarningReported = true;
        void recordLog("warn", "metadata", "cache_save_failed", "Display metadata could not be saved locally.");
      }
    }
    return { ok: true, account_refreshed: Boolean(account), customer_count: count,
      partial: result.partial === true || persistenceFailed };
  });
}

async function detectOpenProviderAccount(provider = shopeeAdapter.id, preferredTabId = null) {
  const adapter = providerAdapterForId(provider);
  if (!adapter) return { ok: false, error: `Unsupported provider: ${provider}.` };
  if (!adapter.supports("account_detection")) {
    return { ok: false, error: `${providerLabel(adapter)} does not support account detection.` };
  }
  const label = providerLabel(adapter);
  const hasPreferredTab = preferredTabId !== null && preferredTabId !== undefined;
  const tab = hasPreferredTab
    ? await providerChatTabById(adapter, preferredTabId)
    : await findReadyProviderChatTab(adapter) ?? await findProviderChatTab(adapter);
  if (!tab) {
    await recordLog("warn", "account", "tab_missing", `${label} tab was not found.`, { provider: adapter.id });
    return { ok: false, error: `Open ${label} to detect the account ID.` };
  }
  await recordLog("info", "account", "detection_started", `Detecting ${label} account.`, { provider: adapter.id });
  await ensureProviderBridge(tab.id, adapter);
  const result = await providerMessenger.send(tab.id, {
    type: "detect_account_v3",
    provider: adapter.id,
  });
  await recordLog(
    result?.ok ? "info" : "warn",
    "account",
    result?.ok ? "detected" : "detection_failed",
    result?.ok ? `${label} account detected.` : `${label} account was not detected.`,
    { provider: adapter.id, ...(result?.ok ? {} : diagnosticErrorDetails(result?.error)) },
  );
  return result;
}

async function findProviderChatTab(adapter) {
  const tabs = await providerChatTabs(adapter);
  return orderProviderTabs(adapter, tabs)[0] ?? null;
}

async function providerChatTabs(adapter) {
  if (!adapter) return [];
  const tabs = await chrome.tabs.query(
    adapter.tabQueryPattern ? { url: adapter.tabQueryPattern } : {},
  );
  return tabs.filter((tab) => tab.id && adapter.matchesUrl(tab.url));
}

function orderProviderTabs(adapter, tabs, preferredTabId = null) {
  const priority = new Map((adapter?.surfacePriority ?? []).map((surface, index) => [surface, index]));
  return [...tabs].sort((left, right) => {
    const leftRank = priority.get(adapter?.surfaceForUrl?.(left.url)) ?? Number.MAX_SAFE_INTEGER;
    const rightRank = priority.get(adapter?.surfaceForUrl?.(right.url)) ?? Number.MAX_SAFE_INTEGER;
    if (leftRank !== rightRank) return leftRank - rightRank;
    const leftActive = left.active === true ? 1 : 0;
    const rightActive = right.active === true ? 1 : 0;
    if (leftActive !== rightActive) return rightActive - leftActive;
    const leftPreferred = left.id === preferredTabId ? 1 : 0;
    const rightPreferred = right.id === preferredTabId ? 1 : 0;
    return rightPreferred - leftPreferred || Number(left.id ?? 0) - Number(right.id ?? 0);
  });
}

async function providerTabStatus(tab) {
  if (!tab?.id) return null;
  const adapter = providerAdapters.list().find((item) => item.matchesUrl(tab.url));
  if (!adapter) return null;
  const key = providerTabContext(tab, adapter.id);
  if (providerStatusProbes.has(key)) return providerStatusProbes.get(key);
  const probe = (async () => {
    try {
      const result = await sendProviderMessage(tab.id, { type: "get_provider_status_v3" }, {
        label: "Provider", operation: "status request", timeoutMs: PROVIDER_STATUS_RESPONSE_TIMEOUT_MS,
      });
      if (!result || result.ok === false) invalidateBridgeVerification(tab.id);
      return key === providerTabContext(tab, adapter.id) && result && typeof result === "object" ? result : null;
    } catch { invalidateBridgeVerification(tab.id); return null; }
  })().finally(() => { if (providerStatusProbes.get(key) === probe) providerStatusProbes.delete(key); });
  providerStatusProbes.set(key, probe);
  return probe;
}

function providerTabIsReady(status, adapter) {
  if (typeof adapter?.providerStatusReady === "function") {
    return adapter.providerStatusReady(status) === true;
  }
  return Boolean(status?.ok);
}

function providerTabCanSend(status, context) {
  const verifiedAt = Date.parse(status?.send_verified_at ?? "");
  if (!Number.isFinite(verifiedAt) || verifiedAt > Date.now() || Date.now() - verifiedAt >= 120_000) return false;
  const adapter = context.adapter ?? providerAdapterForAccount(context.account);
  return (adapter?.id === "shopee" ? status?.surface_ready === true : providerTabIsReady(status, adapter))
    && (adapter?.id !== "shopee"
      || status?.current_provider_account_id === context.account.provider_account_id)
    && (adapter?.id !== "line_oa" || (status?.account_access_verified === true
      && status.accessible_account_ids?.includes(context.account.provider_account_id)));
}

function providerTabHealthy(status, adapter) {
  if (typeof adapter?.providerStatusHealthy === "function") {
    return adapter.providerStatusHealthy(status, { staleMs: PROVIDER_HEALTH_STALE_MS }) === true;
  }
  if (!providerTabIsReady(status, adapter)) return false;
  if (status?.realtime_connected !== true) return false;
  const checkedAtValue = typeof status?.last_provider_check_at === "string"
    ? status.last_provider_check_at.trim()
    : "";
  if (!checkedAtValue) return true;
  const checkedAt = Date.parse(checkedAtValue);
  return Number.isFinite(checkedAt) && Date.now() - checkedAt <= PROVIDER_HEALTH_STALE_MS;
}

async function isReadyProviderTab(tab, adapter) {
  if (!tab?.id || !adapter?.matchesUrl(tab.url)) return false;
  return providerTabIsReady(await providerTabStatus(tab), adapter);
}

async function findReadyProviderChatTab(adapter) {
  const tabs = await providerChatTabs(adapter);
  for (const tab of orderProviderTabs(adapter, tabs)) {
    if (await isReadyProviderTab(tab, adapter)) return tab;
  }
  return null;
}

async function ensureProviderBridge(tabId, adapter, { reuseVerified = false } = {}) {
  if (!adapter) throw new Error("Provider adapter is unavailable.");
  const epoch = providerTabEpochs.get(tabId) ?? 0;
  const existing = providerBridgeChecks.get(tabId);
  if (existing?.provider === adapter.id && existing.epoch === epoch) {
    if (existing.pending) return existing.pending;
    if (reuseVerified && existing.verified) return;
  }
  const check = { provider: adapter.id, epoch, verified: false, pending: null };
  providerBridgeChecks.set(tabId, check);
  check.pending = verifyProviderBridge(tabId, adapter).then(() => {
    if ((providerTabEpochs.get(tabId) ?? 0) !== epoch || providerBridgeChecks.get(tabId) !== check) {
      throw new Error("Provider document changed during bridge verification. Retry after it is ready.");
    }
    check.verified = true;
  }).catch((error) => {
    if (providerBridgeChecks.get(tabId) === check) providerBridgeChecks.delete(tabId);
    throw error;
  }).finally(() => { check.pending = null; });
  return check.pending;
}

async function verifyProviderBridge(tabId, adapter, repair = true) {
  if (!adapter) throw new Error("Provider adapter is unavailable.");
  if (adapter.transport === "extension_page") {
    if (!providerMessenger.has(tabId)) throw new Error("Open the LINE Personal connection tab and reconnect.");
    return;
  }
  const label = providerLabel(adapter);
  let response = null;
  let pingFailed = false;
  let bridgeReady = false;
  try {
    response = await sendProviderMessage(tabId, { type: "ping_v3" }, {
      label, operation: "bridge ping", timeoutMs: PROVIDER_STATUS_RESPONSE_TIMEOUT_MS,
    });
    bridgeReady = Boolean(
      response?.ok
      && response.bridge_protocol_version === BRIDGE_PROTOCOL_VERSION
      && response.bridge_source === BRIDGE_SOURCE
      && response.recovery_watchdog_version === 1,
    );
    if (bridgeReady) {
      try {
        bridgeReady = (await providerMainBridgeStatus(tabId, adapter)).ready === true;
      } catch {
        bridgeReady = false;
      }
    }
    if (bridgeReady) {
      await recordLog("debug", "provider", "content_ready", `${label} content bridge is ready.`, {
        provider: adapter.id,
      });
      return;
    }
  } catch {
    pingFailed = true;
  }

  if (!bridgeReady && !repair) throw new Error(`${label} bridge needs repair.`);
  if (!bridgeReady && await reinjectProviderBridge(tabId, adapter)) {
    try {
      response = await sendProviderMessage(tabId, { type: "ping_v3" }, {
        label, operation: "bridge ping", timeoutMs: PROVIDER_STATUS_RESPONSE_TIMEOUT_MS,
      });
      bridgeReady = Boolean(
        response?.ok
        && response.bridge_protocol_version === BRIDGE_PROTOCOL_VERSION
        && response.bridge_source === BRIDGE_SOURCE
        && response.recovery_watchdog_version === 1,
      );
      if (bridgeReady) {
        try {
          bridgeReady = (await providerMainBridgeStatus(tabId, adapter)).ready === true;
        } catch {
          bridgeReady = false;
        }
      }
      if (bridgeReady) {
        await recordLog("info", "provider", "bridge_reinjected", `${label} content bridge was reattached without refreshing the page.`, {
          provider: adapter.id,
          surface: adapter.surfaceForUrl?.((await chrome.tabs.get(tabId)).url) ?? null,
        });
        return;
      }
    } catch {
      // The injected bridge did not attach; report the actionable failure below.
    }
  }

  const observedProtocol = Number.isInteger(response?.bridge_protocol_version)
    ? response.bridge_protocol_version
    : null;
  await recordLog("warn", "provider", "content_unready", `${label} content bridge is not ready. Refresh the tab manually before retrying.`, {
    provider: adapter.id,
    reason: pingFailed
      ? "no_response"
      : observedProtocol === null
        ? "invalid_response"
        : "protocol_mismatch",
    expected_bridge_protocol: BRIDGE_PROTOCOL_VERSION,
    expected_bridge_source: BRIDGE_SOURCE,
    ...(observedProtocol === null ? {} : { observed_bridge_protocol: observedProtocol }),
    ...(typeof response?.bridge_source === "string" ? { observed_bridge_source: response.bridge_source } : {}),
  });
  throw new Error(`${label} content bridge is not ready. Refresh the tab manually and try again.`);
}

async function prepareProviderTab(tab, adapter, signal) {
  if (!tab?.id || adapter?.id !== "shopee") return { ok: true };
  if (adapter.surfaceForUrl?.(tab.url) !== "seller-centre") return { ok: true };
  await ensureProviderBridge(tab.id, adapter);
  throwIfSyncCancelled(signal);
  const requestId = `prepare:${Date.now()}:${tab.id}`;
  const result = await sendProviderMessage(tab.id, {
    type: "prepare_provider_v3",
    provider: adapter.id,
    request_id: requestId,
  }, {
    label: providerLabel(adapter),
    operation: "surface preparation",
    timeoutMs: PROVIDER_PREPARATION_TIMEOUT_MS,
  });
  if (!result?.ok) {
    throw new Error(result?.error || "Shopee Seller Centre chat could not be prepared.");
  }
  return result;
}

async function resetProviderRecovery(tabId) {
  if (!chrome.scripting?.executeScript) return false;
  const resetResult = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: () => {
      const reason = "Provider bridge reconnected; retrying recovery.";
      const control = window.__omnichatLineOABridgeControl ?? window.__omnichatRealtimeBridgeControl;
      if (typeof control?.resetRecovery === "function") {
        return { ok: true, hadRecovery: Boolean(control.resetRecovery(reason)) };
      }
      const state = window.__omnichatRealtimeState;
      if (!state) return { ok: false, hadRecovery: false };
      const hadRecovery = Boolean(
        state.recoveryInFlight
        || state.recoveryRequestId
        || state.acknowledgements?.size,
      );
      state.recoveryAbortController?.abort();
      for (const [acknowledgementId, acknowledge] of state.acknowledgements ?? []) {
        state.acknowledgements.delete(acknowledgementId);
        try {
          acknowledge({ ok: false, error: reason });
        } catch {
          // A stale acknowledgement must not prevent bridge reattachment.
        }
      }
      state.recoveryRequestId = null;
      state.recoveryInFlight = false;
      state.recoveryAbortController = null;
      const currentEpoch = Number(state.recoveryEpoch);
      state.recoveryEpoch = (Number.isFinite(currentEpoch) ? currentEpoch : 0) + 1;
      return { ok: true, hadRecovery };
    },
  });
  const hadRecovery = resetResult?.[0]?.result?.hadRecovery === true;
  if (hadRecovery) {
    // Let an interrupted page-side recovery observe the cancellation before
    // a newly requested recovery starts.
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return hadRecovery;
}

async function providerMainBridgeStatus(tabId, adapter) {
  if (adapter?.transport === "extension_page") return { ready: providerMessenger.has(tabId) };
  const mainBridge = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    args: [BRIDGE_SOURCE, adapter?.id, LINE_MAIN_BRIDGE_COMPATIBILITY_VERSION, SHOPEE_MAIN_BRIDGE_COMPATIBILITY_VERSION],
    func: (bridgeSource, providerId, lineCompatibilityVersion, shopeeCompatibilityVersion) => ({
      ready: Boolean(
        providerId === "line_oa"
          ? globalThis.OmnichatProviderAdapters?.get?.("line_oa")
            && window.__omnichatLineOABridgeControl?.source === bridgeSource
            && window.__omnichatLineOABridgeControl?.combined_metadata_sync === true
            && window.__omnichatLineOABridgeControl?.bounded_message_ids === true
            && window.__omnichatLineOABridgeControl?.grace_classification === true
            // Existing page scripts predate this field and use compatibility v1.
            && (window.__omnichatLineOABridgeControl?.compatibility_version ?? 1) === lineCompatibilityVersion
            && typeof window.__omnichatLineOABridgeControl?.dispose === "function"
          : globalThis.OmnichatShopeeUrl
            && globalThis.OmnichatProviderAdapters?.get?.("shopee")
            && window.__omnichatRealtimeState
            && window.__omnichatRealtimeBridgeControl?.source === bridgeSource
            && window.__omnichatRealtimeBridgeControl?.combined_metadata_sync === true
            && window.__omnichatRealtimeBridgeControl?.fresh_provider_status === true
            && window.__omnichatRealtimeBridgeControl?.bounded_message_ids === true
            && window.__omnichatRealtimeBridgeControl?.grace_classification === true
            && (window.__omnichatRealtimeBridgeControl?.compatibility_version ?? 1) === shopeeCompatibilityVersion
            && typeof window.__omnichatRealtimeBridgeControl?.dispose === "function"
            && typeof window.__omnichatRealtimeBridgeControl?.resetRecovery === "function"
            && typeof window.__omnichatRealtimeBridgeControl?.prepareSellerCentre === "function",
      ),
      hasUrl: Boolean(globalThis.OmnichatShopeeUrl),
      hasAdapters: Boolean(globalThis.OmnichatProviderAdapters?.get),
      hasProviderAdapter: Boolean(globalThis.OmnichatProviderAdapters?.get?.(providerId)),
      bridge_version: providerId === "line_oa"
        ? window.__omnichatLineOABridgeControl?.bridge_version ?? null
        : null,
    }),
  });
  return mainBridge?.[0]?.result ?? {};
}

async function retireProviderMainBridge(tabId) {
  invalidateBridgeVerification(tabId);
  const result = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: () => {
      const reason = "Provider bridge reattached.";
      const state = window.__omnichatRealtimeState;
      const hadRecovery = Boolean(
        state?.recoveryInFlight
        || state?.recoveryRequestId
        || state?.acknowledgements?.size,
      );
      const control = window.__omnichatRealtimeBridgeControl;
      // Older open pages clear pending work on disposal. Preserve only the
      // unfinished summaries for the replacement in this same document.
      if (typeof control?.dispose === "function") {
        const shop = state?.currentAccountId;
        const pending = state?.pendingSellerCentreMessages;
        const retry = shop && pending instanceof Map && pending.size ? new Map(pending) : null;
        const disposed = Boolean(control.dispose(reason));
        if (disposed && retry && state.currentAccountId === shop) state.pendingSellerCentreMessages = retry;
        return {
          hadRecovery,
          disposed,
          source: typeof control.source === "string" ? control.source : null,
        };
      }
      if (!state) return { hadRecovery, disposed: false, source: null };
      state.recoveryAbortController?.abort();
      for (const [acknowledgementId, acknowledge] of state.acknowledgements ?? []) {
        state.acknowledgements.delete(acknowledgementId);
        try {
          acknowledge({ ok: false, error: reason });
        } catch {
          // A stale acknowledgement must not prevent bridge reattachment.
        }
      }
      state.recoveryRequestId = null;
      state.recoveryInFlight = false;
      state.recoveryAbortController = null;
      const currentEpoch = Number(state.recoveryEpoch);
      state.recoveryEpoch = (Number.isFinite(currentEpoch) ? currentEpoch : 0) + 1;
      if (state.sellerCentrePollingTimer != null) clearInterval(state.sellerCentrePollingTimer);
      state.sellerCentrePollingTimer = null;
      state.sellerCentrePollingStarted = false;
      state.pollingRefreshInFlight = false;
      state.pollingConnected = false;
      state.pollingConnectedAt = null;
      state.sellerCentreChatOpenPromise = null;
      state.socket = null;
      return {
        hadRecovery,
        disposed: false,
        source: typeof control?.source === "string" ? control.source : null,
      };
    },
  });
  const retired = result?.[0]?.result ?? {};
  if (retired.hadRecovery === true) {
    // Let an interrupted page-side recovery observe the cancellation before
    // a newly attached content bridge begins another recovery.
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return retired;
}

async function retireProviderContentBridge(tabId) {
  invalidateBridgeVerification(tabId);
  const result = await chrome.scripting.executeScript({
    target: { tabId },
    world: "ISOLATED",
    func: () => {
      const control = globalThis.__omnichatContentBridgeControl;
      if (typeof control?.dispose !== "function") return { disposed: false, source: null };
      return {
        disposed: Boolean(control.dispose("Content bridge reattached.")),
        source: typeof control.source === "string" ? control.source : null,
      };
    },
  });
  return result?.[0]?.result ?? {};
}

async function reinjectProviderBridge(tabId, adapter, { replacePage = false } = {}) {
  if (!chrome.scripting?.executeScript || !adapter) return false;
  const inFlight = providerBridgeReinjections.get(tabId);
  if (inFlight) return inFlight;
  const reinjection = (async () => {
    try {
      const mainStatus = await providerMainBridgeStatus(tabId, adapter);
      if (replacePage || mainStatus.ready !== true) {
        await retireProviderMainBridge(tabId);
        const mainFiles = adapter.id === "line_oa"
          ? [
            ...(mainStatus.hasAdapters ? [] : ["lib/provider-adapters.js"]),
            ...(mainStatus.hasProviderAdapter ? [] : ["lib/line-oa.js"]),
            "line-oa-realtime.js",
          ]
          : [
            ...(mainStatus.hasUrl ? [] : ["lib/shopee-url.js"]),
            ...(mainStatus.hasAdapters ? [] : ["lib/provider-adapters.js"]),
            ...(mainStatus.hasProviderAdapter ? [] : ["lib/shopee-adapter.js"]),
            "lib/shopee-video.js",
            "lib/message-id-cache.js",
            "shopee-realtime.js",
          ];
        await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          files: mainFiles,
        });
      } else {
        await resetProviderRecovery(tabId);
      }
      await retireProviderContentBridge(tabId);
      const isolatedBridge = await chrome.scripting.executeScript({
        target: { tabId },
        world: "ISOLATED",
        args: [adapter.id],
        func: (providerId) => ({
          hasUrl: Boolean(globalThis.OmnichatShopeeUrl),
          hasShopee: typeof globalThis.OmnichatShopee?.parseShopeeMessages === "function",
          hasAdapters: Boolean(globalThis.OmnichatProviderAdapters?.get),
          hasProviderAdapter: Boolean(globalThis.OmnichatProviderAdapters?.get?.(providerId)),
        }),
      });
      const isolatedStatus = isolatedBridge?.[0]?.result ?? {};
      const isolatedFiles = adapter.id === "line_oa"
        ? [
          ...(isolatedStatus.hasAdapters ? [] : ["lib/provider-adapters.js"]),
          ...(isolatedStatus.hasProviderAdapter ? [] : ["lib/line-oa.js"]),
          "lib/message-id-cache.js",
          "content.js",
        ]
        : [
          ...(isolatedStatus.hasUrl ? [] : ["lib/shopee-url.js"]),
          ...(isolatedStatus.hasShopee ? [] : ["lib/shopee.js"]),
          ...(isolatedStatus.hasAdapters ? [] : ["lib/provider-adapters.js"]),
          ...(isolatedStatus.hasProviderAdapter ? [] : ["lib/shopee-adapter.js"]),
          "lib/message-id-cache.js",
          "content.js",
        ];
      await chrome.scripting.executeScript({
        target: { tabId },
        world: "ISOLATED",
        files: isolatedFiles,
      });
      return true;
    } catch (error) {
      await recordUnexpected("provider_bridge_reinject", error, {
        provider: adapter.id,
        tab_id: tabId,
      });
      return false;
    }
  })();
  providerBridgeReinjections.set(tabId, reinjection);
  try {
    return await reinjection;
  } finally {
    if (providerBridgeReinjections.get(tabId) === reinjection) {
      providerBridgeReinjections.delete(tabId);
    }
  }
}

async function reattachOpenProviderBridges() {
  for (const adapter of providerAdapters.list()) {
    const tabs = await chrome.tabs.query(
      adapter.tabQueryPattern ? { url: adapter.tabQueryPattern } : {},
    );
    for (const tab of tabs.filter((item) => item.id && adapter.matchesUrl(item.url))) {
      try {
        await reconnectProviderTab(tab);
      } catch (error) {
        await recordUnexpected("provider_bridge_startup", error, { provider: adapter.id });
      }
    }
  }
  await runProviderHealthWatchdog();
}

async function autoStartSellerCentreTab(tab) {
  const tabId = tab?.id;
  if (!Number.isInteger(tabId)) return { skipped: "tab_missing" };
  const existing = sellerCentreLandingStarts.get(tabId);
  if (existing) return existing;

  const start = (async () => {
    const currentTab = typeof tab?.url === "string" ? tab : await chrome.tabs.get(tabId);
    if (shopeeAdapter.surfaceForUrl?.(currentTab?.url) !== "seller-centre") {
      return { skipped: "not_seller_centre" };
    }
    const stored = await readStorage([
      STORAGE.unattendedRecovery,
      STORAGE.consent,
      STORAGE.config,
    ]);
    const configured = stored[STORAGE.config]?.accounts?.some(
      (account) => account?.provider === shopeeAdapter.id,
    );
    if (
      stored[STORAGE.unattendedRecovery] !== true
      || !hasLocalConsent(stored[STORAGE.consent])
      || !configured
    ) {
      return { skipped: "automatic_sync_disabled" };
    }

    await ensureProviderBridge(tabId, shopeeAdapter);
    const status = await providerTabStatus(currentTab);
    if (status?.chat_open === false) return { skipped: "mini_chat_closed" };
    const result = await sendProviderMessage(tabId, {
      type: "auto_open_chat_and_sync_v3",
      provider: shopeeAdapter.id,
    }, {
      label: providerLabel(shopeeAdapter),
      operation: "automatic Seller Centre startup",
      timeoutMs: PROVIDER_STATUS_RESPONSE_TIMEOUT_MS,
    });
    if (!result?.ok) {
      throw new Error(result?.error || "Shopee Seller Centre automatic startup failed.");
    }
    return result;
  })();

  sellerCentreLandingStarts.set(tabId, start);
  try {
    return await start;
  } finally {
    if (sellerCentreLandingStarts.get(tabId) === start) {
      sellerCentreLandingStarts.delete(tabId);
    }
  }
}

function providerMessageTimeout(label, operation) {
  const error = new Error(`${label} ${operation} timed out. Refresh the provider tab and try again.`);
  error.name = "TimeoutError";
  return error;
}

function sendProviderMessage(tabId, message, {
  label,
  operation,
  signal,
  timeoutMs = PROVIDER_REQUEST_TIMEOUT_MS,
  recoveryControl,
} = {}) {
  let timeout;
  let onAbort;
  const startedAt = (globalThis.performance?.now() ?? Date.now());
  if (signal?.aborted) return Promise.reject(syncCancelledError());
  const response = Promise.resolve()
    .then(() => providerMessenger.send(tabId, message)).catch((error) => {
      // Chrome supplies this specific lifecycle error. Keep it a failed operation,
      // with a useful message; never classify it as cancellation or retry a send.
      if (String(error?.message ?? error).includes("moved into back/forward cache")) {
        throw Object.assign(new Error("Page changed. Sync again."), { reason_code: "provider_page_changed", cause: error });
      }
      throw error;
    });
  const deadline = new Promise((_, reject) => {
    const touch = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => {
        if (recoveryControl) {
          void Promise.resolve().then(() => providerMessenger.send(tabId, {
            type: "cancel_sync_v3", request_id: message.request_id,
            ...(message.provider_account_id ? { provider_account_id: message.provider_account_id } : {}),
          })).catch(() => undefined);
        }
        reject(providerMessageTimeout(label ?? "Provider", operation ?? "request"));
      }, timeoutMs);
    };
    if (recoveryControl) recoveryControl.touchRecovery = touch;
    touch();
  });
  const cancellation = new Promise((_, reject) => {
    if (!signal) return;
    onAbort = () => reject(syncCancelledError());
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([response, deadline, cancellation]).finally(() => {
    clearTimeout(timeout);
    if (recoveryControl) recoveryControl.touchRecovery = null;
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    void recordLog("debug", "timing", "provider_request", "Provider bridge request completed.", {
      provider: message.provider, provider_account_id: message.provider_account_id,
      operation, duration_ms: Math.round((globalThis.performance?.now() ?? Date.now()) - startedAt),
    });
  });
}

function awaitProviderRecovery(tabId, message, control, signal) {
  if (signal.aborted) return Promise.reject(syncCancelledError());
  let timer;
  let onAbort;
  let resolve;
  let reject;
  const completion = new Promise((done, fail) => { resolve = done; reject = fail; });
  const waiter = { resolve, reject };
  control.recoveryCompletion = waiter;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      reject(providerMessageTimeout("Provider", "recovery"));
      void sendProviderMessage(tabId, { type: "cancel_sync_v3", provider: message.provider,
        request_id: message.request_id, provider_account_id: message.provider_account_id }, {
        timeoutMs: PROVIDER_STATUS_RESPONSE_TIMEOUT_MS,
      }).catch(() => undefined);
    }, RECOVERY_IDLE_TIMEOUT_MS);
  };
  control.touchRecovery = touch;
  touch();
  onAbort = () => reject(syncCancelledError());
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  // Register completion before dispatch: a fast scan may finish before its ACK.
  // The Chrome response covers startup only, never the full recovery duration.
  const started = sendProviderMessage(tabId, message, {
    label: "Provider", operation: "start recovery", signal, timeoutMs: PROVIDER_STATUS_RESPONSE_TIMEOUT_MS,
  }).then(ack => {
    if (!ack?.ok || ack.started !== true || ack.request_id !== message.request_id) {
      throw new Error(ack?.error || "Provider recovery could not start.");
    }
  });
  return Promise.all([started, completion]).then(([, result]) => result).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    if (control.recoveryCompletion === waiter) {
      control.recoveryCompletion = null;
      control.touchRecovery = null;
    }
  });
}

function syncCancelledError() {
  const error = new Error("Sync cancelled.");
  error.name = "AbortError";
  return error;
}

function throwIfSyncCancelled(signal) {
  if (signal?.aborted) throw syncCancelledError();
}

async function syncOpenProvider(control, context) {
  if (context?.adapter?.id === "line_oa") {
    await updateScopedState(STORAGE.status, context.key, { phase: "connecting_provider" });
  }
  const adapter = context?.adapter ?? providerAdapterForAccount(context?.account);
  const label = providerLabel(adapter);
  const selectedGeneration = control.sessionGeneration;
  if (selectedGeneration != null) {
    const eligible = await activeLiveCommandContexts([context]);
    if (!eligible.some((item) => item.key === context.key)
      || !sessionEligibility.isCurrent(context.key, selectedGeneration)) {
      throw new Error("Provider session changed before recovery started. Verify the account and retry.");
    }
  }
  if (!adapter?.supports("message_recovery")) {
    throw new Error(`${label} does not support message recovery.`);
  }
  const { signal } = control.controller;
  throwIfSyncCancelled(signal);
  let tab = null;
  if (control.lockedTabId !== undefined) {
    tab = await exactProviderAccountTab(context, control.lockedTabId, { shared_session: control.sharedSession });
    if (control.lockedTabContext !== providerTabContext(tab, adapter.id)) {
      throw new Error("The selected provider tab changed. Retry from its current page.");
    }
  } else {
    const stored = await readStorage([STORAGE.providerRecoveryTabs]);
    const trackedTabId = providerRecoveryRecord(stored[STORAGE.providerRecoveryTabs], providerRecoveryKey(adapter, context.account))?.tab_id;
    const preferredTabId = control.preferredTabId ?? trackedTabId;
    const preferredTab = await providerChatTabById(adapter, preferredTabId);
    if (adapter.id === "shopee") {
      for (const candidate of orderProviderTabs(adapter, await providerChatTabs(adapter), preferredTabId)) {
        if (providerAccountMatchesTab(adapter, context.account, candidate) && providerTabCanSend(await providerTabStatus(candidate), context)) { tab = candidate; break; }
      }
    } else if (preferredTab && await isReadyProviderTab(preferredTab, adapter)) tab = preferredTab;
    if (!tab && adapter.id !== "shopee") tab = await findReadyProviderChatTab(adapter);
    if (!tab) tab = preferredTab ?? await findProviderChatTab(adapter);
  }
  if (!tab) throw new Error(`Open ${label} to sync messages.`);
  control.tabId = tab.id;
  control.adapter = adapter;
  await ensureProviderBridge(tab.id, adapter);
  if (adapter.id === "shopee") {
    const status = await providerTabStatus(tab);
    await persistProviderSurfaceState(context, adapter, status, tab);
    if (status?.surface === "seller-centre" && status.chat_open === false) {
      throw new Error("Open Shopee mini-chat to continue syncing.");
    }
    if (status?.current_provider_account_id !== context.account.provider_account_id) {
      throw new Error("Shopee login changed. Retry sync for the currently open shop.");
    }
  }
  if (adapter.id === "line_oa" && !providerTabCanSend(await providerTabStatus(tab), context)) {
    throw new Error("This LINE account is not available to the current login. Check access and retry.");
  }
  throwIfSyncCancelled(signal);
  if (adapter.id === "line_oa") {
    await updateScopedState(STORAGE.status, context.key, { phase: "loading_conversations" });
  }
  if (control.lockedTabId !== undefined) {
    const current = await providerChatTabById(adapter, control.lockedTabId);
    if (!current || current.url !== tab.url || control.lockedTabContext !== providerTabContext(current, adapter.id)) {
      throw new Error("The selected provider tab changed. Retry from its current page.");
    }
  }
  const metadataGuard = control.refreshMetadata ? {
    startedEpoch: metadataEpoch, epoch: providerSessionEpoch(adapter.id),
    tab, tabContext: providerTabContext(tab, adapter.id), signal,
  } : null;
  control.providerRequestId = crypto.randomUUID();
  const syncMessage = {
    type: "sync_now_v3",
    request_id: control.providerRequestId,
    refresh_metadata: control.refreshMetadata === true,
    retry_access: control.retryAccess === true,
    provider: context.account.provider,
    provider_account_id: context.account.provider_account_id,
    ...(context.config.bot_id || context.account.bot_id
      ? { bot_id: context.config.bot_id || context.account.bot_id }
      : {}),
  };
  const result = await awaitProviderRecovery(tab.id, syncMessage, control, signal);
  throwIfSyncCancelled(signal);
  if (!result?.ok) throw Object.assign(new Error(result?.error ?? `${label} recovery failed.`),
    { ...(result?.reason_code === "superseded" ? { reason_code: "superseded" } : {}),
      recovery_diagnostic_recorded: result?.recovery_diagnostic_recorded === true });
  if (metadataGuard) {
    try {
      result.metadata = await persistAccountMetadata(result.metadata, context, metadataGuard);
    } catch {
      throwIfSyncCancelled(signal);
      result.metadata = { ok: false, customer_count: 0, error: "Metadata refresh failed. Cached information was kept." };
    }
  } else {
    delete result.metadata;
  }
  return result;
}

function requestAccountSync(context, trigger, options = {}) {
  const existing = accountSyncs.get(context.key);
  if (existing) {
    if (existing.controller.signal.aborted) {
      return existing.completion.catch(() => undefined).then(() => requestAccountSync(context, trigger, options));
    }
    if (trigger === "manual" || options.refresh_metadata) existing.refreshMetadata = true;
    return existing.completion;
  }
  if (manualBridgeRepair) return manualBridgeRepair.then(() => requestAccountSync(context, trigger, options));
  // Tab cancellation flows down to its jobs; an account losing access must not
  // abort the batch controller and cancel otherwise accessible peer accounts.
  const controller = new AbortController();
  const parentSignal = options.controller?.signal;
  const abortFromParent = () => controller.abort(parentSignal.reason);
  if (parentSignal?.aborted) abortFromParent();
  else parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  const control = {
    controller, accountKey: context.key,
    adapter: context.adapter, providerAccountId: context.account.provider_account_id,
    preferredTabId: options.tab_id, tabId: options.tab_id ?? null,
    manualSourceTabId: trigger === "manual" && options.allow_tab_fallback === true ? options.tab_id : null,
    sharedSession: context.adapter.id === "line_oa" && options.shared_session === true,
    refreshMetadata: trigger === "manual" || options.refresh_metadata === true,
    retryAccess: trigger === "manual" && options.retry_access !== false,
    restorePolling: options.restorePolling === true,
  };
  return syncCoordinator.run(context.key, context.adapter.id, control, async () => {
    const { signal } = control.controller;
    throwIfSyncCancelled(signal);
    const current = await readStorage([STORAGE.config, STORAGE.detectedAccounts, STORAGE.consent, STORAGE.serverInitialized, STORAGE.status]);
    throwIfSyncCancelled(signal);
    if (!control.retryAccess && readAccountState(current[STORAGE.status], context.key, {}).account_access_denied === true) return { skipped: "provider_access_denied" };
    const configured = accountContextFor(current, context.account.provider_account_id, context.adapter.id);
    if (!configured || !hasLocalConsent(current[STORAGE.consent])
      || JSON.stringify(configured.config) !== JSON.stringify(context.config)) throw syncCancelledError();
    if (trigger !== "manual" && !hasServerInitialized(current)) return { skipped: "not_initialized" };
    let selected = context;
    if (Number.isInteger(options.tab_id)) {
      let selection;
      try {
        selection = trigger === "manual" && options.allow_tab_fallback === true
          ? await manualSyncTab(context, options.tab_id, { shared_session: control.sharedSession,
            verified_context: options.verified_context, signal, control })
          : { tab: await exactProviderAccountTab(context, options.tab_id, { shared_session: control.sharedSession }) };
      } catch (error) {
        // The popup may close before preparation finishes. Save only the reason for this shop.
        if (error?.syncReason && !signal.aborted) {
          await updateScopedState(STORAGE.status, context.key, { sync_blocker: error.syncReason });
        }
        throw error;
      }
      throwIfSyncCancelled(signal);
      const tab = selection.tab;
      control.lockedTabId = tab.id;
      control.tabId = tab.id;
      control.lockedTabContext = selection.epoch ?? providerTabContext(tab, context.adapter.id);
      if (selection.generation !== undefined) control.sessionGeneration = selection.generation;
    } else {
      selected = (await openSessionSyncContexts([context], control)).find(item => item.key === context.key);
      if (!selected) return { provider: context.adapter.id, provider_account_id: context.account.provider_account_id, skipped: "account_unavailable" };
      control.sessionGeneration = sessionEligibility.generation(context.key);
    }
    throwIfSyncCancelled(signal);
    if (trigger === "manual") await queueLiveStateWrite(() => writeStorage({
      [STORAGE.serverInitialized]: true, [STORAGE.logUploadEnabled]: true,
    }));
    throwIfSyncCancelled(signal);
    return runAccountSync(trigger, control, selected);
  }).finally(() => {
    parentSignal?.removeEventListener("abort", abortFromParent);
    void ensureLiveConnection().catch(error => recordUnexpected("live_connection", error));
  });
}

async function retryProviderAccount(message, { controller } = {}) {
  if (!providerAdapterForId(message.provider)?.supports("message_recovery")) throw new Error("Account retry is not supported for this provider.");
  const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts, STORAGE.consent]);
  if (!hasLocalConsent(stored[STORAGE.consent])) throw new Error("Accept local consent before syncing.");
  const context = configuredAccountContexts(stored).find(item => item.adapter.id === message.provider
    && item.account.provider_account_id === message.provider_account_id);
  if (!context) throw new Error("This provider account is not configured.");
  return requestAccountSync(context, "manual", { ...message, verified_context: undefined, controller });
}

async function cancelActiveSync(provider = null, requestedTabId = null) {
  if (requestedTabId != null && (!Number.isInteger(requestedTabId) || requestedTabId <= 0)) throw new Error("A valid provider tab is required.");
  const batches = [...lineTabSyncs.entries()].filter(([tabId]) => (!provider || provider === "line_oa")
    && (requestedTabId == null || requestedTabId === tabId)).map(([, batch]) => batch);
  for (const batch of batches) batch.controller.abort();
  const controls = [...accountSyncs.values()].filter(control => (!provider || control.adapter.id === provider)
    && (requestedTabId == null || control.tabId === requestedTabId || control.lockedTabId === requestedTabId || control.manualSourceTabId === requestedTabId));
  for (const control of controls) control.controller.abort();
  await Promise.allSettled(controls.filter(control => control.tabId).map(control => sendProviderMessage(control.tabId, {
    type: "cancel_sync_v3", provider: control.adapter.id,
    provider_account_id: control.providerAccountId,
    ...(control.providerRequestId ? { request_id: control.providerRequestId } : {}),
  }, { label: "Provider", operation: "cancel recovery", timeoutMs: PROVIDER_STATUS_RESPONSE_TIMEOUT_MS })));
  await Promise.allSettled([...controls.map(control => control.completion), ...batches.map(batch => batch.task)]);
  const persistedCancelled = requestedTabId == null ? await clearPersistedSync(provider) : false;
  return { cancelled: controls.length > 0 || batches.length > 0 || persistedCancelled };
}

async function clearPersistedSync(provider = null) {
  return exclusive(() => serializeAccountStorage(async () => {
    const stored = await readStorage([
      STORAGE.config,
      STORAGE.consent,
      STORAGE.detectedAccounts,
      STORAGE.pending,
      STORAGE.scanState,
      STORAGE.status,
    ]);
    const contexts = configuredAccountContexts(stored).filter(context => !provider || context.adapter.id === provider);
    if (!contexts.length) return false;
    const writes = {};
    let cancelled = false;
    for (const context of contexts) {
      const scanState = readAccountState(stored[STORAGE.scanState], context.key, null);
      const status = readAccountState(stored[STORAGE.status], context.key, {});
      if (!scanState?.in_progress && !["discovering", "syncing"].includes(status.state)) continue;
      cancelled = true;
      writes[STORAGE.status] = writeAccountState(
        writes[STORAGE.status] ?? stored[STORAGE.status],
        context.key,
        {
          ...status,
          state: "watching",
          phase: null,
          caught_up: false,
          sync_error: null,
          sync_error_at: null,
          completed_conversations: null,
          total_conversations: null,
          pending: readAccountState(stored[STORAGE.pending], context.key, []).length,
        },
      );
      if (scanState) {
        writes[STORAGE.scanState] = writeAccountState(
          writes[STORAGE.scanState] ?? stored[STORAGE.scanState],
          context.key,
          {
            ...scanState,
            in_progress: false,
            cancelled_at: new Date().toISOString(),
          },
        );
      }
    }
    if (!cancelled) return false;
    await writeStorage(writes);
    return true;
  }));
}

async function runAccountSync(trigger, control, context) {
  const { signal } = control.controller;
  control.adapter = context.adapter;
  control.providerAccountId = context.account.provider_account_id;
  const automatic = trigger === "automatic";
  const providerAccountId = context.account.provider_account_id;
  const prepared = await exclusive(async () => {
    throwIfSyncCancelled(signal);
    const { state, stored } = await getAccountScanState(providerAccountId, context.account.provider);
    throwIfSyncCancelled(signal);
    const lastAutoAt = Date.parse(state.last_auto_at ?? "");
    const lastSyncAt = Date.parse(
      readAccountState(stored[STORAGE.status], context.key, {}).last_sync_at ?? "",
    );
    const lastCompletedAt = Math.max(
      Number.isFinite(lastAutoAt) ? lastAutoAt : 0,
      Number.isFinite(lastSyncAt) ? lastSyncAt : 0,
    );
    if (automatic
      && !control.restorePolling
      && !state.in_progress
      && lastCompletedAt > 0
      && Date.now() - lastCompletedAt < RESUME_SYNC_COOLDOWN_MS) {
      return { skipped: "cooldown" };
    }
    const startedAt = new Date().toISOString();
    await writeAccountScanState(context, {
      in_progress: true,
      started_at: startedAt,
      ...(automatic ? { last_auto_at: startedAt } : {}),
    });
    await updateScopedState(STORAGE.status, context.key, {
      state: "discovering",
      phase: "preparing",
      sync_blocker: null,
      sync_attempt_id: null,
      caught_up: false,
      sync_error: null,
      sync_error_at: null,
      completed_conversations: null,
      total_conversations: null,
    });
    return { context };
  });
  if (prepared.skipped) {
    await recordLog("debug", "sync", "skipped", "Automatic sync skipped during cooldown.", {
      provider_account_id: providerAccountId,
      reason: prepared.skipped,
    });
    return { provider: context.account.provider, provider_account_id: providerAccountId, ...prepared };
  }
  await recordLog("info", "sync", "started", "Sync started.", {
    provider_account_id: providerAccountId,
    trigger,
  });

  try {
    throwIfSyncCancelled(signal);
    await updateScopedState(STORAGE.status, context.key, {
      phase: "sending_pending",
    });
    await recordLog("debug", "delivery", "pre_sync_flush", "Checking queued messages before recovery.", {
      provider_account_id: providerAccountId,
    });
    void attemptDelivery(context, { resetBackoff: true })
      .catch((error) => recordUnexpected("message_delivery", error));
    throwIfSyncCancelled(signal);
    await updateScopedState(STORAGE.status, context.key, {
      state: "syncing",
      phase: context.adapter.id === "line_oa" ? "connecting_provider" : "checking_conversations",
      completed_conversations: 0,
      total_conversations: 0,
      pages_fetched: 0,
      conversation_pages: 0,
      messages_captured: 0,
      last_progress_at: null,
    });
    await recordLog("info", "sync", "provider_recovery", `Requesting missed messages from ${providerLabel(context.adapter)}.`, {
      provider: context.account.provider,
      provider_account_id: providerAccountId,
    });
    const recovered = await syncOpenProvider(control, context);
    throwIfSyncCancelled(signal);
    await updateScopedState(STORAGE.status, context.key, {
      state: "discovering",
      phase: "sending_recovered",
      completed_conversations: null,
      total_conversations: null,
    });
    const delivered = await attemptDelivery(context, { resetBackoff: true, signal });
    throwIfSyncCancelled(signal);
    throwIfSyncCancelled(signal);
    const result = {
      provider: context.account.provider,
      provider_account_id: providerAccountId,
      recovered: recovered.recovered ?? 0,
      queued: recovered.queued ?? 0,
      sent: delivered.sent,
      pending: delivered.pending,
      ...(recovered.metadata ? { metadata: recovered.metadata } : {}),
    };
    await updateScopedState(STORAGE.status, context.key, {
      state: "watching",
      phase: null,
      last_sync_at: new Date().toISOString(),
      caught_up: result.pending === 0,
      sync_error: null,
      sync_error_at: null,
      completed_conversations: null,
      total_conversations: null,
      last_result: result,
    });
    await recordLog("info", "sync", "completed", "Sync completed.", result);
    const live = liveConnections.get(context.key);
    if (live?.socket) {
      void sendConnectionStatus(live.socket, context)
        .catch((error) => recordUnexpected("connection_status", error));
    }
    return result;
  } catch (error) {
    if (!isCurrentSyncControl(control)) throw syncCancelledError();
    const cancelled = signal.aborted || error?.name === "AbortError";
    const message = cancelled
      ? "Sync cancelled."
      : error instanceof Error ? error.message : String(error);
    const stored = await readStorage([STORAGE.pending, STORAGE.scanState]);
    const pending = readAccountState(stored[STORAGE.pending], context.key, []);
    const state = readAccountState(stored[STORAGE.scanState], context.key, null);
    if (state) {
      await writeAccountScanState(context, {
        in_progress: false,
        ...(cancelled
          ? { cancelled_at: new Date().toISOString() }
          : { failed_at: new Date().toISOString() }),
      });
    }
    await updateScopedState(STORAGE.status, context.key, {
      state: cancelled ? "watching" : "error",
      phase: null,
      caught_up: false,
      sync_error: cancelled ? null : message,
      sync_error_at: cancelled ? null : new Date().toISOString(),
      completed_conversations: null,
      total_conversations: null,
      pending: pending.length,
    });
    if (cancelled) {
      await recordLog("info", "sync", "cancelled", "Sync cancelled.", {
        provider_account_id: providerAccountId,
      });
      throw syncCancelledError();
    }
    if (error?.reason_code === "superseded") {
      await recordLog("info", "sync", "superseded", "Sync superseded by provider reconnect.", {
        provider_account_id: providerAccountId, reason_code: "superseded",
      });
    } else if (trigger === "manual" && error?.recovery_diagnostic_recorded === true) {
      await recordLog("info", "sync", "failure_readiness", "Readiness at manual sync failure.", {
        ...providerPolicyContexts.get(context.key)?.readinessDiagnostics,
        provider: context.account.provider, provider_account_id: providerAccountId,
      });
    } else if (error?.recovery_diagnostic_recorded !== true) {
      await recordUnexpected("message_sync", error, {
        ...providerPolicyContexts.get(context.key)?.readinessDiagnostics,
        provider: context.account.provider, provider_account_id: providerAccountId, trigger,
      });
    }
    return {
      provider: context.account.provider,
      provider_account_id: providerAccountId,
      recovered: 0,
      queued: 0,
      sent: 0,
      pending: pending.length,
      error: message,
    };
  }
}

async function openSessionSyncContexts(contexts, control) {
  contexts = await lineSessionContexts(contexts, { refresh: true });
  const shopee = contexts.filter((context) => context.adapter.id === "shopee");
  if (!shopee.length) return contexts;
  let tab = null;
  let currentId = null;
  let observedStatus = null;
  let tabContext = null;
  const epoch = providerSessionEpoch("shopee");
  const observation = ++providerObservationSequence;
  try {
    tab = await findReadyProviderChatTab(shopeeAdapter) ?? await findProviderChatTab(shopeeAdapter);
    tabContext = tab ? providerTabContext(tab, "shopee") : null;
    const detected = tab ? await detectOpenProviderAccount("shopee", tab.id) : null;
    observedStatus = detected?.ok ? await providerTabStatus(tab) : null;
    currentId = observedStatus?.current_provider_account_id ?? null;
  } catch (error) {
    await recordUnexpected("session_detection", error, { provider: "shopee" });
  }
  // Reload configuration after detection: the owner may have switched shop since the last sync.
  const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts]);
  const currentContexts = configuredAccountContexts(stored).filter((context) =>
    contexts.some((selected) => selected.key === context.key));
  throwIfSyncCancelled(control.controller.signal);
  const selected = currentContexts.filter((context) => context.adapter.id !== "shopee"
    || (currentId && context.account.provider_account_id === currentId));
  for (const context of shopee) {
    if (context.account.provider_account_id === currentId) continue;
    await recordLog("info", "sync", "skipped", currentId
      ? "Shopee sync skipped: a different shop is open."
      : "Shopee sync skipped: the current shop could not be verified.", {
      provider: "shopee",
      provider_account_id: context.account.provider_account_id,
      current_provider_account_id: currentId,
      reason_code: currentId ? "account_mismatch" : "session_unverified",
    });
    await updateScopedState(STORAGE.status, context.key, {
      state: "watching", phase: null, caught_up: false,
      sync_error: currentId ? "This shop is not active in this browser. Use a separate Chrome profile for each Shopee shop."
        : "Could not verify the current Shopee shop. Refresh Seller Chat and try again.",
      sync_error_at: null,
    });
  }
  for (const context of shopee) await providerReadiness(context, {
    tabs: tab ? [tab] : [], statuses: tab ? [observedStatus] : [], epoch, tabContexts: tab ? [tabContext] : [], observation,
  });
  if (tab) control.preferredTabId = tab.id;
  return selected;
}

async function syncAccountsForTab(provider, tabId, trigger = "automatic", { controller, retry_access } = {}) {
  const adapter = providerAdapterForId(provider);
  throwIfSyncCancelled(controller?.signal);
  if (!adapter || !Number.isInteger(tabId)) throw new Error("A verified provider tab is required.");
  const tab = await providerChatTabById(adapter, tabId);
  if (!tab) throw new Error("Provider tab is no longer available.");
  const tabContext = providerTabContext(tab, provider);
  await ensureProviderBridge(tab.id, adapter);
  const detection = await detectOpenProviderAccount(provider, tabId);
  if (trigger === "manual" && !detection?.ok) throw new Error(detection?.error || "Could not verify the selected provider account.");
  const status = detection?.ok ? await providerTabStatus(tab) : null;
  const latest = await providerChatTabById(adapter, tabId);
  if (!latest || tabContext !== providerTabContext(latest, provider)) throw syncCancelledError();
  const stored = await readStorage([STORAGE.config, STORAGE.detectedAccounts, STORAGE.consent]);
  if (!hasLocalConsent(stored[STORAGE.consent])) return { skipped: "not_initialized" };
  const contexts = configuredAccountContexts(stored).filter(context => context.adapter.id === provider
    && providerAccountMatchesTab(adapter, context.account, tab)
    && (provider === "line_oa" ? status?.account_access_verified === true
      && status.accessible_account_ids?.includes(context.account.provider_account_id)
      : status?.current_provider_account_id === context.account.provider_account_id));
  throwIfSyncCancelled(controller?.signal);
  const identityVerified = provider === "line_oa" ? status?.account_access_verified === true : Boolean(status?.current_provider_account_id);
  if (identityVerified) for (const control of accountSyncs.values()) {
    if (control.adapter.id === provider && control.tabId === tabId
      && !contexts.some(context => context.key === control.accountKey)) control.controller.abort();
  }
  if (!contexts.length) {
    if (trigger === "manual") throw new Error("No configured provider account is accessible in this tab.");
    return { ok: true, skipped: "account_unavailable", accounts: [] };
  }
  const accounts = await Promise.all(contexts.map(context => requestAccountSync(context, trigger, {
    tab_id: tabId, shared_session: provider === "line_oa", controller, retry_access,
    allow_tab_fallback: trigger === "manual", verified_context: tabContext,
  }).catch(error => ({ provider: context.adapter.id, provider_account_id: context.account.provider_account_id, error: error.message }))));
  return { ok: true, accounts, partial: accounts.some(result => result.error || result.metadata?.ok === false) };
}

async function resumeSync(message, sender) {
  const provider = message?.provider;
  const adapter = providerAdapterForId(provider);
  const tabId = sender?.tab?.id;
  if (!adapter || !Number.isInteger(tabId) || !adapter.matchesUrl(sender.tab.url)) return { skipped: "unverified_sender" };
  const tab = await providerChatTabById(adapter, tabId);
  if (!tab || tab.url !== sender.tab.url) return { skipped: "unverified_sender" };
  if (message.reason === "session_changed") invalidateProviderTab(tabId, "provider_session_changed");
  const stored = await readStorage([STORAGE.serverInitialized, STORAGE.unattendedRecovery, STORAGE.consent]);
  if (!hasServerInitialized(stored) || !hasLocalConsent(stored[STORAGE.consent])) return { skipped: "not_initialized" };
  if (message.type === "auto_sync_now" && stored[STORAGE.unattendedRecovery] !== true) return { skipped: "automatic_sync_disabled" };
  return syncAccountsForTab(provider, tabId, "automatic");
}

async function resumeInterruptedSync() {
  const stored = await readStorage([STORAGE.serverInitialized, STORAGE.consent, STORAGE.config,
    STORAGE.detectedAccounts, STORAGE.status, STORAGE.scanState]);
  if (!hasServerInitialized(stored) || !hasLocalConsent(stored[STORAGE.consent])) return { skipped: "not_initialized" };
  const interrupted = configuredAccountContexts(stored).filter(context => {
    const scanState = readAccountState(stored[STORAGE.scanState], context.key, null);
    const status = readAccountState(stored[STORAGE.status], context.key, null);
    return scanState?.in_progress === true || ["discovering", "syncing"].includes(status?.state);
  });
  if (!interrupted.length) return { skipped: "no_interrupted_sync" };
  return { accounts: await Promise.all(interrupted.map(context => requestAccountSync(context, "automatic")
    .catch(error => ({ provider: context.adapter.id, provider_account_id: context.account.provider_account_id, error: error.message })))) };
}

function messageKey(message) {
  return `${messageProvider(message)}:${message.conversation_id}:${message.id}`;
}

async function persistShopeeRoutes(context, messages = []) {
  const storageKey = STORAGE.shopeeRoutes;
  await serializeAccountStorage(async () => {
    const stored = await readStorage([storageKey]);
    const previous = stored[storageKey] ?? {};
    const now = Date.now();
    const routes = pruneShopeeRoutes(previous, now);
    let changed = Object.keys(routes).length !== Object.keys(previous).length;
    for (const message of messages) {
      if (!message.conversation_id) continue;
      const routing = providerAdapters.get("shopee").normalizeRouting(message.omnichat?.routing);
      if (!routing?.fields.to_id) continue;
      const confirmedAt = Date.parse(routing.observed_at);
      if (!isShopeeRouteFresh(confirmedAt, now)) continue;
      const key = shopeeRouteKey(context.key, message.conversation_id);
      const existing = routes[key]?.routing;
      if (existing && Date.parse(existing.observed_at) > Date.parse(routing.observed_at)) continue;
      if (existing?.fields.to_id === routing.fields.to_id) {
        routing.fields = { ...existing.fields, ...routing.fields };
      }
      if (existing && JSON.stringify(existing) === JSON.stringify(routing)) continue;
      routes[key] = { routing, confirmed_at: confirmedAt };
      changed = true;
    }
    if (changed) await writeStorage({ [storageKey]: routes });
  });
}

function routingRecipient(message) {
  const routing = message.omnichat?.routing;
  return routing && providerAdapters.get("shopee")?.normalizeRouting(routing)?.fields.to_id;
}

async function queueMessagesForContext(messages, context, shouldFlush) {
  if (context.account.provider === "shopee" && context.account.country && context.account.country !== "TH"
    && !await hasRegionalShopeePermission(globalThis.chrome, context.account)) {
    throw new Error("Shopee country access is required before syncing.");
  }
  const startedAt = (globalThis.performance?.now() ?? Date.now());
  const captured = await serializeAccountStorage(async () => {
    const stored = await readStorage([
      STORAGE.config,
      STORAGE.consent,
      STORAGE.pending,
      STORAGE.serverInitialized,
      STORAGE.status,
    ]);
    const configured = findAccountConfig(stored[STORAGE.config], context.account);
    if (!hasLocalConsent(stored[STORAGE.consent]) || !configured || configured.enabled === false) return null;
    const scope = await metadataScope(context);
    const scopedMessages = [];
    for (const message of Array.isArray(messages) ? messages : []) {
      scopedMessages.push(await customerMetadata.enrich(scope, message));
    }
    const pending = readAccountState(stored[STORAGE.pending], context.key, []);
    // Capture deduplicates message IDs; only completed history scans own checkpoints.
    const known = new Map(pending.map((message, index) => [messageKey(message), index]));
    let routingUpdated = false;
    const eligible = [];
    const added = [];
    for (const message of scopedMessages) {
      if (messageProvider(message) !== context.account.provider) continue;
      eligible.push(message);
      const key = messageKey(message);
      const index = known.get(key);
      if (index !== undefined) {
        const previous = index < pending.length ? pending[index] : added[index - pending.length];
        if (message.provider === "shopee" && routingRecipient(message) && !routingRecipient(previous)) {
          const updated = { ...previous, omnichat: { ...previous.omnichat, routing: message.omnichat.routing } };
          if (index < pending.length) {
            pending[index] = updated;
            routingUpdated = true;
          } else {
            added[index - pending.length] = updated;
          }
        }
        continue;
      }
      known.set(key, pending.length + added.length);
      added.push(message);
    }
    const writes = {};
    if (added.length || routingUpdated) {
      writes[STORAGE.pending] = writeAccountState(
        stored[STORAGE.pending],
        context.key,
        [...pending, ...added],
      );
    }
    if (eligible.length) {
      const currentStatus = readAccountState(stored[STORAGE.status], context.key, {});
      writes[STORAGE.status] = writeAccountState(
        stored[STORAGE.status],
        context.key,
        {
          ...currentStatus,
          last_capture_at: new Date().toISOString(),
          messages_captured: (currentStatus.messages_captured ?? 0) + added.length,
          ...(added.length ? { last_progress_at: new Date().toISOString() } : {}),
          pending: pending.length + added.length,
        },
      );
    }
    if (Object.keys(writes).length) await writeStorage(writes);
    const pendingCount = pending.length + added.length;
    const latestCursor = latestMessageCursor(eligible);
    return { scopedMessages, accepted: eligible.length, added, pendingCount, latestCursor, initialized: hasServerInitialized(stored) };
  });
  if (!captured) {
    await recordLog("debug", "queue", "ignored", "Captured messages were ignored because setup is incomplete.", {
      consented: false,
      provider_account_id: context.account.provider_account_id,
    });
    return { queued: 0, sent: 0, pending: 0 };
  }
  const { scopedMessages, added, pendingCount, latestCursor, initialized } = captured;
  // The caller acknowledges only local durable capture. Forwarding owns its
  // account queue and must never extend the global capture/storage lock.
  if (initialized) {
    void attemptDelivery(context, { resetBackoff: false })
      .catch((error) => recordUnexpected("message_delivery", error, {
        provider: context.account.provider,
        provider_account_id: context.account.provider_account_id,
      }));
  }
  void recordLog("info", "queue", "stored", "Captured messages stored for delivery.", {
    provider_account_id: context.account.provider_account_id,
    received: scopedMessages.length, queued: added.length,
    pending: pendingCount,
    duration_ms: Math.round((globalThis.performance?.now() ?? Date.now()) - startedAt),
  });
  return {
    queued: added.length, sent: 0, pending: pendingCount,
    latest_cursor: latestCursor,
    ...(context.account.provider === "line_personal" ? { accepted: captured.accepted } : {}),
  };
}

async function queueMessages(messages, shouldFlush) {
  const stored = await readStorage([
    STORAGE.config,
    STORAGE.consent,
    STORAGE.detectedAccounts,
  ]);
  if (!hasLocalConsent(stored[STORAGE.consent])) {
    await recordLog("debug", "queue", "ignored", "Captured messages were ignored because setup is incomplete.", {
      consented: false,
    });
    return { queued: 0, sent: 0, pending: 0 };
  }
  const contexts = new Map(
    configuredAccountContexts(stored).map((context) => [
      accountKey(context.account.provider, context.account.provider_account_id),
      context,
    ]),
  );
  const groups = new Map();
  let missingAccountMessages = 0;
  let unconfiguredAccountMessages = 0;
  for (const message of Array.isArray(messages) ? messages : []) {
    const provider = messageProvider(message);
    const providerAccountId = messageProviderAccountId(message);
    if (!provider || !providerAccountId) {
      missingAccountMessages += 1;
      continue;
    }
    const contextKey = accountKey(provider, providerAccountId);
    if (!contexts.has(contextKey)) {
      unconfiguredAccountMessages += 1;
      continue;
    }
    const group = groups.get(contextKey) ?? [];
    group.push(message);
    groups.set(contextKey, group);
  }
  if (missingAccountMessages) {
    await recordLog("warn", "queue", "account_missing", "Captured messages were ignored because no provider account ID was identified.", {
      received: missingAccountMessages,
    });
  }
  if (unconfiguredAccountMessages) {
    await recordLog("warn", "queue", "account_not_configured", "Captured messages were ignored because their provider account is not configured.", {
      received: unconfiguredAccountMessages,
    });
  }
  const results = [];
  for (const [contextKey, group] of groups) {
    const context = contexts.get(contextKey);
    results.push(await queueMessagesForContext(group, context, shouldFlush));
    if (context.account.provider === "shopee" && group.some(routingRecipient)) {
      await persistShopeeRoutes(context, group).catch(error => recordUnexpected("shopee_route_cache", error));
    }
  }
  return {
    queued: results.reduce((total, result) => total + (Number(result.queued) || 0), 0),
    sent: results.reduce((total, result) => total + (Number(result.sent) || 0), 0),
    pending: results.reduce((total, result) => total + (Number(result.pending) || 0), 0),
    ...(results.length === 1 ? { latest_cursor: results[0].latest_cursor } : {}),
    ...(results.length === 1 && results[0].accepted != null ? { accepted: results[0].accepted } : {}),
  };
}

function batchFor(messages, installId) {
  const provider = messageProvider(messages[0]);
  const adapter = providerAdapterForId(provider);
  if (!adapter) throw new Error(`Unsupported provider: ${provider || "<unknown>"}.`);
  if (messages.some((message) => messageProvider(message) !== provider)) {
    throw new Error("A message batch cannot contain multiple providers.");
  }
  const conversations = new Map();
  for (const message of messages) {
    const participant = participantForBatch(message.participant);
    const conversation = conversations.get(message.conversation_id) ?? {
      id: message.conversation_id,
      ...(message.conversation_type ? { type: message.conversation_type } : {}),
      ...(participant ? { participants: [participant] } : {}),
      messages: []
    };
    if (message.conversation_name) conversation.display_name = message.conversation_name;
    if (message.conversation_avatar_url) conversation.avatar_url = message.conversation_avatar_url;
    if (!conversation.participants && participant) conversation.participants = [participant];
    if (provider === "line_personal" && participant) {
      const index = conversation.participants.findIndex((item) => item.id === participant.id);
      if (index >= 0) conversation.participants[index] = { ...conversation.participants[index], ...participant };
      else if (conversation.participants.length < 100) conversation.participants.push(participant);
    }
    const routing = adapter.normalizeRouting?.(message.omnichat?.routing);
    if (routing && (!conversation.omnichat?.routing
      || Date.parse(routing.observed_at) >= Date.parse(conversation.omnichat.routing.observed_at))) {
      conversation.omnichat = { routing };
    }
    conversation.messages.push({
      id: message.id,
      event_timestamp: message.event_timestamp,
      observed_at: message.observed_at,
      sender_id: message.sender_id,
      recipient_id: message.recipient_id,
      ...(message.sender_account_id ? { sender_account_id: message.sender_account_id } : {}),
      ...(message.recipient_account_id ? { recipient_account_id: message.recipient_account_id } : {}),
      type: message.type,
      ...(message.text ? { text: message.text } : {}),
      ...(message.media_url ? { media_url: message.media_url } : {}),
      ...(message.media_storage_key ? { media_storage_key: message.media_storage_key } : {}),
      ...(message.provider_type ? { provider_type: message.provider_type } : {}),
      ...(message.provider_content ? { provider_content: message.provider_content } : {}),
      ...(message.sticker ? { sticker: message.sticker } : {}),
      ...(message.command_id ? { command_id: message.command_id } : {}),
      ...(message.client_message_id ? { client_message_id: message.client_message_id } : {}),
      ...(message.product ? { product: message.product } : {}),
      capture_method: message.capture_method
    });
    conversations.set(message.conversation_id, conversation);
  }
  return {
    schema: "omnichat.message_batch",
    version: 1,
    batch_id: crypto.randomUUID(),
    installation_id: installId,
    provider: adapter.id,
    extension_version: chrome.runtime.getManifest().version,
    adapter_version: adapter.adapterVersion ?? `${adapter.id}-1`,
    conversations: [...conversations.values()]
  };
}

function selectBatchMessages(pending) {
  const conversationCounts = new Map();
  const selected = [];
  for (const message of pending) {
    const count = conversationCounts.get(message.conversation_id) ?? 0;
    if (count >= MAX_MESSAGES_PER_CONVERSATION) continue;
    if (!conversationCounts.has(message.conversation_id)
      && conversationCounts.size >= MAX_BATCH_CONVERSATIONS) continue;
    conversationCounts.set(message.conversation_id, count + 1);
    selected.push(message);
    if (selected.length >= MAX_BATCH_MESSAGES) break;
  }
  return selected;
}

async function signedRequest(config, providerAccountId, payload, signal) {
  const startedAt = (globalThis.performance?.now() ?? Date.now());
  const url = new URL(config.events_url);
  if (url.protocol !== "https:") throw new Error("Target server must use HTTPS.");
  const body = JSON.stringify(payload);
  const timestamp = new Date().toISOString();
  const nonce = crypto.randomUUID();
  const bodyHash = await sha256Hex(body);
  const signature = await hmacHex(config.hmac_secret, `POST\n${url.pathname}\n${timestamp}\n${nonce}\n${bodyHash}`);
  return withRequestTimeout(async (requestSignal) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-omnichat-provider-account-id": providerAccountId,
        "x-omnichat-timestamp": timestamp,
        "x-omnichat-nonce": nonce,
        "x-omnichat-signature": signature
      },
      body,
      signal: requestSignal,
    });
    if (!response.ok) {
      let code = "";
      try {
        const error = await response.json();
        code = [error?.error, error?.error_code, error?.code]
          .find((value) => typeof value === "string" && value.trim())
          ?.trim() ?? "";
      } catch {
        // The HTTP status remains actionable when the target has no JSON error body.
      }
      const failure = new Error(
        "Target server returned " + response.status + (code ? ": " + code : ""),
      );
      failure.http_status = response.status;
      if (code) failure.server_error_code = code;
      throw failure;
    }
    return response.json();
  }, 15_000, signal).finally(() => {
    void recordLog("debug", "timing", "target_request", "Target server request completed.", {
      provider: payload.provider, provider_account_id: providerAccountId,
      duration_ms: Math.round((globalThis.performance?.now() ?? Date.now()) - startedAt),
    });
  });
}

async function sendLogBatch(context, logs, { automatic = false, signal, batchId, forwardLevel, timeoutMs = automatic ? 5_000 : 15_000 } = {}) {
  const deadline = performance.now() + timeoutMs;
  const url = new URL(context.config.logs_url);
  if (url.protocol !== "https:") throw new Error("Logs server must use HTTPS.");
  const managedLogs = ["https://ingress.kaojai.ai", "https://ingress.kaojai.dev"].includes(url.origin)
    && /^\/logs\/omnichat(?:\/[^/]+)?$/.test(url.pathname);
  const stored = await readStorage([STORAGE.deviceName]);
  const nodeId = await installationId();
  const payload = {
    schema: "omnichat.log_batch",
    version: 1,
    batch_id: batchId,
    installation_id: nodeId,
    device_name: normalizeDeviceName(stored[STORAGE.deviceName]) || nodeId,
    provider: context.account.provider,
    provider_account_id: context.account.provider_account_id,
    extension_version: chrome.runtime.getManifest().version,
    ...(managedLogs ? {
      ...(context.config.tenant_id ? { tenant_id: context.config.tenant_id } : {}),
      canonical_provider_account_id: canonicalProviderAccountId(context),
    } : {}),
    sent_at: new Date().toISOString(),
    logs: logs.map(logEntryForUpload),
    ...(automatic && forwardLevel ? { forward_level: forwardLevel } : {}),
  };
  const body = JSON.stringify(payload);
  const timestamp = new Date().toISOString();
  const nonce = crypto.randomUUID();
  const signature = await hmacHex(
    context.config.hmac_secret,
    `POST\n${url.pathname}\n${timestamp}\n${nonce}\n${await sha256Hex(body)}`,
  );
  const remainingMs = deadline - performance.now();
  if (remainingMs <= 0) throw Object.assign(new Error("Log upload budget exhausted."), { name: "TimeoutError" });
  return withRequestTimeout(async (requestSignal) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-omnichat-provider-account-id": context.account.provider_account_id,
        "x-omnichat-timestamp": timestamp,
        "x-omnichat-nonce": nonce,
        "x-omnichat-signature": signature,
      },
      body,
      signal: requestSignal,
    });
    if (!response.ok) throw new Error(`Logs server returned ${response.status}.`);
    return payload.batch_id;
  }, remainingMs, signal);
}

let automaticLogController = null;
function preemptAutomaticLogUpload() { automaticLogController?.abort(); }
async function reconcileLogForwarding() {
  const stored = await readStorage([STORAGE.forwardLog, STORAGE.logUploadEnabled, STORAGE.serverInitialized, STORAGE.consent]);
  const enabled = automaticLogForwardingEnabled(stored) && stored[STORAGE.logUploadEnabled] === true
    && hasServerInitialized(stored) && hasLocalConsent(stored[STORAGE.consent]);
  if (!enabled) preemptAutomaticLogUpload();
  if (enabled) {
    if (!await chrome.alarms.get(LOG_UPLOAD_ALARM)) await chrome.alarms.create(LOG_UPLOAD_ALARM, { periodInMinutes: 1 });
  } else await chrome.alarms.clear(LOG_UPLOAD_ALARM);
}
async function forwardLogsAutomatically() {
  if (logSubmission) return;
  const controller = new AbortController();
  automaticLogController = controller;
  try { await submitLogs({ automatic: true, signal: controller.signal }); }
  finally { if (automaticLogController === controller) automaticLogController = null; }
}

let logSubmission = null;
let logSubmissionAutomatic = false;
let manualLogSubmission = null;
function submitLogs(options = {}) {
  if (!options.automatic && logSubmissionAutomatic) {
    if (!manualLogSubmission) manualLogSubmission = logSubmission.then(() => submitLogs())
      .finally(() => { manualLogSubmission = null; });
    return manualLogSubmission;
  }
  if (logSubmission) return logSubmission;
  logSubmissionAutomatic = options.automatic === true;
  logSubmission = flushLogBatch(options).finally(() => { logSubmission = null; logSubmissionAutomatic = false; });
  return logSubmission;
}

async function flushLogBatch({ automatic = false, signal } = {}) {
  await diagnosticBuffer.drain();
  await logMutationQueue;
  const stored = await readStorage([
    STORAGE.logs,
    STORAGE.logOutbox,
    STORAGE.config,
    STORAGE.detectedAccounts,
    STORAGE.consent,
    STORAGE.serverInitialized,
    STORAGE.logUploadEnabled,
    STORAGE.forwardLog, STORAGE.logForwardState,
  ]);
  if (!hasLocalConsent(stored[STORAGE.consent])
    || !hasServerInitialized(stored)
    || stored[STORAGE.logUploadEnabled] !== true) return { ok: false, submitted: 0, error: "Complete account setup before submitting logs." };
  const contexts = configuredAccountContexts(stored).map((context) => ({
    ...context,
    config: { ...context.config, logs_url: context.config.logs_url || stored[STORAGE.config]?.logs_url },
  })).filter((context) => context.config.logs_url);
  if (!contexts.length) return { ok: false, submitted: 0, error: "No configured log destination." };
  if (stored[STORAGE.config]?.logs_url) {
    // Installation diagnostics use the root destination even when the signing
    // account overrides its own logs destination.
    contexts.unshift({ ...contexts[0], key: "installation:logs",
      config: { ...contexts[0].config, logs_url: stored[STORAGE.config].logs_url } });
  }
  const queuedIds = new Set(Array.isArray(stored[STORAGE.logOutbox]) ? stored[STORAGE.logOutbox] : []);
  // Use one configured route for installation-wide diagnostics.
  const entries = routeLogEntries(contexts, pruneLogs(stored[STORAGE.logs]));
  let submitted = 0;
  let failed = false;
  const state = stored[STORAGE.logForwardState] ?? {};
  if (!state.all_logs_queued) {
    // Recover retained entries the older forwarder excluded, once per upgrade.
    for (const entry of pruneLogs(stored[STORAGE.logs])) {
      if (entry.level === "debug" || !contexts.some(context => context.key === entry.account_key)) queuedIds.add(entry.id);
    }
    state.all_logs_queued = true;
    await writeStorage({ [STORAGE.logOutbox]: [...queuedIds], [STORAGE.logForwardState]: state });
  }
  // Only bounded id lists are retained, never duplicate log payloads. Removed
  // accounts and expired/evicted entries cannot hold a pending batch forever.
  const pending = {};
  for (const context of contexts) {
    const batch = selectLogBatch([context], entries, queuedIds, 0, MAX_LOG_UPLOAD_BATCH, state.pending_batches);
    if (batch?.batchId) pending[context.key] = { batch_id: batch.batchId, entry_ids: batch.logs.map(entry => entry.id) };
  }
  state.pending_batches = pending;
  const persistBatch = async batch => {
    batch.batchId ??= crypto.randomUUID();
    pending[batch.context.key] = { batch_id: batch.batchId, entry_ids: batch.logs.map(entry => entry.id) };
    // Persist before starting a request: restart, timeout and preemption all
    // retry the identical logical batch, including a later manual submission.
    await writeStorage({ [STORAGE.logForwardState]: state });
  };
  const acknowledgeBatch = async batch => {
    const delivered = new Set(batch.logs.map(entry => entry.id));
    await mutateLogs(async () => {
      const current = await readStorage([STORAGE.logOutbox]);
      await writeStorage({ [STORAGE.logOutbox]: (current[STORAGE.logOutbox] ?? []).filter(id => !delivered.has(id)) });
    });
    for (const id of delivered) queuedIds.delete(id);
    delete pending[batch.context.key];
    await writeStorage({ [STORAGE.logForwardState]: state });
  };
  if (automatic) {
    if (!automaticLogForwardingEnabled(stored)) return { ok: true, submitted: 0, skipped: true };
    if (state.next_at > Date.now()) return { ok: true, submitted: 0, skipped: true };
    const deadline = performance.now() + 5_000;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (signal?.aborted) return { ok: true, submitted, skipped: true };
      const batch = selectLogBatch(contexts, entries, queuedIds, state.cursor ?? 0, MAX_LOG_UPLOAD_BATCH, pending, true, forwardLogLevel(stored));
      if (!batch || performance.now() >= deadline) break;
      try {
        await persistBatch(batch);
        const timeoutMs = deadline - performance.now();
        if (timeoutMs <= 0) break;
        await sendLogBatch(batch.context, batch.logs, { automatic: true, signal, batchId: batch.batchId, forwardLevel: forwardLogLevel(stored), timeoutMs });
        await acknowledgeBatch(batch);
        submitted += batch.logs.length;
        Object.assign(state, { cursor: batch.cursor, failures: 0, next_at: 0 });
        await writeStorage({ [STORAGE.logForwardState]: state });
      } catch {
        if (signal?.aborted) return { ok: true, submitted, skipped: true };
        const failures = Math.min(5, (state.failures ?? 0) + 1);
        Object.assign(state, { cursor: batch.cursor, failures, next_at: Date.now() + forwardingBackoff(failures) });
        await writeStorage({ [STORAGE.logForwardState]: state });
        return { ok: false, submitted };
      }
    }
    return { ok: true, submitted };
  }
  for (const context of contexts) {
    let batch;
    while ((batch = selectLogBatch([context], entries, queuedIds, 0, MAX_LOG_UPLOAD_BATCH, pending))) {
      try {
        await persistBatch(batch);
        await sendLogBatch(context, batch.logs, { batchId: batch.batchId });
        await acknowledgeBatch(batch);
        submitted += batch.logs.length;
      } catch {
        failed = true;
        break; // Manual submission never retries a failed batch.
      }
    }
  }
  const remaining = entries.filter((entry) => queuedIds.has(entry.id)).length;
  return { ok: !failed && remaining === 0, submitted, remaining,
    ...(failed || remaining ? { error: "Some logs could not be submitted. Submit again to try the remaining logs." } : {}) };
}

function isMessageScopedDeliveryError(error) {
  return error?.server_error_code === "provider_account_not_participant"
    || error?.server_error_code === "batch_too_large";
}

function messageIdentifier(value) {
  const normalized = String(value ?? "").trim();
  return normalized || null;
}

function messageReference(message) {
  return `${message.conversation_id}\u0000${message.id}`;
}

async function deliveryMessageDetails(context, message, index, extra = {}) {
  const details = {
    provider_account_id: context.account.provider_account_id,
    provider: messageProvider(message),
    message_key: messageKey(message),
    message_id: messageIdentifier(message.id),
    conversation_id: messageIdentifier(message.conversation_id),
    sender_id: messageIdentifier(message.sender_id),
    recipient_id: messageIdentifier(message.recipient_id),
    sender_account_id: messageIdentifier(message.sender_account_id),
    recipient_account_id: messageIdentifier(message.recipient_account_id),
    type: messageIdentifier(message.type),
    provider_type: messageIdentifier(message.provider_type),
    has_text: typeof message.text === "string" && message.text.length > 0,
    text_length: typeof message.text === "string" ? message.text.length : 0,
    has_media: typeof message.media_url === "string" && message.media_url.trim().length > 0,
    event_timestamp: messageIdentifier(message.event_timestamp),
    capture_method: messageIdentifier(message.capture_method),
    message_index: index + 1,
  };
  try {
    details.message_fingerprint = await sha256Hex(JSON.stringify(details));
  } catch {
    // The identifiers above are still useful if Web Crypto is unavailable.
  }
  return { ...details, ...extra };
}

async function flushBatch(context, signal) {
  const stored = await readStorage([
    STORAGE.config,
    STORAGE.consent,
    STORAGE.pending,
    STORAGE.status,
  ]);
  const pending = readAccountState(stored[STORAGE.pending], context?.key, []);
  const currentConfig = context && findAccountConfig(stored[STORAGE.config], context.account);
  if (!hasLocalConsent(stored[STORAGE.consent]) || !currentConfig || currentConfig.enabled === false || !pending.length) {
    return { sent: 0, pending: pending.length };
  }
  if (context.account?.provider === "shopee" && context.account.country && context.account.country !== "TH"
    && !await hasRegionalShopeePermission(globalThis.chrome, context.account)) {
    return { sent: 0, pending: pending.length, blocked: true };
  }
  await recordLog("debug", "delivery", "batch_preparing", "Preparing queued message batch.", {
    provider_account_id: context.account.provider_account_id,
    pending: pending.length,
  });
  let selected;
  let installId;
  try {
    installId = await installationId();
    selected = selectBatchMessages(pending);
    if (!selected.length) return { sent: 0, pending: pending.length };
  } catch (error) {
    if (signal?.aborted) throw syncCancelledError();
    const message = error instanceof Error ? error.message : String(error);
    await updateScopedState(STORAGE.status, context.key, {
      delivery_error: message,
      delivery_error_at: new Date().toISOString(),
    });
    throw error;
  }
  let acknowledgedMessages = 0;
  let duplicateMessages = 0;
  let skippedMessages = 0;
  const deliveryBatchDetails = new WeakMap();
  const skippedMessageDetails = new Map();
  const batchDetailsFor = (error) => (
    error && typeof error === "object" ? deliveryBatchDetails.get(error) ?? {} : {}
  );
  const outcome = await deliverWithIsolation(
    selected,
    async (messages) => {
      const payload = batchFor(messages, installId);
      const serializedPayload = JSON.stringify(payload);
      const batchDetails = {
        batch_id: payload.batch_id,
        batch_size: messages.length,
        conversation_count: payload.conversations.length,
        request_bytes: serializedPayload.length,
        pending_before: pending.length,
      };
      try {
        if (serializedPayload.length > 1_000_000) {
          const error = new Error("Queued batch exceeds the 1 MiB limit.");
          error.server_error_code = "batch_too_large";
          throw error;
        }
        const current = await readStorage([STORAGE.config]);
        const config = findAccountConfig(current[STORAGE.config], context.account);
        if (!config || config.enabled === false || JSON.stringify(config) !== JSON.stringify(context.config)) throw syncCancelledError();
        const acknowledgement = await signedRequest(
          context.config,
          context.account.provider_account_id,
          payload,
          signal,
        );
        if (acknowledgement.schema !== "omnichat.message_batch_ack"
          || acknowledgement.batch_id !== payload.batch_id
          || !Number.isInteger(acknowledgement.accepted_messages)
          || !Number.isInteger(acknowledgement.duplicate_messages)) {
          throw new Error("Target server acknowledgement is invalid.");
        }
        const skippedFromServer = Array.isArray(acknowledgement.skipped_messages)
          ? acknowledgement.skipped_messages
          : [];
        const groupReferences = new Set(messages.map(messageReference));
        const skippedByReference = new Map();
        for (const skipped of skippedFromServer) {
          const reference = `${skipped?.conversation_id ?? ""}\u0000${skipped?.message_id ?? ""}`;
          if (!skipped?.conversation_id
            || !skipped?.message_id
            || !groupReferences.has(reference)
            || skippedByReference.has(reference)) {
            throw new Error("Target server acknowledgement is invalid.");
          }
          skippedByReference.set(reference, skipped);
          skippedMessageDetails.set(reference, {
            ...batchDetails,
            server_error_code: messageIdentifier(skipped.reason) ?? "unknown_skip_reason",
          });
        }
        if (acknowledgement.accepted_messages
          + acknowledgement.duplicate_messages
          + skippedFromServer.length !== messages.length) {
          throw new Error("Target server acknowledgement is invalid.");
        }
        acknowledgedMessages += acknowledgement.accepted_messages;
        duplicateMessages += acknowledgement.duplicate_messages;
        skippedMessages += skippedFromServer.length;
        await recordLog("debug", "delivery", "batch_acknowledged", "Target server acknowledged a queued message batch.", {
          provider_account_id: context.account.provider_account_id,
          ...batchDetails,
          accepted_messages: acknowledgement.accepted_messages,
          duplicate_messages: acknowledgement.duplicate_messages,
          skipped_messages: skippedFromServer.length,
        });
        return {
          skipped: messages.filter((message) => skippedByReference.has(messageReference(message))),
        };
      } catch (error) {
        if (error && typeof error === "object") deliveryBatchDetails.set(error, batchDetails);
        throw error;
      }
    },
    isMessageScopedDeliveryError,
  );
  const deliveredByKey = new Map(outcome.delivered.map((message) => [messageKey(message), message]));
  const skippedKeys = new Set(outcome.skipped.map(messageKey));
  const failure = outcome.failed[0]?.error ?? outcome.blocked?.error ?? null;
  const failureMessage = failure instanceof Error ? failure.message : String(failure ?? "");
  const now = new Date().toISOString();
  const remaining = await serializeAccountStorage(async () => {
    const current = await readStorage([STORAGE.pending, STORAGE.status]);
    const remaining = readAccountState(current[STORAGE.pending], context.key, [])
      .filter((message) => {
        const key = messageKey(message);
        if (skippedKeys.has(key)) return false;
        const delivered = deliveredByKey.get(key);
        // Acknowledging an older snapshot must not discard newly captured routing.
        return !delivered || (message.provider === "shopee" && routingRecipient(message) && !routingRecipient(delivered));
      });
    const currentStatus = readAccountState(current[STORAGE.status], context.key, {});
    await writeStorage({
      [STORAGE.pending]: writeAccountState(current[STORAGE.pending], context.key, remaining),
      [STORAGE.status]: writeAccountState(current[STORAGE.status], context.key, {
        ...currentStatus,
        state: ["discovering", "syncing"].includes(currentStatus.state) ? currentStatus.state : "watching",
        delivery_error: failureMessage || null,
        delivery_error_at: failureMessage ? now : null,
        ...(outcome.delivered.length ? { last_delivery_at: now } : {}),
        pending: remaining.length,
      }),
    });
    return remaining;
  });
  for (const failed of outcome.failed) {
    await recordLog("error", "message_delivery", "failed", "A queued message could not be delivered.", {
      ...diagnosticErrorDetails(failed.error),
      ...(await deliveryMessageDetails(
        context,
        failed.message,
        selected.indexOf(failed.message),
        {
          queue_index: pending.indexOf(failed.message) + 1,
          delivery_scope: "message",
          ...batchDetailsFor(failed.error),
        },
      )),
    });
  }
  for (const message of outcome.skipped) {
    await recordLog("error", "message_delivery", "server_skipped", "Target server skipped a queued message.", {
      ...(await deliveryMessageDetails(
        context,
        message,
        selected.indexOf(message),
        {
          queue_index: pending.indexOf(message) + 1,
          delivery_scope: "server_skip",
          ...(skippedMessageDetails.get(messageReference(message)) ?? {
            server_error_code: "unknown_skip_reason",
          }),
        },
      )),
    });
  }
  if (outcome.blocked) {
    const batchDetails = {
      batch_size: outcome.blocked.messages.length,
      pending_before: pending.length,
      ...batchDetailsFor(outcome.blocked.error),
    };
    await recordLog("error", "message_delivery", "batch_blocked", "A queued message batch could not be delivered; its messages remain pending.", {
      ...diagnosticErrorDetails(outcome.blocked.error),
      provider_account_id: context.account.provider_account_id,
      ...batchDetails,
    });
    for (const message of outcome.blocked.messages) {
      await recordLog("error", "message_delivery", "message_blocked", "A queued message remains pending because its batch failed.", {
        ...diagnosticErrorDetails(outcome.blocked.error),
        ...(await deliveryMessageDetails(
          context,
          message,
          selected.indexOf(message),
          {
            queue_index: pending.indexOf(message) + 1,
            delivery_scope: "batch",
            ...batchDetails,
          },
        )),
      });
    }
  }
  if (outcome.delivered.length) {
    await recordLog("info", "delivery", "batch_sent", "Message batch accepted by target server.", {
      provider_account_id: context.account.provider_account_id,
      sent: outcome.delivered.length,
      accepted_messages: acknowledgedMessages,
      duplicate_messages: duplicateMessages,
      skipped_messages: skippedMessages,
      pending: remaining.length,
    });
  }
  return {
    sent: outcome.delivered.length,
    pending: remaining.length,
    skipped: outcome.skipped.length,
    failed: outcome.failed.length,
    blocked: Boolean(outcome.blocked),
  };
}

async function flushAll(context, signal) {
  let sent = 0;
  let pending = 0;
  for (let batch = 0; batch < MAX_FLUSH_BATCHES; batch += 1) {
    throwIfSyncCancelled(signal);
    const result = await deliveryScheduler.run(() => flushBatch(context, signal));
    sent += result.sent;
    pending = result.pending;
    if (!pending || (!result.sent && !result.skipped) || result.failed || result.blocked) break;
  }
  return { sent, pending };
}

async function resetDeliveryRetry(context) {
  await updateScopedState(STORAGE.deliveryRetry, context.key, { attempt: 0, next_at: null });
}

async function clearDeliveryRetryAlarm() {
  await chrome.alarms.clear(DELIVERY_RETRY_ALARM);
}

async function clearDeliveryRetry(context) {
  await serializeAccountStorage(async () => {
    const stored = await readStorage([STORAGE.pending, STORAGE.status, STORAGE.deliveryRetry]);
    const current = readAccountState(stored[STORAGE.status], context.key, {});
    await writeStorage({
      [STORAGE.deliveryRetry]: writeAccountState(stored[STORAGE.deliveryRetry], context.key, { attempt: 0, next_at: null }),
      [STORAGE.status]: writeAccountState(stored[STORAGE.status], context.key, {
        ...current,
        delivery_error: null,
        delivery_error_at: null,
        pending: readAccountState(stored[STORAGE.pending], context.key, []).length,
      }),
    });
  });
}

async function scheduleDeliveryRetry(context) {
  let attempt;
  let nextAt;
  await updateScopedState(STORAGE.deliveryRetry, context.key, (current) => {
    attempt = Number(current?.attempt) || 0;
    nextAt = Date.now() + deliveryRetryDelay(attempt);
    return { attempt: attempt + 1, next_at: new Date(nextAt).toISOString() };
  });
  const existingAlarm = await chrome.alarms.get(DELIVERY_RETRY_ALARM);
  if (!existingAlarm || Number(existingAlarm.scheduledTime) > nextAt) {
    chrome.alarms.create(DELIVERY_RETRY_ALARM, { when: nextAt });
  }
  await recordLog("warn", "delivery", "retry_scheduled", "Message delivery retry scheduled.", {
    provider_account_id: context.account.provider_account_id,
    attempt: attempt + 1,
    delay_ms: deliveryRetryDelay(attempt),
  });
}

const accountDeliveries = new Map();
const accountDeliveryWakeups = new Set();
function attemptDelivery(context, options) {
  const key = context?.key;
  const previous = accountDeliveries.get(key);
  if (previous) {
    accountDeliveryWakeups.add(key);
    return previous;
  }
  const operation = Promise.resolve().then(async () => {
    let result;
    let sent = 0;
    do {
      accountDeliveryWakeups.delete(key);
      result = await deliverPendingForAccount(context, options);
      sent += Number(result.sent) || 0;
    } while (accountDeliveryWakeups.has(key) && !options.signal?.aborted);
    return { ...result, sent };
  });
  accountDeliveries.set(key, operation);
  void operation.finally(() => {
    if (accountDeliveries.get(key) === operation) {
      accountDeliveries.delete(key);
      if (accountDeliveryWakeups.delete(key)) void attemptDelivery(context, { resetBackoff: false })
        .catch((error) => recordUnexpected("message_delivery", error));
    }
  }).catch(() => undefined);
  return operation;
}

async function deliverPendingForAccount(context, { resetBackoff, signal }) {
  const stored = await readStorage([
    STORAGE.config,
    STORAGE.consent,
    STORAGE.pending,
    STORAGE.serverInitialized,
    STORAGE.deliveryRetry,
  ]);
  const pending = readAccountState(stored[STORAGE.pending], context?.key, []);
  if (!hasServerInitialized(stored)
    || !hasLocalConsent(stored[STORAGE.consent])
    || !context
    || !findAccountConfig(stored[STORAGE.config], context.account)
    || findAccountConfig(stored[STORAGE.config], context.account)?.enabled === false) {
    return { sent: 0, pending: pending.length };
  }
  if (signal?.aborted) throw syncCancelledError();
  if (resetBackoff) await resetDeliveryRetry(context);
  if (!pending.length) {
    await clearDeliveryRetry(context);
    return { sent: 0, pending: 0 };
  }
  const retry = readAccountState(stored[STORAGE.deliveryRetry], context.key, {});
  const nextAt = Date.parse(retry.next_at ?? "");
  if (!resetBackoff && Number.isFinite(nextAt) && nextAt > Date.now()) {
    return { sent: 0, pending: pending.length, skipped: "backoff" };
  }
  try {
    const result = await flushAll(context, signal);
    if (result.pending) await scheduleDeliveryRetry(context);
    else await clearDeliveryRetry(context);
    return result;
  } catch (error) {
    if (signal?.aborted) throw syncCancelledError();
    await recordUnexpected("message_delivery", error, {
      provider_account_id: context.account.provider_account_id,
    });
    await scheduleDeliveryRetry(context);
    return {
      sent: 0,
      pending: pending.length,
      delivery_error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function attemptAllDeliveries(options) {
  const stored = await readStorage([STORAGE.config, STORAGE.consent, STORAGE.detectedAccounts]);
  const contexts = configuredAccountContexts(stored);
  const results = await Promise.all(contexts.map((context) => attemptDelivery(context, options)));
  const pending = results.reduce((total, result) => total + (Number(result.pending) || 0), 0);
  if (!pending) await clearDeliveryRetryAlarm();
  return {
    sent: results.reduce((total, result) => total + (Number(result.sent) || 0), 0),
    pending,
    accounts: results.length,
  };
}

async function flushAccountPending(providerAccountId, provider = "") {
  const stored = await readStorage([
    STORAGE.config,
    STORAGE.consent,
    STORAGE.detectedAccounts,
  ]);
  const context = accountContextFor(stored, providerAccountId, provider);
  if (!hasLocalConsent(stored[STORAGE.consent]) || !context) {
    throw new Error("Provider browser bridge is not configured.");
  }
  return attemptDelivery(context, { resetBackoff: false });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === LOG_UPLOAD_ALARM) { void forwardLogsAutomatically().catch(() => {}); return; }
  if (alarm.name === API_PING_ALARM) {
    void pingConfiguredAccountApis().catch((error) => recordUnexpected("api_ping_schedule", error));
  } else if (alarm.name === DELIVERY_RETRY_ALARM) {
    void recordLog("info", "delivery", "retry_started", "Retrying queued message delivery.");
    void attemptAllDeliveries({ resetBackoff: false });
  } else if (alarm.name === PROVIDER_HEALTH_ALARM) {
    // Transport repair must not wait for provider checks or queued uploads.
    void ensureLiveConnection().catch((error) => recordUnexpected("live_connection", error));
    void runProviderHealthWatchdog().catch((error) => recordUnexpected("provider_watchdog", error));
  }
});

// One immediate recovery attempt after the machine regains network access.
self.addEventListener("online", () => {
  for (const connection of liveConnections.values()) {
    clearTimeout(connection.reconnectTimer);
    connection.reconnectTimer = null;
  }
  void ensureLiveConnection().catch((error) => recordUnexpected("live_connection", error));
});
