(() => {
  const SOURCE = "omnichat-realtime-bridge-v4";
  const BRIDGE_PROTOCOL_VERSION = 14;
  const UNATTENDED_RECOVERY = "unattended_recovery";
  const previousBridge = globalThis.__omnichatContentBridgeControl;
  if (previousBridge?.source === SOURCE && typeof previousBridge.dispose === "function") {
    previousBridge.dispose("Content bridge reattached.");
  }
  const bridgeGeneration = (Number(globalThis.__omnichatContentBridgeGeneration) || 0) + 1;
  globalThis.__omnichatContentBridgeGeneration = bridgeGeneration;
  let disposed = false;
  // Orphaned scripts survive extension updates but must never acknowledge the new bridge.
  const isBridgeActive = () => !disposed
    && Boolean(globalThis.chrome?.runtime?.id)
    && globalThis.__omnichatContentBridgeGeneration === bridgeGeneration;
  const currentUrl = window.location.href || `${window.location.origin}${window.location.pathname}`;
  const providerAdapter = globalThis.OmnichatProviderAdapters?.forPage?.(currentUrl);
  if (!providerAdapter) return;
  const providerLabel = providerAdapter.displayName || providerAdapter.id;
  const recoveries = new Map();
  const accountDetections = new Map();
  let providerStatusRequest = null;
  let statusDiagnosticKey = null;
  let statusDiagnosticAccount = null;
  let firstUnreadyAt = null;
  const profilesByConversation = new Map();
  const routingByConversation = new Map();
  const submittedRoutes = new Map();
  const ROUTE_RECHECK_MS = 5 * 60_000;
  const pendingOutbound = new Map();
  const pendingApiSends = new Map();
  const shopeeSendReceipts = new Map();
  const heldShopeeEchoes = new Map();
  const queueingShopeeEchoes = new Set();
  const pendingProviderPreparations = new Map();
  const realtimeMessageKeys = globalThis.OmnichatMessageIdCache.create();
  let activeConversationId = null;
  let realtimeConnected = false;
  let lastRealtimeConnectedAt = null;
  let providerSurface = null;
  let providerSurfaceReady = false;
  let providerReadinessDetails = {};
  let providerCapabilities = {};
  let providerAccountIds = [];
  let accessibleAccountIds = [];
  let accountAccessVerified = false;
  let accessDeniedAccountIds = [];
  let providerCheckOutcome = null;
  let currentProviderAccountId = null;
  let recoverySessionIdentity = null;
  let providerRealtimeTransport = null;
  let providerChatOpen = null;
  let providerPollingActive = false;
  let providerPollingAccountIds = [];
  let providerPollingRequestId = null;
  let providerPollingAccountId = null;
  let lastProviderCheckAt = null;
  let sendVerifiedAt = null;
  let lastSuccessfulPollAtByAccount = {};
  let automaticSellerCentreLandingStartupChecked = false;
  let automaticSellerCentreLandingPromise = null;
  let automaticSellerCentreLandingRerun = false;
  let automaticSellerCentreLandingStarted = false;
  let resumeSyncTimer;
  const MAX_REPLY_TEXT_LENGTH = 2_000;
  const MAX_REPLY_IMAGE_BYTES = 10 * 1024 * 1024;
  const SHOPEE_ECHO_WAIT_MS = 1_000;
  const SHOPEE_RECEIPT_TTL_MS = 60_000;
  const MAX_SHOPEE_RECEIPTS = 500;

  const post = (message) => {
    if (!isBridgeActive()) return;
    window.postMessage({ source: SOURCE, ...message }, window.location.origin);
  };
  function sendRuntimeMessage(message, onError) {
    if (!isBridgeActive()) {
      return Promise.resolve({ ok: false, error: "Provider bridge was replaced." });
    }
    try {
      const runtime = globalThis.chrome?.runtime;
      if (typeof runtime?.sendMessage !== "function") {
        const error = new Error("Extension context invalidated.");
        onError?.(error);
        return Promise.resolve({ ok: false, error: error.message });
      }
      return Promise.resolve(runtime.sendMessage(message)).catch((error) => {
        onError?.(error);
        return { ok: false, error: String(error) };
      });
    } catch (error) {
      onError?.(error);
      return Promise.resolve({ ok: false, error: String(error) });
    }
  }

  const log = (level, event, message, details = {}) => {
    return sendRuntimeMessage({
      type: "record_log",
      level,
      area: "provider",
      event,
      message,
      details: { ...details, provider: providerAdapter.id },
    }).catch(() => undefined);
  };

  function errorDetails(error) {
    return {
      error_type: typeof error?.name === "string" && error.name.trim() ? error.name : "Error",
      error_message: typeof error?.message === "string" && error.message.trim()
        ? error.message
        : String(error ?? "Unknown error."),
      ...(typeof error?.stack === "string" && error.stack.trim() ? { error_stack: error.stack } : {}),
    };
  }

  function logAsyncError(scope, error, details = {}) {
    log("error", "async_error", "Extension async operation failed.", {
      scope,
      ...errorDetails(error),
      ...details,
    });
  }

  function observeAsync(scope, task, details = {}) {
    if (!isBridgeActive()) return Promise.resolve();
    return Promise.resolve()
      .then(() => (isBridgeActive() ? task() : undefined))
      .catch((error) => {
        if (isBridgeActive()) logAsyncError(scope, error, details);
      });
  }

  const onWindowError = (event) => {
    if (!isBridgeActive()) return;
    log("error", "uncaught_error", "Unhandled provider error.", {
      scope: "content",
      error_kind: "error_event",
      ...errorDetails(event?.error ?? event?.message),
    });
  };
  const onUnhandledRejection = (event) => {
    if (!isBridgeActive()) return;
    log("error", "uncaught_error", "Unhandled provider error.", {
      scope: "content",
      error_kind: "unhandled_rejection",
      ...errorDetails(event?.reason),
    });
  };
  window.addEventListener("error", onWindowError);
  window.addEventListener("unhandledrejection", onUnhandledRejection);

  const outboundKey = (conversationId, text) => `${conversationId}\u0000${text}`;
  const recoveryIdFrom = (requestId) => String(requestId ?? "").split(":")[0];

  function touchRecovery(requestId) {
    const id = recoveryIdFrom(requestId);
    const pending = recoveries.get(id);
    if (!pending) return;
    void sendRuntimeMessage({ type: "sync_activity", request_id: id })
      .catch((error) => logAsyncError("recovery_activity", error));
  }

  function trackOutbound(conversationId, text, commandId, clientMessageId) {
    const key = outboundKey(conversationId, text);
    const previous = pendingOutbound.get(key);
    if (previous?.timeout) clearTimeout(previous.timeout);
    const outbound = { commandId, clientMessageId, timeout: null };
    outbound.timeout = setTimeout(() => {
      if (pendingOutbound.get(key) === outbound) pendingOutbound.delete(key);
    }, 60_000);
    pendingOutbound.set(key, outbound);
  }

  function clearTrackedOutbound(conversationId, text, commandId) {
    const key = outboundKey(conversationId, text);
    const outbound = pendingOutbound.get(key);
    if (!outbound || outbound.commandId !== commandId) return;
    if (outbound.timeout) clearTimeout(outbound.timeout);
    pendingOutbound.delete(key);
  }

  function findPendingApiSend(message) {
    if (!message.client_message_id) return null;
    for (const [requestId, pending] of pendingApiSends) {
      if (
        pending.clientMessageId === message.client_message_id
        && pending.conversationId === message.conversation_id
      ) {
        return { requestId, pending };
      }
    }
    return null;
  }

  function releaseShopeeEcho(key, clientMessageId = null) {
    const held = heldShopeeEchoes.get(key);
    if (!held) return;
    clearTimeout(held.timeout);
    heldShopeeEchoes.delete(key);
    held.resolve(clientMessageId);
  }

  function settleShopeeSend(pending, providerMessageId) {
    if (providerAdapter.id !== "shopee" || !pending.accountId || !pending.clientMessageId.startsWith("omc_")) return;
    const receiptKey = providerMessageId
      ? JSON.stringify([pending.accountId, pending.conversationId, providerMessageId]) : null;
    if (receiptKey) {
      shopeeSendReceipts.set(receiptKey, { clientMessageId: pending.clientMessageId, expiresAt: Date.now() + SHOPEE_RECEIPT_TTL_MS });
      if (shopeeSendReceipts.size > MAX_SHOPEE_RECEIPTS) {
        shopeeSendReceipts.delete(shopeeSendReceipts.keys().next().value);
      }
    }
    for (const [key, held] of heldShopeeEchoes) {
      if (key === receiptKey) releaseShopeeEcho(key, pending.clientMessageId);
      else if (held.sends.delete(pending) && held.sends.size === 0) releaseShopeeEcho(key);
    }
  }

  function shopeeEchoCorrelation(message, accountId, key) {
    const receipt = shopeeSendReceipts.get(key);
    if (receipt?.expiresAt > Date.now()) return receipt.clientMessageId;
    if (receipt) shopeeSendReceipts.delete(key);

    const sends = new Set([...pendingApiSends.values()].filter((pending) =>
      pending.accountId === accountId && pending.conversationId === message.conversation_id
      && pending.clientMessageId.startsWith("omc_")
    ));
    if (!sends.size) return null;
    return new Promise((resolve) => {
      const timeout = setTimeout(() => releaseShopeeEcho(key), SHOPEE_ECHO_WAIT_MS);
      heldShopeeEchoes.set(key, { message, sends, resolve, timeout });
    });
  }

  function finishPendingApiSend(requestId, pending) {
    const providerMessageId = String(
      pending.result?.provider_message_id ?? pending.echo?.id ?? ""
    ).trim();
    if (providerMessageId && (pending.result?.ok || pending.echo)) {
      pendingApiSends.delete(requestId);
      clearTimeout(pending.timeout);
      if (pending.providerIdTimeout) clearTimeout(pending.providerIdTimeout);
      const receiptId = pending.result?.ok ? pending.result.provider_message_id : null;
      settleShopeeSend(pending, typeof receiptId === "string" ? receiptId.trim() : null);
      pending.resolve({
        ok: true,
        provider_message_id: providerMessageId,
        ...(pending.result?.send_id ? { send_id: pending.result.send_id } : {}),
      });
      return;
    }
    if (pending.result?.ok) {
      if (pending.providerIdTimeout) return;
      pending.providerIdTimeout = setTimeout(() => {
        if (pendingApiSends.get(requestId) !== pending) return;
        pendingApiSends.delete(requestId);
        clearTimeout(pending.timeout);
        settleShopeeSend(pending);
        pending.resolve({ ok: false, uncertain: true, error: `${providerLabel} did not return a provider message ID.`,
          diagnostics: { diagnostic_version: 1, provider: providerAdapter.id, operation: "confirm",
            command_type: pending.commandType, delivery_uncertain: true, failure_kind: "unrecognized_response" } });
      }, 5_000);
      return;
    }
    if (!pending.result) return;
    pendingApiSends.delete(requestId);
    clearTimeout(pending.timeout);
    settleShopeeSend(pending);
    pending.resolve({
      ok: false,
      ...(["queue", "preparation", "provider_dispatch", "completed"].includes(pending.result.execution_stage)
        ? { execution_stage: pending.result.execution_stage } : {}),
      ...(typeof pending.result.dispatch_started === "boolean" ? { dispatch_started: pending.result.dispatch_started } : {}),
      ...(typeof pending.result.retryable === "boolean" ? { retryable: pending.result.retryable } : {}),
      ...(pending.result.uncertain === true ? { uncertain: true } : {}),
      ...(pending.result.error_code ? { error_code: pending.result.error_code } : {}),
      ...(pending.result.diagnostics ? { diagnostics: pending.result.diagnostics } : {}),
      error: pending.result.error
        ? `${providerLabel} API error: ${pending.result.error}`
        : `${providerLabel} API reply failed.`
    });
  }

  function prepareProviderSurface(message) {
    const requestId = typeof message?.request_id === "string" ? message.request_id : "";
    if (!requestId) return Promise.resolve({ ok: false, error: "Provider preparation request is invalid." });
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        if (!pendingProviderPreparations.has(requestId)) return;
        pendingProviderPreparations.delete(requestId);
        resolve({ ok: false, error: `${providerLabel} surface preparation timed out.` });
      }, 30_000);
      pendingProviderPreparations.set(requestId, { resolve, timeout });
      post({
        type: "prepare_provider_v3",
        provider: providerAdapter.id,
        request_id: requestId,
      });
    });
  }

  const isSellerCentrePage = () => providerAdapter.id === "shopee"
    && providerAdapter.surfaceForUrl?.(currentUrl) === "seller-centre";

  async function automaticSellerCentreLandingSync() {
    if (!isBridgeActive() || !isSellerCentrePage() || providerChatOpen === true || automaticSellerCentreLandingStarted) {
      return { skipped: "not_eligible" };
    }
    const stored = await chrome.storage.local.get([
      UNATTENDED_RECOVERY,
      "local_consent",
      "config",
    ]);
    const configured = stored.config?.accounts?.some(
      (account) => account?.provider === providerAdapter.id,
    );
    if (
      stored[UNATTENDED_RECOVERY] !== true
      || !stored.local_consent?.accepted_at
      || !configured
    ) {
      return { skipped: "not_enabled" };
    }

    automaticSellerCentreLandingStarted = true;
    const prepared = await prepareProviderSurface({
      request_id: `auto-open:${crypto.randomUUID()}`,
    });
    if (!prepared?.ok) {
      throw new Error(prepared?.error ?? "Seller Centre Chat could not be opened automatically.");
    }
    const detection = await requestAccountDetection();
    if (!detection?.ok) {
      throw new Error(detection?.error ?? "Shopee account detection failed after opening Chat.");
    }
    const latest = await chrome.storage.local.get([UNATTENDED_RECOVERY]);
    if (latest[UNATTENDED_RECOVERY] !== true) {
      return { skipped: "disabled_during_startup" };
    }
    const result = await sendRuntimeMessage({
      type: "auto_sync_now",
      reason: "page_initialization",
      provider: providerAdapter.id,
    });
    if (!result?.ok) throw new Error(result?.error ?? "Automatic sync could not start.");
    return result;
  }

  function startAutomaticSellerCentreLandingSync() {
    if (automaticSellerCentreLandingPromise) {
      automaticSellerCentreLandingRerun = true;
      return;
    }
    automaticSellerCentreLandingPromise = automaticSellerCentreLandingSync()
      .catch((error) => {
        logAsyncError("automatic_seller_centre_sync", error);
      })
      .finally(() => {
        automaticSellerCentreLandingStarted = false;
        automaticSellerCentreLandingPromise = null;
        if (automaticSellerCentreLandingRerun) {
          automaticSellerCentreLandingRerun = false;
          startAutomaticSellerCentreLandingSync();
        }
      });
  }

  async function isConfigured(providerAccountId, botId = "") {
    const stored = await chrome.storage.local.get([
      "config",
      "detected_accounts",
      "local_consent",
    ]);
    const accountId = String(providerAccountId ?? "").trim();
    const configured = stored.config?.accounts?.find(
      (account) => account.provider === providerAdapter.id
        && account.provider_account_id === accountId,
    );
    const detected = stored.detected_accounts?.some(
      (account) => account?.provider === providerAdapter.id
        && account.provider_account_id === accountId,
    );
    const configuredLineBot = providerAdapter.id === "line_oa"
      && String(botId).trim()
      && configured?.bot_id === String(botId).trim();
    return Boolean(stored.local_consent?.accepted_at
      && accountId
      && configured
      && configured.enabled !== false
      && (detected || configuredLineBot));
  }

  const preparingRecoveries = new Map();
  async function requestRecovery(providerAccountId, botId = "", attemptId = "", refreshMetadata = false, retryAccess = false) {
    if (!providerAdapter.supports("message_recovery")) {
      return { ok: false, error: `${providerAdapter.displayName} does not support message recovery.` };
    }
    const accountId = String(providerAccountId ?? "").trim();
    const requestId = attemptId || crypto.randomUUID();
    const preparation = { accountId, cancelled: false };
    preparingRecoveries.set(requestId, preparation);
    try {
      if (!await isConfigured(accountId, botId)) {
        log("warn", "recovery_not_configured", "Provider recovery could not start because setup is incomplete.", {
          provider_account_id: accountId,
        });
        return { ok: false, error: "Extension setup is required." };
      }
      if (preparation.cancelled || !isBridgeActive()) return { ok: false, error: "Sync cancelled." };
      const syncState = await sendRuntimeMessage({
        type: "get_sync_state",
        retry_access: retryAccess === true,
        provider: providerAdapter.id,
        provider_account_id: accountId,
      });
      if (preparation.cancelled || !isBridgeActive()) return { ok: false, error: "Sync cancelled." };
      if (!syncState?.ok) {
        log("error", "checkpoint_failed", syncState?.error ?? "Could not load sync checkpoint.");
        return syncState;
      }
      const result = new Promise((resolve) => {
        recoveries.set(requestId, { resolve, accountId, retryAccess });
        touchRecovery(requestId);
      });
      post({
        type: "sync_v3",
        request_id: requestId,
        checkpoint: { ...syncState.checkpoint, refresh_metadata: refreshMetadata === true },
        refresh_metadata: refreshMetadata === true,
        retry_access: retryAccess === true,
        provider: providerAdapter.id,
        provider_account_id: accountId,
        ...(String(botId).trim() ? { bot_id: String(botId).trim() } : {}),
        ...(Number.isInteger(syncState.history_days) ? {
          history_days: syncState.history_days,
          history_since_ms: syncState.history_since_ms,
          ...(Array.isArray(syncState.history_conversation_ids)
            ? { history_conversation_ids: syncState.history_conversation_ids }
            : {}),
        } : {}),
      });
      log("info", "recovery_requested", "Provider recovery request sent.", {
        request_id: requestId,
        provider_account_id: accountId,
        checkpoint_present: Boolean(syncState.checkpoint?.watermark),
      });
      return result;
    } finally {
      preparingRecoveries.delete(requestId);
    }
  }

  function cancelRecovery(onlyRequestId = null, providerAccountId = "") {
    const accountId = String(providerAccountId ?? "").trim();
    let cancelled = 0;
    for (const [requestId, pending] of preparingRecoveries) {
      if (onlyRequestId && requestId !== onlyRequestId) continue;
      if (accountId && pending.accountId !== accountId) continue;
      pending.cancelled = true;
      cancelled += 1;
    }
    for (const [requestId, pending] of recoveries) {
      if (onlyRequestId && requestId !== onlyRequestId) continue;
      if (accountId && pending.accountId !== accountId) continue;
      recoveries.delete(requestId);
      pending.resolve({ ok: false, error: "Sync cancelled." });
      cancelled += 1;
    }
    // Account/global resets also stop ongoing page polling after recovery completes.
    // A stale attempt must never cancel its replacement.
    if (onlyRequestId && !cancelled) return { ok: true, cancelled: false };
    post({ type: "cancel_sync_v3",
      ...(onlyRequestId ? { request_id: onlyRequestId } : {}),
      ...(accountId ? { provider_account_id: accountId } : {}),
    });
    return { ok: true, cancelled: cancelled > 0 };
  }

  async function requestAccountDetection() {
    if (!providerAdapter.supports("account_detection")) {
      return { ok: false, error: `${providerAdapter.displayName} does not support account detection.` };
    }
    let accountHints;
    if (typeof providerAdapter.accountDetectionHints === "function") {
      const stored = await chrome.storage.local.get(["config"]);
      accountHints = providerAdapter.accountDetectionHints(stored.config);
    }
    const requestId = crypto.randomUUID();
    const result = new Promise((resolve) => {
      const timeout = setTimeout(() => {
        accountDetections.delete(requestId);
        log("warn", "account_detection_timeout", `${providerLabel} account detection timed out.`);
        resolve({ ok: false, provider_check_outcome: "unknown", error: `Refresh ${providerLabel} to detect the account ID.` });
      }, 20_000);
      accountDetections.set(requestId, { resolve, timeout });
    });
    post({
      type: "detect_account_v3",
      request_id: requestId,
      ...(Array.isArray(accountHints) ? { account_hints: accountHints } : {}),
    });
    return result;
  }

  function normalizedAccount(message) {
    return providerAdapter.normalizeAccount(message);
  }

  function normalizedMessages(payload, captureMethod) {
    const accountIds = providerAdapter.id === "shopee" && providerAccountIds.includes(currentProviderAccountId)
      ? [currentProviderAccountId]
      : providerAccountIds;
    return providerAdapter.normalizeMessages(payload, captureMethod, { providerAccountIds: accountIds }).map((message) => ({
      ...message,
      provider: typeof message?.provider === "string" && message.provider.trim()
        ? message.provider.trim()
        : providerAdapter.id,
    }));
  }

  async function handleAccountsDetected(message) {
    const accounts = (Array.isArray(message?.accounts) ? message.accounts : [message])
      .map(normalizedAccount)
      .filter(Boolean);
    if (!accounts.length && providerAdapter.id !== "line_oa") return;
    providerAccountIds = accounts.map((account) => account.provider_account_id);
    const stored = await chrome.storage.local.get(["local_consent"]);
    if (!stored.local_consent?.accepted_at) return;
    const persisted = accounts.length ? await sendRuntimeMessage({
      type: "accounts_detected",
      provider: providerAdapter.id,
      accounts,
    }) : { ok: true };
    if (!persisted?.ok) {
      throw new Error(persisted?.error ?? "Could not save detected provider accounts.");
    }
    log("info", "account_detected", `${providerLabel} accounts detected on the provider page.`, {
      accounts: accounts.length,
      ...(accounts.length === 1 ? { provider_account_id: accounts[0].provider_account_id } : {}),
    });
    const pending = message.request_id ? accountDetections.get(message.request_id) : null;
    if (!pending) return;
    accountDetections.delete(message.request_id);
    clearTimeout(pending.timeout);
    pending.resolve({ ok: true, accounts });
  }

  // Only carry structured provider evidence to the background sanitizer. Never
  // promote page error descriptions, response bodies or stacks into log fields.
  function providerFailureDiagnostics(message) {
    const input = message?.diagnostics;
    if (!input || input.diagnostic_version !== 1) return {};
    const keys = ["diagnostic_version", "provider", "operation", "stage", "http_status", "native_error_code",
      "provider_code_present", "response_format", "failure_kind", "timed_out", "error_name", "provider_duration_ms",
      "native_attempted", "delivery_uncertain", "validation_fields",
      "conversation_id", "expected_latest_message_id", "cursor_message_id", "page_offset",
      "first_message_id", "last_message_id", "page_index", "page_count", "since_ms"];
    return Object.fromEntries(keys.filter(key => Object.hasOwn(input, key)).map(key => [key, input[key]]));
  }

  function handleAccountDetectionFailed(message) {
    const pending = accountDetections.get(message.request_id);
    if (!pending) return;
    accountDetections.delete(message.request_id);
    clearTimeout(pending.timeout);
    log("warn", "account_detection_failed", `${providerLabel} account detection failed.`, {
      ...providerFailureDiagnostics(message),
      request_id: message.request_id,
    });
    pending.resolve({ ok: false,
      ...(["unknown", "failed", "passed"].includes(message.provider_check_outcome)
        ? { provider_check_outcome: message.provider_check_outcome } : {}),
      error: message.error ?? `${providerLabel} account ID was not found.` });
  }

  function profileField(profile, field) {
    const value = profile?.[field];
    return typeof value === "string" && value.trim() ? value.trim() : "";
  }

  function mergeConversationProfiles(...profiles) {
    const id = profiles.map((profile) => profileField(profile, "id")).find(Boolean) ?? "";
    if (!id) return null;
    const providerAccountId = profiles.map((profile) => profileField(profile, "provider_account_id")).find(Boolean);
    const displayName = profiles.map((profile) => profileField(profile, "display_name")).find(Boolean);
    const avatarUrl = profiles
      .map((profile) => profileField(profile, "avatar_url"))
      .find((value) => value.startsWith("https://"));
    return {
      id,
      ...(providerAccountId ? { provider_account_id: providerAccountId } : {}),
      ...(displayName ? { display_name: displayName } : {}),
      ...(avatarUrl ? { avatar_url: avatarUrl } : {}),
    };
  }

  function rememberRoute(key, accountId, route) {
    const previous = routingByConversation.get(key);
    if (previous && Date.parse(route.observed_at) < Date.parse(previous.observed_at)) return false;
    if (previous?.observed_at !== route.observed_at
      || Object.keys(route.fields).some(field => route.fields[field] !== previous.fields[field])) {
      routingByConversation.set(key, { ...route, fields: { ...previous?.fields, ...route.fields } });
      submittedRoutes.delete(key);
    }
    if (providerAdapter.id !== "shopee" || !route.fields.to_id || accountId !== currentProviderAccountId) return false;
    const now = performance.now();
    if (now < (submittedRoutes.get(key)?.until ?? 0)) return false;
    submittedRoutes.set(key, { route, until: now + ROUTE_RECHECK_MS });
    if (submittedRoutes.size > 1_000) submittedRoutes.delete(submittedRoutes.keys().next().value);
    return true;
  }

  function handleProfilesDetected(message) {
    const discovered = [];
    for (const profile of message.profiles ?? []) {
      const conversationId = String(profile?.conversation_id ?? "").trim();
      const id = String(profile?.id ?? "").trim();
      if (!conversationId || !id) continue;
      const normalizedProfile = {
        id,
        ...(typeof profile.provider_account_id === "string" && profile.provider_account_id.trim()
          ? { provider_account_id: profile.provider_account_id.trim() }
          : {}),
        ...(typeof profile.display_name === "string" && profile.display_name.trim()
          ? { display_name: profile.display_name.trim() }
          : {}),
        ...(typeof profile.avatar_url === "string" && profile.avatar_url.startsWith("https://")
          ? { avatar_url: profile.avatar_url }
          : {})
      };
      const key = JSON.stringify([normalizedProfile.provider_account_id ?? "", conversationId]);
      const cached = profilesByConversation.get(key);
      const previous = cached?.id === id ? cached : null;
      const fields = {
        ...(!previous?.display_name && normalizedProfile.display_name ? { display_name: normalizedProfile.display_name } : {}),
        ...(!previous?.avatar_url && normalizedProfile.avatar_url ? { avatar_url: normalizedProfile.avatar_url } : {}),
      };
      if (Object.keys(fields).length) {
        profilesByConversation.set(key, { ...normalizedProfile, ...previous, ...fields });
        if (profilesByConversation.size > 1_000) profilesByConversation.delete(profilesByConversation.keys().next().value);
      }
      const route = providerAdapter.normalizeRouting?.(profile.omnichat?.routing);
      const persistRoute = route && normalizedProfile.provider_account_id
        && rememberRoute(key, normalizedProfile.provider_account_id, route);
      if (Object.keys(fields).length || persistRoute) {
        discovered.push({ ...normalizedProfile, ...fields, conversation_id: conversationId,
          ...(persistRoute ? { omnichat: { routing: route } } : {}) });
      }
    }
    for (let index = 0; index < discovered.length; index += 100) {
      const profiles = discovered.slice(index, index + 100);
      void sendRuntimeMessage({ type: "cache_profiles", provider: providerAdapter.id, profiles }).then(result => {
        if (result?.ok && result.routes_cached !== false) return;
        // A late failure must not invalidate a newer submission for the same shop.
        for (const profile of profiles) {
          if (!profile.omnichat) continue;
          const key = JSON.stringify([profile.provider_account_id, profile.conversation_id]);
          if (submittedRoutes.get(key)?.route === profile.omnichat.routing) submittedRoutes.delete(key);
        }
      });
    }
  }

  function addConversationProfile(messages) {
    return messages.map((message) => {
      const accountId = message.provider_account_id ?? message.participant?.provider_account_id
        ?? (providerAccountIds.length === 1 ? providerAccountIds[0] : "");
      const key = JSON.stringify([accountId, message.conversation_id]);
      const cached = profilesByConversation.get(key);
      const profile = message.participant?.id && cached?.id !== message.participant.id ? null : cached;
      const participant = mergeConversationProfiles(message.participant, profile);
      if (participant && profile) {
        if (profile.display_name) participant.display_name = profile.display_name;
        if (profile.avatar_url) participant.avatar_url = profile.avatar_url;
      }
      if (participant?.display_name) {
        profilesByConversation.set(key, participant);
        if (profilesByConversation.size > 1_000) profilesByConversation.delete(profilesByConversation.keys().next().value);
      }
      const observedRoute = routingByConversation.get(key);
      const messageRoute = message.omnichat?.routing;
      const routing = messageRoute && observedRoute && !observedRoute.fields.to_id
        ? { ...messageRoute, fields: { ...observedRoute.fields, ...messageRoute.fields } }
        : observedRoute ?? messageRoute;
      return {
        ...message,
        ...(routing ? { omnichat: { routing } } : {}),
        ...(accountId ? { provider_account_id: accountId } : {}),
        ...(participant ? { participant } : {}),
      };
    });
  }

  async function handleRecoveryBatch(message) {
    touchRecovery(message.request_id);
    const automaticPoll = String(message.request_id).startsWith("poll:");
    try {
      const messages = addConversationProfile(
        normalizedMessages(message.body, automaticPoll ? "poll" : "history_recovery")
      ).map((item) => ({
        ...item,
        ...(item.provider_account_id || !message.provider_account_id
          ? {}
          : { provider_account_id: message.provider_account_id }),
      }));
      if (!automaticPoll) handleRecoveryPhase({ request_id: recoveryIdFrom(message.request_id),
        provider_account_id: message.provider_account_id, phase: "saving_messages" });
      const result = await sendRuntimeMessage({
        type: "queue_messages",
        messages,
        flush: automaticPoll,
        recovery_page: !automaticPoll,
        provider: providerAdapter.id,
        provider_account_id: message.provider_account_id,
      });
      post({
        type: "recovery_ack_v3",
        request_id: message.request_id,
        ok: Boolean(result?.ok),
        parsed: messages.length,
        queued: result?.queued ?? 0,
        latest_cursor: result?.latest_cursor ?? null,
        ...(result?.ok ? {} : { error: result?.error ?? "Could not persist recovered messages." })
      });
      log(result?.ok ? "debug" : "error", "recovery_batch_processed", result?.ok
        ? "Recovered message page processed."
        : result?.error ?? "Recovered message page failed.", {
        request_id: message.request_id,
        provider_account_id: message.provider_account_id,
        parsed: messages.length,
        queued: Number(result?.queued) || 0,
      });
    } catch (error) {
      log("error", "recovery_batch_failed", error instanceof Error ? error.message : String(error), {
        request_id: message.request_id,
        provider_account_id: message.provider_account_id,
        ...errorDetails(error),
      });
      post({ type: "recovery_ack_v3", request_id: message.request_id, ok: false, error: String(error) });
    }
  }

  async function handleHistoryWindow(message) {
    touchRecovery(message.request_id);
    try {
      const result = await sendRuntimeMessage({
        type: "record_history_window",
        request_id: message.request_id,
        provider: providerAdapter.id,
        provider_account_id: message.provider_account_id,
        history_days: message.history_days,
      });
      post({
        type: "recovery_ack_v3",
        request_id: message.request_id,
        ok: Boolean(result?.ok),
        ...(result?.ok ? {} : { error: result?.error ?? "Could not save history window." }),
      });
      if (result?.ok) {
        log("info", "history_window_completed", "Configured history window was loaded.", {
          provider_account_id: message.provider_account_id,
          history_days: message.history_days,
        });
      }
    } catch (error) {
      logAsyncError("history_window", error, {
        provider_account_id: message.provider_account_id,
      });
      post({ type: "recovery_ack_v3", request_id: message.request_id, ok: false, error: String(error) });
    }
  }

  async function handleHistoryBackfill(message) {
    touchRecovery(message.request_id);
    try {
      const result = await sendRuntimeMessage({
        type: "record_history_backfill",
        request_id: message.request_id,
        provider: providerAdapter.id,
        provider_account_id: message.provider_account_id,
        conversation_id: message.conversation_id,
        history_days: message.history_days,
      });
      post({
        type: "recovery_ack_v3",
        request_id: message.request_id,
        ok: Boolean(result?.ok),
        ...(result?.ok ? {} : { error: result?.error ?? "Could not save history backfill." }),
      });
      if (result?.ok) {
        log("info", "history_backfill_completed", "Configured conversation history was loaded.", {
          provider_account_id: message.provider_account_id,
          conversation_id: message.conversation_id,
          history_days: message.history_days,
        });
      }
    } catch (error) {
      logAsyncError("history_backfill", error, {
        provider_account_id: message.provider_account_id,
        conversation_id: message.conversation_id,
      });
      post({ type: "recovery_ack_v3", request_id: message.request_id, ok: false, error: String(error) });
    }
  }

  async function handleRecoveryCheckpoint(message) {
    try {
      const result = await sendRuntimeMessage({
        type: "get_sync_state",
        request_id: message.request_id,
        retry_access: [...recoveries].some(([id, pending]) => pending.retryAccess && String(message.request_id).startsWith(`${id}:`)),
        provider: providerAdapter.id,
        provider_account_id: message.provider_account_id,
      });
      post({ type: "recovery_ack_v3", request_id: message.request_id,
        ok: Boolean(result?.ok) && result.polling_allowed !== false,
        ...(result?.polling_allowed === false ? {
          reason_code: result.reason_code ?? "polling_owned_elsewhere",
          error: result.reason_code === "provider_access_denied" ? "LINE OA chat access denied. Click Sync to retry." : "Polling is active in another tab.",
        } : {}), checkpoint: result?.checkpoint,
        ...(result?.ok ? {} : { error: result?.error ?? "Could not load sync checkpoint." }) });
    } catch (error) {
      post({ type: "recovery_ack_v3", request_id: message.request_id, ok: false, error: String(error) });
    }
  }

  async function handleRecoveryScanComplete(message) {
    touchRecovery(message.request_id);
    try {
      const result = await sendRuntimeMessage({ type: "complete_scan", request_id: message.request_id,
        provider: providerAdapter.id, provider_account_id: message.provider_account_id, watermark: message.watermark });
      post({ type: "recovery_ack_v3", request_id: message.request_id, ok: Boolean(result?.ok),
        ...(result?.ok ? {} : { error: result?.error ?? "Could not save recovery checkpoint." }) });
    } catch (error) {
      post({ type: "recovery_ack_v3", request_id: message.request_id, ok: false, error: String(error) });
    }
  }

  async function handleRecoveryCursor(message) {
    touchRecovery(message.request_id);
    try {
      const result = await sendRuntimeMessage({
        type: "advance_scan_cursor",
        request_id: message.request_id,
        provider: providerAdapter.id,
        provider_account_id: message.provider_account_id,
        conversation_id: message.conversation_id,
        cursor: message.cursor,
      });
      post({
        type: "recovery_ack_v3",
        request_id: message.request_id,
        ok: Boolean(result?.ok),
        ...(result?.ok ? {} : { error: result?.error ?? "Could not save sync cursor." }),
      });
    } catch (error) {
      logAsyncError("recovery_cursor", error, {
        provider_account_id: message.provider_account_id,
        conversation_id: message.conversation_id,
      });
      post({ type: "recovery_ack_v3", request_id: message.request_id, ok: false, error: String(error) });
    }
  }

  async function handleBootstrapSelection(message) {
    touchRecovery(message.request_id);
    try {
      const result = await sendRuntimeMessage({
        type: "save_bootstrap",
        request_id: message.request_id,
        provider: providerAdapter.id,
        provider_account_id: message.provider_account_id,
        conversations: message.conversations,
        started_at: message.started_at,
      });
      post({
        type: "recovery_ack_v3",
        request_id: message.request_id,
        ok: Boolean(result?.ok),
        ...(result?.ok ? {} : { error: result?.error ?? "Could not save bootstrap state." }),
      });
    } catch (error) {
      logAsyncError("recovery_bootstrap", error, {
        provider_account_id: message.provider_account_id,
      });
      post({ type: "recovery_ack_v3", request_id: message.request_id, ok: false, error: String(error) });
    }
  }

  function handleRecoveryPhase(message) {
    touchRecovery(message.request_id);
    void sendRuntimeMessage({
      type: "sync_phase",
      provider: providerAdapter.id,
      provider_account_id: message.provider_account_id,
      request_id: message.request_id,
      phase: message.phase,
      conversation_pages: message.conversation_pages,
      conversation_id: message.conversation_id,
      completed_conversations: message.completed_conversations,
      total_conversations: message.total_conversations,
    }, (error) => logAsyncError("sync_phase", error, {
      provider_account_id: message.provider_account_id,
    }));
  }

  function handleRecoveryProgress(message) {
    touchRecovery(message.request_id);
    void sendRuntimeMessage({
      type: "sync_progress",
      provider: providerAdapter.id,
      provider_account_id: message.provider_account_id,
      request_id: message.request_id,
      completed_conversations: message.completed_conversations,
      total_conversations: message.total_conversations,
      conversation_pages: message.conversation_pages,
    }, (error) => logAsyncError("sync_progress", error, {
      provider_account_id: message.provider_account_id,
    }));
  }

  function readinessKey(now) {
    let polls = lastSuccessfulPollAtByAccount;
    if (providerAdapter.id === "shopee" && providerSurface === "seller-centre") {
      // Match the worker’s 60-second freshness window. Keep actual timestamps for probes.
      const age = now - Date.parse(polls[currentProviderAccountId]);
      polls = [age >= 0 && age < 60_000, providerChatOpen, providerCheckOutcome, providerCapabilities.message_recovery];
    }
    return JSON.stringify([currentProviderAccountId, accountAccessVerified, accessibleAccountIds,
      accessDeniedAccountIds, providerSurfaceReady, Boolean(sendVerifiedAt), realtimeConnected, polls]);
  }

  function requestResumeSync(reason = "provider_ready") {
    if (!isBridgeActive()) return;
    const requestedAccountId = currentProviderAccountId;
    clearTimeout(resumeSyncTimer);
    resumeSyncTimer = setTimeout(() => {
      if (!isBridgeActive()) return;
      if (reason === "poll_resumed" && (requestedAccountId !== currentProviderAccountId
        || providerSurface !== "seller-centre" || providerChatOpen === false)) return;
      void sendRuntimeMessage({ type: "resume_sync", provider: providerAdapter.id, reason }, (error) => {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("Extension context invalidated") || message.includes("Receiving end does not exist")) return;
        log("warn", "resume_failed", message);
      });
    }, 500);
  }

  async function handleRealtimeEvent(body, captureMethod = "realtime_socket") {
    const immediate = [];
    const held = [];
    for (const message of addConversationProfile(normalizedMessages(body, captureMethod))) {
      const accountId = message.provider_account_id ?? message.participant?.provider_account_id
        ?? currentProviderAccountId ?? (providerAccountIds.length === 1 ? providerAccountIds[0] : "unverified");
      const captureKey = [providerAdapter.id, accountId, message.conversation_id, message.id];
      const outbound = providerAdapter.id === "shopee" && accountId !== "unverified"
        && (message.sender_account_id === accountId || message.sender_id === accountId)
        && message.recipient_account_id !== accountId && message.recipient_id !== accountId;
      const shopeeKey = outbound ? JSON.stringify(captureKey.slice(1)) : null;
      const tag = message.client_message_id?.startsWith("omc_") ? message.client_message_id : null;
      if (shopeeKey && tag) releaseShopeeEcho(shopeeKey, tag);

      const apiSend = findPendingApiSend(message);
      if (apiSend) {
        apiSend.pending.echo = message;
        finishPendingApiSend(apiSend.requestId, apiSend.pending);
      }
      if (realtimeMessageKeys.has(...captureKey) || queueingShopeeEchoes.has(shopeeKey)) continue;
      if (shopeeKey) {
        queueingShopeeEchoes.add(shopeeKey);
        const correlation = tag ? null : shopeeEchoCorrelation(message, accountId, shopeeKey);
        if (typeof correlation === "string") {
          immediate.push({ message: { ...message, client_message_id: correlation }, captureKey, shopeeKey });
          continue;
        }
        if (correlation) {
          held.push(correlation.then(clientMessageId => queueRealtimeMessages([{
            message: clientMessageId ? { ...message, client_message_id: clientMessageId } : message,
            captureKey,
            shopeeKey,
          }])));
          continue;
        }
      }

      const key = outboundKey(message.conversation_id, message.text ?? "");
      const pending = pendingOutbound.get(key);
      if (pending) {
        if (pending.timeout) clearTimeout(pending.timeout);
        pendingOutbound.delete(key);
        immediate.push({
          message: { ...message, command_id: pending.commandId, client_message_id: message.client_message_id ?? pending.clientMessageId },
          captureKey,
          shopeeKey,
        });
      } else immediate.push({ message, captureKey, shopeeKey });
    }
    await Promise.all([queueRealtimeMessages(immediate), ...held]);
  }

  async function queueRealtimeMessages(entries) {
    if (!entries.length || !isBridgeActive()) return;
    const messages = entries.map(({ message }) => message);
    let result;
    try {
      result = await sendRuntimeMessage({ type: "queue_messages", messages, flush: true });
      if (result?.ok) {
        for (const { captureKey } of entries) realtimeMessageKeys.add(...captureKey);
      }
    } finally {
      for (const { shopeeKey } of entries) queueingShopeeEchoes.delete(shopeeKey);
    }
    log(result?.ok ? "info" : "error", "realtime_processed", result?.ok
      ? "Realtime provider event processed."
      : result?.error ?? "Realtime provider event failed.", {
      parsed: messages.length,
      queued: Number(result?.queued) || 0,
    });
    if (document.documentElement) {
      document.documentElement.dataset.omnichatRealtimeCapture = JSON.stringify({
        parsed: messages.length,
        queued: result?.queued ?? 0,
      });
    }
  }

  async function handleRecoveryComplete(message) {
    const automaticPoll = String(message.request_id).startsWith("poll:");
    if (automaticPoll && message.provider_account_id) {
      const delivery = await sendRuntimeMessage({
        type: "flush_pending",
        provider: providerAdapter.id,
        provider_account_id: message.provider_account_id,
      });
      if (!delivery?.ok) {
        log("error", "async_error", delivery?.error ?? "Automatic poll delivery flush failed.", {
          provider_account_id: message.provider_account_id,
          scope: "automatic_poll_delivery",
        });
      }
    }
    const pending = recoveries.get(message.request_id);
    if (providerAdapter.id === "line_oa" && (message.diagnostics?.http_status === 403 || (message.ok && pending?.retryAccess))) {
      await sendRuntimeMessage({ type: "account_access_denied", provider: providerAdapter.id,
        provider_account_id: message.provider_account_id, request_id: message.request_id, denied: !message.ok });
    }
    if (!message.ok) {
      const superseded = message.reason_code === "superseded";
      const recorded = await log(superseded ? "info" : "error", superseded ? "recovery_superseded" : "recovery_failed",
        superseded ? "Provider recovery superseded by reconnect." : "Provider recovery failed.", {
        ...(["superseded", "provider_timeout", "provider_rejected", "queue_ack_timeout", "invalid_conversation_list",
          "invalid_message_history", "history_not_ready", "session_changed", "persistence_failed", "recovery_failed"].includes(message.reason_code)
          ? { reason_code: message.reason_code } : {}),
        conversations_checked: message.conversations_checked,
        duration_ms: message.duration_ms,
        ...providerFailureDiagnostics(message),
        ...(providerAdapter.id === "line_oa" && Number.isSafeInteger(message.diagnostics?.consecutive_failures)
          && message.diagnostics.consecutive_failures > 0 && [10000, 30000, 60000, 120000, 300000].includes(message.diagnostics.retry_after_ms)
          ? { consecutive_failures: message.diagnostics.consecutive_failures, retry_after_ms: message.diagnostics.retry_after_ms } : {}),
        request_id: message.request_id,
        provider_account_id: message.provider_account_id,
      });
      if (pending) {
        recoveries.delete(message.request_id);
        pending.resolve({ ...message, recovery_diagnostic_recorded: !superseded && recorded?.ok === true });
      }
      return;
    }
    const result = {
      ok: true,
      recovered: message.recovered ?? 0,
      queued: message.queued ?? 0,
      watermark: message.watermark ?? null,
      ...(message.metadata ? { metadata: message.metadata } : {}),
    };
    if (document.documentElement) {
      document.documentElement.dataset.omnichatRecovery = JSON.stringify({
        recovered: result.recovered,
        queued: result.queued,
      });
    }
    if (pending) {
      recoveries.delete(message.request_id);
      pending.resolve(result);
    }
    log(automaticPoll ? "debug" : "info", "recovery_completed", "Provider recovery completed.", {
      request_id: message.request_id,
      conversations_checked: message.conversations_checked,
      duration_ms: message.duration_ms,
      provider_account_id: message.provider_account_id,
      recovered: result.recovered,
      queued: result.queued,
    });
  }

  function setComposerText(composer, text) {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    if (!setter) throw new Error(`${providerLabel} message composer is unavailable.`);
    setter.call(composer, text);
    composer.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
  }

  // WIP alternative only. This requires the target conversation to be open and is never used.
  async function sendTextByUiClick_WIP(message) {
    const requestId = typeof message?.request_id === "string" ? message.request_id : "";
    const conversationId = typeof message?.conversation_id === "string" ? message.conversation_id : "";
    const text = typeof message?.text === "string" ? message.text.trim() : "";
    if (!requestId || !conversationId || !text || text.length > MAX_REPLY_TEXT_LENGTH) {
      return { ok: false, error: "Reply text is invalid." };
    }
    if (activeConversationId !== conversationId) {
      return { ok: false, error: `Open the matching ${providerLabel} conversation before replying.` };
    }

    const composer = document.querySelector("textarea[placeholder]");
    const sendControl = composer?.parentElement?.querySelector("i");
    if (!(composer instanceof HTMLTextAreaElement) || !(sendControl instanceof HTMLElement)) {
      return { ok: false, error: `Open the ${providerLabel} conversation before replying.` };
    }

    if (typeof message.client_message_id === "string" && message.client_message_id) {
      trackOutbound(conversationId, text, requestId, message.client_message_id);
    }
    setComposerText(composer, text);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    sendControl.click();
    return { ok: true };
  }

  async function sendViaApi(message) {
    const requestId = typeof message?.request_id === "string" ? message.request_id : "";
    const conversationId = typeof message?.conversation_id === "string" ? message.conversation_id : "";
    const commandType = typeof message?.command_type === "string" ? message.command_type : "";
    const text = typeof message?.text === "string" ? message.text.trim() : "";
    const clientMessageId = typeof message?.client_message_id === "string" && message.client_message_id
      ? message.client_message_id
      : requestId;
    if (!requestId || !conversationId || !clientMessageId) {
      return { ok: false, error: "Reply command is invalid." };
    }
    if (commandType === "send_text" && (!text || text.length > MAX_REPLY_TEXT_LENGTH)) {
      return { ok: false, error: "Reply text is invalid." };
    }
    if (commandType === "send_product") {
      const providerProductId = String(message?.provider_product_id ?? "").trim();
      const productName = String(message?.product_name ?? "").trim();
      if (!/^\d+$/.test(providerProductId) || !productName) {
        return { ok: false, error: `${providerLabel} product is invalid.` };
      }
    }
    if (commandType === "send_sticker") {
      const packageId = typeof message?.package_id === "string" ? message.package_id.trim() : "";
      const stickerId = typeof message?.sticker_id === "string" ? message.sticker_id.trim() : "";
      if (!packageId || !stickerId) return { ok: false, error: "Reply sticker is invalid." };
    }
    let imagePayload = {};
    if (["send_image", "send_video", "send_file"].includes(commandType)) {
      const imageBase64 = typeof (message?.image_base64 ?? message?.media_base64) === "string" ? (message.image_base64 ?? message.media_base64) : "";
      const imageType = typeof (message?.image_type ?? message?.media_type) === "string" ? (message.image_type ?? message.media_type) : "";
      if (!imageBase64 || (commandType === "send_image" && !imageType.startsWith("image/"))) return { ok: false, error: "Reply image is invalid." };
      let binary;
      try { binary = atob(imageBase64); } catch { return { ok: false, error: "Reply image is invalid." }; }
      const imageBytes = Uint8Array.from(binary, (character) => character.charCodeAt(0)).buffer;
      if (!imageBytes.byteLength || imageBytes.byteLength > (commandType === "send_video" && providerAdapter.id === "shopee" ? 5 * 1024 * 1024 : providerAdapter.id === "line_oa" ? (commandType === "send_image" ? 20 : 32) * 1024 * 1024 : MAX_REPLY_IMAGE_BYTES)) {
        return { ok: false, error: providerAdapter.id === "shopee" && commandType === "send_video" ? "Shopee video must be 5 MB or smaller." : providerAdapter.id === "line_oa" ? `Reply attachment must be ${commandType === "send_image" ? 20 : 32} MB or smaller.` : "Reply image must be 10 MB or smaller." };
      }
      imagePayload = commandType === "send_image"
        ? { image_bytes: imageBytes, image_type: imageType }
        : { media_bytes: imageBytes, media_type: imageType };
    }
    if (!providerAdapter.supportsSend(commandType)) {
      return { ok: false, error: `Unsupported ${providerLabel} reply command.` };
    }
    if (Number.isFinite(message.deadline_at_ms) && message.deadline_at_ms <= Date.now()) {
      return Promise.resolve({ ok: false, error: "Reply deadline expired before sending." });
    }
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        const pending = pendingApiSends.get(requestId);
        if (!pending) return;
        pendingApiSends.delete(requestId);
        settleShopeeSend(pending);
        if (pending.echo?.id) {
          resolve({ ok: true, provider_message_id: pending.echo.id });
          return;
        }
        resolve({ ok: false, uncertain: true, error: `${providerLabel} API reply timed out.`,
          diagnostics: { diagnostic_version: 1, provider: providerAdapter.id, operation: "send",
            command_type: commandType, delivery_uncertain: true, failure_kind: "transport_failure" } });
      }, Math.max(1, Math.min(30_000, (message.deadline_at_ms ?? Date.now() + 30_000) - Date.now())));
      pendingApiSends.set(requestId, {
        resolve,
        timeout,
        conversationId,
        clientMessageId,
        accountId: typeof message.provider_account_id === "string" ? message.provider_account_id : null,
        commandType,
        echo: null,
        result: null,
        providerIdTimeout: null,
      });
      const { image_base64, media_base64, ...pageCommand } = message;
      post({
        type: "send_api_v3",
        ...pageCommand,
        ...imagePayload,
        provider: providerAdapter.id,
        request_id: requestId,
        conversation_id: conversationId,
        command_type: commandType,
        client_message_id: clientMessageId,
      });
    });
  }

  function handleApiSendResult(message) {
    const pending = pendingApiSends.get(message.request_id);
    if (!pending) return;
    pending.result = message;
    finishPendingApiSend(message.request_id, pending);
  }

  const onPageMessage = (event) => {
    if (!isBridgeActive()) return;
    if (event.source !== window || event.origin !== window.location.origin || event.data?.source !== SOURCE) return;
    if (event.data.type === "realtime_event") {
      void observeAsync("realtime_event", () => handleRealtimeEvent(event.data.body, event.data.capture_method));
    } else if (event.data.type === "accounts_detected" || event.data.type === "account_detected") {
      void observeAsync("accounts_detected", () => handleAccountsDetected(event.data));
    } else if (event.data.type === "account_detection_failed") {
      handleAccountDetectionFailed(event.data);
    } else if (event.data.type === "profiles_detected") {
      handleProfilesDetected(event.data);
    } else if (event.data.type === "active_conversation") {
      activeConversationId = typeof event.data.conversation_id === "string" ? event.data.conversation_id : null;
    } else if (event.data.type === "socket_connected") {
      realtimeConnected = true;
      lastRealtimeConnectedAt = new Date().toISOString();
      log("info", "socket_observed", `${providerLabel} realtime socket detected.`);
      requestResumeSync("provider_reconnected");
    } else if (event.data.type === "provider_status") {
      if (providerAdapter.id === "shopee" && event.data.request_id
        && event.data.request_id !== providerStatusRequest?.requestId) return;
      const now = Date.now();
      const previousReadinessState = readinessKey(now);
      const wasSurfaceReady = providerSurfaceReady;
      sendVerifiedAt = typeof event.data.send_verified_at === "string" ? event.data.send_verified_at : null;
      providerCheckOutcome = ["unknown", "failed", "passed"].includes(event.data.provider_check_outcome)
        ? event.data.provider_check_outcome : null;
      if (providerAdapter.id === "line_oa") {
        accountAccessVerified = event.data.account_access_verified === true;
        const deniedIds = Array.isArray(event.data.access_denied_account_ids)
          ? event.data.access_denied_account_ids.filter(id => typeof id === "string") : [];
        for (const id of deniedIds.filter(id => !accessDeniedAccountIds.includes(id))) {
          void observeAsync("account_access_denied", () => sendRuntimeMessage({
            type: "account_access_denied", provider: providerAdapter.id, provider_account_id: id, denied: true,
          }));
        }
        accessDeniedAccountIds = deniedIds;
        accessibleAccountIds = Array.isArray(event.data.accessible_account_ids)
          ? event.data.accessible_account_ids.filter((id) => typeof id === "string") : [];
        providerAccountIds = accountAccessVerified ? [...accessibleAccountIds] : [];
      }
      if (providerAdapter.id === "shopee") {
        const nextAccountId = event.data.current_provider_account_id ?? null;
        if (nextAccountId !== currentProviderAccountId) {
          realtimeMessageKeys.clear(providerAdapter.id);
          submittedRoutes.clear();
        }
        currentProviderAccountId = nextAccountId;
      }
      providerSurface = typeof event.data.surface === "string" ? event.data.surface : providerSurface;
      providerSurfaceReady = event.data.surface_ready === true;
      providerReadinessDetails = Object.fromEntries(["list_ready", "history_ready", "sender_available"]
        .map(key => [key, typeof event.data[key] === "boolean" ? event.data[key] : null]));
      providerCapabilities = event.data.capabilities && typeof event.data.capabilities === "object"
        ? { ...event.data.capabilities }
        : providerCapabilities;
      providerRealtimeTransport = typeof event.data.realtime_transport === "string"
        ? event.data.realtime_transport
        : providerRealtimeTransport;
      providerChatOpen = typeof event.data.chat_open === "boolean"
        ? event.data.chat_open
        : providerChatOpen;
      providerPollingActive = event.data.provider_polling_active === true;
      providerPollingAccountIds = Array.isArray(event.data.provider_polling_account_ids)
        ? event.data.provider_polling_account_ids.filter((id) => typeof id === "string")
        : [];
      providerPollingRequestId = typeof event.data.provider_polling_request_id === "string"
        ? event.data.provider_polling_request_id : null;
      providerPollingAccountId = typeof event.data.provider_polling_account_id === "string"
        ? event.data.provider_polling_account_id : null;
      lastProviderCheckAt = typeof event.data.last_provider_check_at === "string"
        ? event.data.last_provider_check_at
        : lastProviderCheckAt;
      lastSuccessfulPollAtByAccount = event.data.last_successful_poll_at_by_account
        && typeof event.data.last_successful_poll_at_by_account === "object"
        && !Array.isArray(event.data.last_successful_poll_at_by_account)
        ? Object.fromEntries(Object.entries(event.data.last_successful_poll_at_by_account)
          .filter(([id, at]) => typeof id === "string" && typeof at === "string"))
        : {};
      realtimeConnected = event.data.realtime_connected === true;
      if (realtimeConnected) {
        lastRealtimeConnectedAt = event.data.connected_at ?? lastRealtimeConnectedAt ?? new Date().toISOString();
      }
      if (readinessKey(now) !== previousReadinessState) void sendRuntimeMessage({
        type: "send_readiness_changed", provider: providerAdapter.id,
      }).catch(() => {});
      // Missing probe evidence must not look like a logout/reconnect cycle.
      const sessionIdentity = providerCheckOutcome === "unknown" ? null
        : providerAdapter.id === "shopee"
          ? currentProviderAccountId || (providerCheckOutcome === "failed" ? "" : null)
          : accountAccessVerified ? [...accessibleAccountIds].sort().join("\n")
            : providerCheckOutcome === "failed" ? "" : null;
      if (sessionIdentity !== null) {
        const previousIdentity = recoverySessionIdentity;
        const changed = sessionIdentity !== previousIdentity
          && (previousIdentity !== null || sessionIdentity !== "");
        recoverySessionIdentity = sessionIdentity;
        // First verification can finish while manual recovery is starting. It
        // must join that work, not invalidate it as an account replacement.
        if (changed) requestResumeSync(previousIdentity === null ? "provider_ready" : "session_changed");
      }
      if (providerSurface === "seller-centre" && !automaticSellerCentreLandingStartupChecked) {
        automaticSellerCentreLandingStartupChecked = true;
        startAutomaticSellerCentreLandingSync();
      }
      if (
        providerSurface === "seller-centre"
        && providerSurfaceReady
        && providerChatOpen === true
        && !wasSurfaceReady
        && !automaticSellerCentreLandingStarted
      ) {
        requestResumeSync();
      }
      if (providerAdapter.id === "shopee" && event.data.request_id === providerStatusRequest?.requestId
        && providerStatusRequest) {
        const pending = providerStatusRequest;
        providerStatusRequest = null;
        clearTimeout(pending.timeout);
        const snapshot = providerStatusSnapshot();
        recordStatusProbe(snapshot, pending.startedAt);
        pending.resolve(snapshot);
      }
    } else if (event.data.type === "seller_centre_poll_resumed") {
      if (providerAdapter.id === "shopee" && providerSurface === "seller-centre"
        && currentProviderAccountId && event.data.provider_account_id === currentProviderAccountId) {
        requestResumeSync("poll_resumed");
      }
    } else if (event.data.type === "seller_centre_chat_opened") {
      requestResumeSync();
    } else if (event.data.type === "diagnostic_log") {
      log(
        event.data.level,
        event.data.event,
        event.data.message,
        event.data.details,
      );
    } else if (event.data.type === "recovery_activity") {
      touchRecovery(event.data.request_id);
    } else if (event.data.type === "recovery_batch") {
      void observeAsync("recovery_batch", () => handleRecoveryBatch(event.data));
    } else if (event.data.type === "history_window") {
      void observeAsync("history_window", () => handleHistoryWindow(event.data));
    } else if (event.data.type === "history_backfill") {
      void observeAsync("history_backfill", () => handleHistoryBackfill(event.data));
    } else if (event.data.type === "recovery_checkpoint") {
      void observeAsync("recovery_checkpoint", () => handleRecoveryCheckpoint(event.data));
    } else if (event.data.type === "recovery_scan_complete") {
      void observeAsync("recovery_scan_complete", () => handleRecoveryScanComplete(event.data));
    } else if (event.data.type === "recovery_cursor") {
      void observeAsync("recovery_cursor", () => handleRecoveryCursor(event.data));
    } else if (event.data.type === "recovery_bootstrap") {
      void observeAsync("recovery_bootstrap", () => handleBootstrapSelection(event.data));
    } else if (event.data.type === "recovery_progress") {
      handleRecoveryProgress(event.data);
    } else if (event.data.type === "recovery_phase") {
      handleRecoveryPhase(event.data);
    } else if (event.data.type === "sync_plan") {
      touchRecovery(event.data.request_id);
      void sendRuntimeMessage({
        type: "record_sync_plan",
        provider: providerAdapter.id,
        provider_account_id: event.data.provider_account_id,
        mode: event.data.mode,
        checkpoint: event.data.checkpoint,
        conversations: event.data.conversations,
      }, (error) => logAsyncError("sync_plan", error, {
        provider_account_id: event.data.provider_account_id,
      }));
    } else if (event.data.type === "recovery_complete") {
      void observeAsync("recovery_complete", () => handleRecoveryComplete(event.data));
    } else if (event.data.type === "api_send_result") {
      handleApiSendResult(event.data);
    } else if (event.data.type === "prepare_provider_result") {
      const pending = pendingProviderPreparations.get(event.data.request_id);
      if (!pending) return;
      pendingProviderPreparations.delete(event.data.request_id);
      clearTimeout(pending.timeout);
      pending.resolve(event.data);
    }
  };

  // Report only a boolean. Never send draft contents to the service worker.
  function safeToReloadChat() {
    if (!document.querySelectorAll) return false;
    for (const panel of document.querySelectorAll("iframe, [role=dialog]")) {
      if (panel.getClientRects().length) return false;
    }
    for (const field of document.querySelectorAll('textarea, input:not([type=hidden]), [contenteditable]:not([contenteditable=false]), [role=textbox]')) {
      if (field.contains(document.activeElement) || field.files?.length) return false;
      if (field.type === "search" || field.closest('[role="search"], [role="searchbox"]')) continue;
      if (field.tagName === "INPUT" && !["text", "file"].includes(field.type)) continue;
      if (field.value || field.textContent?.trim() || field.querySelector("img, video, audio")) return false;
    }
    return true;
  }

  function providerStatusSnapshot() {
    return {
      ok: true,
      surface: providerSurface,
      provider_account_ids: providerAccountIds,
      accessible_account_ids: [...accessibleAccountIds],
      access_denied_account_ids: [...accessDeniedAccountIds],
      account_access_verified: accountAccessVerified,
      ...(providerCheckOutcome ? { provider_check_outcome: providerCheckOutcome } : {}),
      current_provider_account_id: currentProviderAccountId,
      surface_ready: providerSurfaceReady,
      send_verified_at: sendVerifiedAt,
      ...providerReadinessDetails,
      ...(providerAdapter.id === "shopee"
        ? { safe_to_reload: safeToReloadChat() } : {}),
      capabilities: { ...providerCapabilities },
      realtime_transport: providerRealtimeTransport,
      chat_open: providerChatOpen,
      realtime_connected: realtimeConnected,
      provider_polling_active: providerPollingActive,
      provider_polling_account_ids: [...providerPollingAccountIds],
      provider_polling_request_id: providerPollingRequestId,
      provider_polling_account_id: providerPollingAccountId,
      last_realtime_connected_at: lastRealtimeConnectedAt,
      last_provider_check_at: lastProviderCheckAt,
      last_successful_poll_at_by_account: { ...lastSuccessfulPollAtByAccount },
      page_visible: document.visibilityState === "visible",
    };
  }

  // Timing is diagnostic only: never extends a probe or changes eligibility.
  function recordStatusProbe(status, startedAt) {
    const now = performance.now();
    if (statusDiagnosticAccount !== currentProviderAccountId) {
      if (statusDiagnosticAccount !== null) firstUnreadyAt = null;
      statusDiagnosticAccount = currentProviderAccountId;
      statusDiagnosticKey = null;
    }
    const responded = status?.ok === true;
    const prerequisitesReady = responded && Boolean(currentProviderAccountId)
      && status.surface_ready === true;
    const details = {
      outcome: responded ? "response_received" : "response_timeout",
      prerequisites_ready: prerequisitesReady,
      surface: responded ? status.surface : providerSurface,
      ...(responded ? {
        account_verified: Boolean(currentProviderAccountId),
        ...providerReadinessDetails,
        surface_ready: status.surface_ready === true,
        history_capable: status.capabilities?.message_recovery === true,
        realtime_connected: status.realtime_connected === true,
      } : {}),
    };
    const key = JSON.stringify(details);
    if (!prerequisitesReady && firstUnreadyAt === null) firstUnreadyAt = startedAt;
    if (key !== statusDiagnosticKey) {
      statusDiagnosticKey = key;
      log(responded ? "info" : "warn", "status_probe", "Provider readiness probe outcome changed.", {
        ...details, provider_account_id: currentProviderAccountId,
        duration_ms: Math.max(0, Math.round(now - startedAt)), timeout_ms: 1500,
        bridge_generation: bridgeGeneration,
        ...(prerequisitesReady && firstUnreadyAt !== null
          ? { unready_duration_ms: Math.max(0, Math.round(now - firstUnreadyAt)) } : {}),
      });
    }
    if (prerequisitesReady) firstUnreadyAt = null;
  }

  function requestFreshProviderStatus() {
    if (providerStatusRequest) return providerStatusRequest.promise;
    const requestId = crypto.randomUUID();
    const startedAt = performance.now();
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    const timeout = setTimeout(() => {
      if (providerStatusRequest?.requestId !== requestId) return;
      providerStatusRequest = null;
      recordStatusProbe(null, startedAt);
      resolve({ ok: false, provider_check_outcome: "unknown", error: "Provider status response timed out." });
    }, 1500);
    providerStatusRequest = { requestId, promise, resolve, timeout, startedAt };
    post({ type: "check_provider_status_v3", request_id: requestId });
    return promise;
  }

  const onRuntimeMessage = (message, _sender, respond) => {
    if (!isBridgeActive()) return undefined;
    if (message?.provider && message.provider !== providerAdapter.id) {
      respond({ ok: false, error: "Provider message does not match this page." });
      return false;
    }
    if (message?.type === "ping_v3") {
      respond({ ok: true, bridge_protocol_version: BRIDGE_PROTOCOL_VERSION, bridge_source: SOURCE, recovery_watchdog_version: 1 });
      return false;
    }
    if (message?.type === "get_provider_status_v3") {
      if (providerAdapter.id === "shopee") {
        void requestFreshProviderStatus().then(respond);
        return true;
      }
      respond(providerStatusSnapshot());
      return false;
    }
    if (message?.type === "auto_open_chat_and_sync_v3") {
      automaticSellerCentreLandingStartupChecked = true;
      startAutomaticSellerCentreLandingSync();
      respond({ ok: true, scheduled: true });
      return false;
    }
    if (message?.type === "sync_now_v3") {
      respond({ ok: true, started: true, request_id: message.request_id });
      void requestRecovery(message.provider_account_id, message.bot_id, message.request_id, message.refresh_metadata === true, message.retry_access === true).then(
        result => sendRuntimeMessage({ type: "sync_complete", provider: providerAdapter.id,
          provider_account_id: message.provider_account_id, request_id: message.request_id, result }),
        error => sendRuntimeMessage({ type: "sync_complete", provider: providerAdapter.id,
          provider_account_id: message.provider_account_id, request_id: message.request_id,
          result: { ok: false, error: String(error) } }),
      );
      return false;
    }
    if (message?.type === "cancel_sync_v3") {
      respond(cancelRecovery(message.request_id, message.provider_account_id));
      return false;
    }
    if (message?.type === "detect_account_v3") {
      void requestAccountDetection().then(respond, (error) => respond({ ok: false, error: String(error) }));
      return true;
    }
    if (message?.type === "send_api_v3") {
      void sendViaApi(message).then(respond, (error) => respond({ ok: false, error: String(error) }));
      return true;
    }
    if (message?.type === "prepare_provider_v3") {
      void prepareProviderSurface(message).then(respond, (error) => respond({ ok: false, error: String(error) }));
      return true;
    }
    if (message?.type === "send_text_ui_click_wip_v3") {
      void sendTextByUiClick_WIP(message).then(respond, (error) => respond({ ok: false, error: String(error) }));
      return true;
    }
    return undefined;
  };

  const onPageShow = () => {
    if (isBridgeActive() && (!isSellerCentrePage() || providerChatOpen === true)) {
      requestResumeSync("page_initialization");
    }
  };
  window.addEventListener("message", onPageMessage);
  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  window.addEventListener("pageshow", onPageShow);

  const dispose = (reason = "Content bridge was replaced.") => {
    if (disposed) return false;
    if (heldShopeeEchoes.size) {
      const messages = [...heldShopeeEchoes.values()].map(({ message }) => message);
      void sendRuntimeMessage({ type: "queue_messages", messages, flush: true });
    }
    disposed = true;
    clearTimeout(resumeSyncTimer);
    realtimeMessageKeys.clear();
    if (providerStatusRequest) {
      clearTimeout(providerStatusRequest.timeout);
      providerStatusRequest.resolve({ ok: false, provider_check_outcome: "unknown", error: reason });
      providerStatusRequest = null;
    }
    for (const pending of recoveries.values()) {
      pending.resolve({ ok: false, error: reason });
    }
    recoveries.clear();
    for (const pending of accountDetections.values()) {
      clearTimeout(pending.timeout);
      pending.resolve({ ok: false, error: reason });
    }
    accountDetections.clear();
    for (const pending of pendingApiSends.values()) {
      clearTimeout(pending.timeout);
      if (pending.providerIdTimeout) clearTimeout(pending.providerIdTimeout);
      // Replacing listeners cannot undo a provider request already dispatched.
      // Never turn a lost confirmation into a retryable rejection.
      pending.resolve({ ok: false, uncertain: true, error: reason });
    }
    pendingApiSends.clear();
    for (const key of heldShopeeEchoes.keys()) releaseShopeeEcho(key);
    shopeeSendReceipts.clear();
    queueingShopeeEchoes.clear();
    for (const pending of pendingProviderPreparations.values()) {
      clearTimeout(pending.timeout);
      pending.resolve({ ok: false, error: reason });
    }
    pendingProviderPreparations.clear();
    for (const pending of pendingOutbound.values()) clearTimeout(pending.timeout);
    pendingOutbound.clear();
    window.removeEventListener?.("error", onWindowError);
    window.removeEventListener?.("unhandledrejection", onUnhandledRejection);
    window.removeEventListener?.("message", onPageMessage);
    window.removeEventListener?.("pageshow", onPageShow);
    try {
      globalThis.chrome?.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
    } catch {
      // Chrome invalidates this API during an extension reload; the new listener uses a new channel generation.
    }
    return true;
  };
  globalThis.__omnichatContentBridgeControl = {
    source: SOURCE,
    bridge_protocol_version: BRIDGE_PROTOCOL_VERSION,
    generation: bridgeGeneration,
    dispose,
  };

  log("info", "content_loaded", `${providerLabel} content bridge loaded.`);
  if (providerAdapter.matchesUrl(currentUrl)) {
    onPageShow();
  }
})();
