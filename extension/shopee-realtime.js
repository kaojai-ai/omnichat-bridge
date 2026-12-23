(() => {
  const SOURCE = "omnichat-realtime-bridge-v4";
  const LEGACY_BRIDGE_SOURCE = "omnichat-realtime-bridge-v2";
  const previousBridge = window.__omnichatRealtimeBridgeControl;
  if (previousBridge?.source === SOURCE && typeof previousBridge.dispose === "function") {
    previousBridge.dispose("Page bridge reattached.");
  }
  const bridgeGeneration = (Number(window.__omnichatRealtimeBridgeGeneration) || 0) + 1;
  window.__omnichatRealtimeBridgeGeneration = bridgeGeneration;
  let disposed = false;
  const isBridgeActive = () => !disposed
    && window.__omnichatRealtimeBridgeGeneration === bridgeGeneration;

  const installLegacyMessageFence = () => {
    const existing = window.__omnichatRealtimeBridgeMessageFence;
    if (
      existing?.version === 1
      && typeof existing.originalPostMessage === "function"
      && typeof existing.blockedSources?.add === "function"
    ) {
      existing.blockedSources.add(LEGACY_BRIDGE_SOURCE);
      return;
    }
    const originalPostMessage = window.postMessage;
    if (typeof originalPostMessage !== "function") return;
    const blockedSources = new Set([LEGACY_BRIDGE_SOURCE]);
    const filteredPostMessage = function omnichatBridgePostMessage(...args) {
      const message = args[0];
      if (message && typeof message === "object" && blockedSources.has(message.source)) return undefined;
      return originalPostMessage.apply(window, args);
    };
    try {
      window.postMessage = filteredPostMessage;
      window.__omnichatRealtimeBridgeMessageFence = {
        version: 1,
        originalPostMessage,
        blockedSources,
      };
    } catch {
      // Versioned bridge commands still isolate the previous page bridge if the page blocks this fence.
    }
  };
  installLegacyMessageFence();
  const LEGACY_CONVERSATIONS_PATH = "/webchat/api/v1.2/conversations";
  const LEGACY_SUBACCOUNT_CONVERSATIONS_PATH = "/webchat/api/v1.2/subaccount/serving_mode/conversations";
  const LEGACY_LOGIN_PATH = "/webchat/api/coreapi/v1.2/login";
  const SELLER_CENTRE_CONVERSATIONS_PATH = "/webchat/api/v1.2/mini/conversations";
  const SELLER_CENTRE_SYNC_PATH = "/webchat/api/v1.2/mini/user/sync";
  const SELLER_CENTRE_MESSAGE_PREFIX = "/webchat/api/v1.2/mini/conversations/";
  const SELLER_CENTRE_SEND_PATH = "/webchat/api/v1.2/mini/messages";
  const LEGACY_SEND_PATH = "/webchat/api/v1.2/messages";
  const LEGACY_IMAGE_PATH = "/webchat/api/coreapi/v1.2/images";
  const SELLER_CENTRE_IMAGE_PATH = "/webchat/api/coreapi/v1.2/mini/images";
  const SELLER_CENTRE_SURFACE = "seller-centre";
  const NEW_WEBCHAT_SURFACE = "new-webchat";
  // Standalone and Seller Centre share send semantics with surface-specific APIs.
  const STANDALONE_PROFILE = Object.freeze({
    listPaths: Object.freeze([
      LEGACY_CONVERSATIONS_PATH,
      LEGACY_SUBACCOUNT_CONVERSATIONS_PATH,
    ]),
    loginPath: LEGACY_LOGIN_PATH,
    sendPath: LEGACY_SEND_PATH,
    imagePath: LEGACY_IMAGE_PATH,
    videoPath: "/webchat/api/coreapi/v1.2/video",
    videoRegion: "sg",
    historyPath: (conversationId) => `/webchat/api/v1.2/conversations/${encodeURIComponent(conversationId)}/messages`,
    historyPathPattern: /^\/webchat\/api\/v1\.2\/conversations\/[^/]+\/messages$/,
    syncPath: null,
    sendSource: null,
  });
  const SURFACE_PROFILES = Object.freeze({
    [NEW_WEBCHAT_SURFACE]: STANDALONE_PROFILE,
    webchat: STANDALONE_PROFILE,
    [SELLER_CENTRE_SURFACE]: Object.freeze({
      listPaths: Object.freeze([
        SELLER_CENTRE_CONVERSATIONS_PATH,
        "/webchat/api/v1.2/mini/subaccount/serving_mode/conversations",
      ]),
      loginPath: "/api/v2/login/",
      sendPath: SELLER_CENTRE_SEND_PATH,
      imagePath: SELLER_CENTRE_IMAGE_PATH,
      videoPath: "/webchat/api/coreapi/v1.2/mini/video",
      // Keep the observed Thai uploader; other markets reuse standalone MMS.
      videoRegion: globalThis.OmnichatShopeeUrl.countryForUrl(window.location.href) === "TH" ? "th" : "sg",
      historyPath: (conversationId) => `${SELLER_CENTRE_MESSAGE_PREFIX}${encodeURIComponent(conversationId)}/messages`,
      historyPathPattern: /^\/webchat\/api\/v1\.2\/mini\/conversations\/[^/]+\/messages$/,
      syncPath: SELLER_CENTRE_SYNC_PATH,
      sendSource: "minichat",
    }),
  });
  const HISTORY_LIMIT = 100;
  const INITIAL_SYNC_MAX_CONVERSATIONS = 10;
  const INITIAL_SYNC_MAX_MESSAGES_PER_CONVERSATION = 25;
  const INITIAL_SYNC_LOOKBACK_MS = 24 * 60 * 60 * 1_000;
  const MIN_RECOVERY_REQUEST_INTERVAL_MS = 300;
  const SELLER_CENTRE_POLL_INTERVAL_MS = 3_000;
  const SELLER_CENTRE_POLL_WAKE_MS = 5 * SELLER_CENTRE_POLL_INTERVAL_MS;
  const SELLER_CENTRE_CATCHUP_GAP_MS = 90_000;
  const SELLER_CENTRE_RESUME_RETRY_MS = 5 * 60_000;
  const SELLER_CENTRE_CHAT_OPEN_TIMEOUT_MS = 15_000;
  const SELLER_CENTRE_CHAT_OPEN_POLL_MS = 250;
  let sellerCentreClickListener = null;
  let pageMessageListener = null;
  let observedFetch = null;
  let fetchBeforeBridge = null;
  let observedSocket = null;
  let socketListeners = null;
  let sellerCentreCapturePromise = null;
  let activeSellerCentrePoll = null;
  let wakeSellerCentrePoll = null;
  let waitingRecovery = null;
  const providerAdapter = globalThis.OmnichatProviderAdapters?.get("shopee");
  if (!providerAdapter) throw new Error("Shopee provider adapter is unavailable.");
  const currentSurface = providerAdapter.surfaceForUrl?.(window.location.href)
    ?? globalThis.OmnichatShopeeUrl?.surfaceForUrl?.(window.location.href)
    ?? NEW_WEBCHAT_SURFACE;
  const state = window.__omnichatRealtimeState ??= {
    surface: null,
    getTemplate: null,
    listTemplate: null,
    historyTemplate: null,
    nativeFetch: window.fetch.bind(window),
    recoveryInFlight: false,
    socket: null,
    accountsById: new Map(),
    profilesByConversation: new Map(),
    conversationsById: new Map(),
    sendTemplate: null,
    sendErrorsByClientMessageId: new Map(),
    activeConversationId: null,
    acknowledgements: new Map(),
    nextRecoveryRequestAt: 0,
    recoveryRequestId: null,
    recoveryAbortController: null,
    recoveryEpoch: 0,
    accountDiscoveryPromise: null,
    latestMessageIdsByConversation: new Map(),
    pendingSellerCentreMessages: new Map(),
    sellerCentreCaptureEpoch: 0,
    observedMessageKeys: globalThis.OmnichatMessageIdCache.create(),
    sellerCentreListInitialized: false,
    sellerCentrePollingStarted: false,
    sellerCentrePollingTimer: null,
    pollingConnected: false,
    pollingConnectedAt: null,
    lastProviderCheckAt: null,
    lastSuccessfulSellerCentrePollAt: null,
    sellerCentrePollOutcome: null,
    sellerCentreCaptureOutcome: null,
    pollingRefreshInFlight: false,
    sellerCentreChatOpenPromise: null,
  };
  // Keep an unfinished catch-up across bridge repairs in the same document.
  // A different surface or signed-in shop must start with a fresh clock.
  if (state.surface !== currentSurface || !state.currentAccountId
    || state.sellerCentrePollGap?.accountId !== state.currentAccountId) resetPollGap(null);
  state.surface ??= currentSurface;
  if (state.surface !== currentSurface) {
    if (state.sellerCentrePollingTimer != null) clearInterval(state.sellerCentrePollingTimer);
    state.surface = currentSurface;
    state.loginRequest = null;
    state.getTemplate = null;
    state.listTemplate = null;
    state.lookupListTemplate = null;
    state.historyTemplate = null;
    state.sendTemplate = null;
    state.senderReadTemplate = null;
    state.latestMessageIdsByConversation = new Map();
    state.pendingSellerCentreMessages = new Map();
    state.sellerCentreCaptureEpoch = (state.sellerCentreCaptureEpoch ?? 0) + 1;
    state.observedMessageKeys = globalThis.OmnichatMessageIdCache.create();
    state.sellerCentreListInitialized = false;
    state.sellerCentrePollingStarted = false;
    state.sellerCentrePollingTimer = null;
    state.pollingConnected = false;
    state.pollingConnectedAt = null;
    state.lastProviderCheckAt = null;
    state.lastSuccessfulSellerCentrePollAt = null;
    state.sellerCentrePollOutcome = null;
    state.sellerCentreCaptureOutcome = null;
    state.pollingRefreshInFlight = false;
    state.sellerCentreChatOpenPromise = null;
  }
  state.profilesByConversation ??= new Map();
  state.conversationsById ??= new Map();
  state.routesByShopConversation ??= new Map();
  state.accountsById ??= new Map();
  state.sendErrorsByClientMessageId ??= new Map();
  state.routeSessionEpoch ??= 0;
  const sessionIsCurrent = (epoch) => isBridgeActive() && state.routeSessionEpoch === epoch;
  if (!Object.hasOwn(state, "nativeFetch")) state.nativeFetch = window.fetch.bind(window);
  state.recoveryInFlight ??= false;
  state.socket ??= null;
  state.acknowledgements ??= new Map();
  state.nextRecoveryRequestAt ??= 0;
  state.recoveryRequestId ??= null;
  state.recoveryAbortController ??= null;
  state.recoveryEpoch ??= 0;
  state.accountDiscoveryPromise ??= null;
  state.latestMessageIdsByConversation ??= new Map();
  state.pendingSellerCentreMessages ??= new Map();
  state.sellerCentreCaptureEpoch ??= 0;
  // Message IDs are disposable acceleration state; never retain an old unbounded Set.
  state.observedMessageKeys = globalThis.OmnichatMessageIdCache.create();
  state.sellerCentreListInitialized ??= false;
  state.sellerCentrePollingStarted ??= false;
  state.sellerCentrePollingTimer ??= null;
  state.pollingConnected ??= false;
  state.pollingConnectedAt ??= null;
  state.lastProviderCheckAt ??= null;
  state.pollingRefreshInFlight ??= false;
  state.sellerCentreChatOpenPromise ??= null;
  if ([SOURCE, LEGACY_BRIDGE_SOURCE].includes(previousBridge?.source)) {
    if (state.sellerCentrePollingTimer != null) clearInterval(state.sellerCentrePollingTimer);
    state.sellerCentrePollingTimer = null;
    state.sellerCentrePollingStarted = false;
    state.pollingConnected = false;
    state.pollingConnectedAt = null;
    state.lastProviderCheckAt = null;
    state.lastSuccessfulSellerCentrePollAt = null;
    state.sellerCentrePollOutcome = null;
    state.sellerCentreCaptureOutcome = null;
    state.pollingRefreshInFlight = false;
    state.sellerCentreChatOpenPromise = null;
    state.socket = null;
    state.accountDiscoveryPromise = null;
  }

  const { accountsFromPayload, conversationItems } = providerAdapter;

  const post = (message) => {
    if (!isBridgeActive()) return;
    window.postMessage({ source: SOURCE, ...message }, window.location.origin);
  };
  const postLog = (level, event, message, details = {}) => post({
    type: "diagnostic_log",
    level,
    event,
    message,
    details,
  });

  const sendRequestSource = () => state.getTemplate ?? state.listTemplate ?? state.senderReadTemplate;
  let senderInitializationPromise = null;

  const sendIdentityFresh = () => Number.isFinite(state.sendVerifiedMono)
    && (globalThis.performance?.now() ?? Date.now()) - state.sendVerifiedMono < 120_000;
  const surfaceSendReady = () => {
    if (!state.currentAccountId || !sendIdentityFresh() || !(state.sendTemplate || sendRequestSource())) return false;
    if (isSellerCentreSurface()) return typeof state.nativeFetch === "function";
    return typeof window.__chat_anti_fraud__?.poster === "function";
  };

  const surfaceCapabilities = () => ({
    account_detection: Boolean(state.listTemplate),
    message_observation: isSellerCentreSurface()
      ? Boolean(state.listTemplate && state.getTemplate)
      : Boolean(state.socket),
    message_recovery: Boolean(state.listTemplate && state.getTemplate),
  });

  const publishSurfaceStatus = (requestId = null) => {
    const capabilities = surfaceCapabilities();
    const ready = surfaceSendReady();
    const chatOpen = isSellerCentreSurface()
      ? (() => {
        const launcher = sellerCentreChatLauncher();
        return launcher ? sellerCentreChatIsOpen(launcher) : null;
      })()
      : null;
    const providerCheckOutcome = isSellerCentreSurface()
      ? (!state.currentAccountId || chatOpen === false ? "failed"
        : state.sellerCentreCaptureOutcome === "failed" || state.sellerCentrePollOutcome === "failed" ? "failed"
        : state.sellerCentreCaptureOutcome === "unknown" || state.sellerCentrePollOutcome === "unknown" ? "unknown"
        : state.pollingConnected && state.sellerCentreCaptureFailed !== true ? "passed" : "failed")
      : null;
    post({
      type: "provider_status",
      ...(providerCheckOutcome ? { provider_check_outcome: providerCheckOutcome } : {}),
      ...(requestId ? { request_id: requestId } : {}),
      surface: state.surface,
      current_provider_account_id: state.currentAccountId ?? null,
      surface_ready: ready,
      send_verified_at: state.sendVerifiedAt ?? null,
      list_ready: Boolean(state.listTemplate),
      history_ready: Boolean(state.getTemplate),
      sender_available: isSellerCentreSurface() ? typeof state.nativeFetch === "function"
        : typeof window.__chat_anti_fraud__?.poster === "function",
      capabilities,
      realtime_transport: isSellerCentreSurface() ? "polling" : "socket",
      ...(isSellerCentreSurface() ? { chat_open: chatOpen } : {}),
      realtime_connected: isSellerCentreSurface()
        ? state.pollingConnected && state.sellerCentreCaptureFailed !== true
        : Boolean(state.socket?.connected ?? state.socket),
      ...(isSellerCentreSurface() && state.pollingConnected ? { connected_at: state.pollingConnectedAt ?? new Date().toISOString() } : {}),
      last_provider_check_at: state.lastProviderCheckAt,
      ...(isSellerCentreSurface() && state.currentAccountId && state.lastSuccessfulSellerCentrePollAt
        ? { last_successful_poll_at_by_account: { [state.currentAccountId]: state.lastSuccessfulSellerCentrePollAt } } : {}),
      provider_polling_active: Boolean(activeSellerCentrePoll),
      provider_polling_account_ids: activeSellerCentrePoll ? [activeSellerCentrePoll.accountId] : [],
      provider_polling_request_id: activeSellerCentrePoll?.requestId ?? null,
      provider_polling_account_id: activeSellerCentrePoll?.accountId ?? null,
    });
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
    postLog("error", "async_error", "Extension async operation failed.", {
      scope,
      ...error?.diagnostics,
      reason_code: error?.reason_code,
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
    postLog("error", "uncaught_error", "Unhandled provider error.", {
      scope: "provider",
      error_kind: "error_event",
      ...errorDetails(event?.error ?? event?.message),
    });
  };
  const onUnhandledRejection = (event) => {
    if (!isBridgeActive()) return;
    postLog("error", "uncaught_error", "Unhandled provider error.", {
      scope: "provider",
      error_kind: "unhandled_rejection",
      ...errorDetails(event?.reason),
    });
  };
  window.addEventListener("error", onWindowError);
  window.addEventListener("unhandledrejection", onUnhandledRejection);

  const pathOf = (url) => {
    try { return new URL(url, window.location.href).pathname; }
    catch { return ""; }
  };
  const surfaceProfile = () => SURFACE_PROFILES[state.surface] ?? SURFACE_PROFILES[NEW_WEBCHAT_SURFACE];
  const isSellerCentreSurface = () => state.surface === SELLER_CENTRE_SURFACE;
  const isListPath = (path) => surfaceProfile().listPaths.includes(path.replace(/\/$/, ""));
  const isHistoryPath = (path) => surfaceProfile().historyPathPattern.test(path);
  const isSendPath = (path) => path === surfaceProfile().sendPath;
  const visibleElement = (element) => {
    if (!element || typeof element.getBoundingClientRect !== "function") return false;
    const rect = element.getBoundingClientRect();
    return Number(rect?.width) > 0 && Number(rect?.height) > 0;
  };
  const sellerCentreChatLauncher = () => {
    if (typeof document === "undefined" || typeof document.getElementById !== "function") return null;
    const launcher = document.getElementById("SidebarEntry");
    return visibleElement(launcher) ? launcher : null;
  };
  const sellerCentreChatIsOpen = (launcher = sellerCentreChatLauncher()) => {
    if (!launcher) return false;
    const panelItem = typeof launcher.closest === "function" ? launcher.closest(".panel-item") : null;
    if (panelItem?.classList?.contains?.("active")) return true;
    return launcher.getAttribute?.("aria-expanded") === "true";
  };
  let openingSellerCentreChatInternally = false;
  const ensureSellerCentreChatOpen = async () => {
    if (!isBridgeActive()) throw new Error("Shopee page bridge was replaced.");
    if (!isSellerCentreSurface()) return;
    if (typeof document === "undefined" || typeof document.getElementById !== "function") return;
    if (state.sellerCentreChatOpenPromise) return state.sellerCentreChatOpenPromise;
    state.sellerCentreChatOpenPromise = (async () => {
      const deadline = Date.now() + SELLER_CENTRE_CHAT_OPEN_TIMEOUT_MS;
      let launcher = sellerCentreChatLauncher();
      while (!launcher && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, SELLER_CENTRE_CHAT_OPEN_POLL_MS));
        launcher = sellerCentreChatLauncher();
      }
      if (!launcher) {
        const error = new Error("Shopee Seller Centre Chat launcher is unavailable. Open Seller Centre and retry Sync.");
        postLog("error", "seller_centre_chat_open_failed", "Seller Centre mini-chat could not be opened.", errorDetails(error));
        throw error;
      }
      if (sellerCentreChatIsOpen(launcher)) return;
      postLog("info", "seller_centre_chat_open_started", "Opening the Seller Centre mini-chat before sync.");
      openingSellerCentreChatInternally = true;
      try {
        launcher.click();
      } catch (error) {
        postLog("error", "seller_centre_chat_open_failed", "Seller Centre mini-chat could not be opened.", errorDetails(error));
        throw error;
      } finally {
        openingSellerCentreChatInternally = false;
      }
      while (!sellerCentreChatIsOpen(launcher) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, SELLER_CENTRE_CHAT_OPEN_POLL_MS));
      }
      if (!sellerCentreChatIsOpen(launcher)) {
        const error = new Error("Shopee Seller Centre Chat panel did not open. Open the Chat panel and retry Sync.");
        postLog("error", "seller_centre_chat_open_failed", "Seller Centre mini-chat did not open after the launcher was clicked.", errorDetails(error));
        throw error;
      }
      postLog("info", "seller_centre_chat_opened", "Seller Centre mini-chat opened before sync.");
    })().finally(() => {
      state.sellerCentreChatOpenPromise = null;
    });
    return state.sellerCentreChatOpenPromise;
  };
  if (isSellerCentreSurface() && typeof document?.addEventListener === "function") {
    sellerCentreClickListener = (event) => {
      if (!isBridgeActive()) return;
      if (openingSellerCentreChatInternally) return;
      const target = event?.target;
      const launcher = target?.id === "SidebarEntry"
        ? target
        : target?.closest?.("#SidebarEntry");
      if (!launcher || sellerCentreChatIsOpen(launcher)) return;
      setTimeout(() => {
        if (!isBridgeActive()) return;
        publishSurfaceStatus();
        post({ type: "seller_centre_chat_opened" });
      }, 0);
    };
    document.addEventListener("click", sellerCentreClickListener, true);
  }
  const value = (input) => {
    if (typeof input !== "string" && typeof input !== "number") return null;
    const normalized = String(input).trim();
    return normalized || null;
  };
  const routeKey = (shopId, conversationId) => JSON.stringify([shopId, conversationId]);
  const rememberRoute = (conversation) => {
    const conversationId = value(conversation?.id) ?? value(conversation?.conversation_id);
    const shopId = value(conversation?.shop_id);
    if (!conversationId || !shopId) return;
    const key = routeKey(shopId, conversationId);
    const previous = state.routesByShopConversation.get(key) ?? {};
    const route = { ...previous, conversation_id: conversationId, shop_id: shopId };
    const observed = { ...(previous.observed_fields ?? {}) };
    for (const field of ["to_id", "to_shop_id", "biz_id"]) {
      const next = value(conversation[field]);
      if (next !== null && /^\d{1,32}$/.test(next) && (field !== "to_id" || !/^0+$/.test(next))) {
        route[field] = next;
        observed[field] = next;
      }
    }
    route.observed_fields = observed;
    if (JSON.stringify(observed) !== JSON.stringify(previous.observed_fields)) {
      route.observed_at = new Date().toISOString();
    }
    state.routesByShopConversation.set(key, route);
  };
  // Old page bridges keyed routes by conversation alone. Migrate only explicit shops.
  for (const route of state.conversationsById.values()) rememberRoute(route);
  state.conversationsById.clear();
  const cachedRoute = (conversationId, shopId) => {
    if (shopId) return state.routesByShopConversation.get(routeKey(shopId, conversationId));
    const matches = [...state.routesByShopConversation.values()]
      .filter((route) => route.conversation_id === conversationId && value(route.to_id));
    return matches.length === 1 ? matches[0] : null;
  };
  const routeComplete = (route) => Boolean(value(route?.shop_id) && value(route?.to_id) && !/^0+$/.test(value(route?.to_id)));
  const firstValue = (item, keys) => keys.map((key) => value(item?.[key])).find(Boolean) ?? null;
  const postAccounts = (requestId) => {
    const accounts = state.currentAccountId
      ? [state.accountsById.get(state.currentAccountId)].filter(Boolean) : [];
    if (!accounts.length) return false;
    post({
      type: "accounts_detected",
      accounts,
      ...(requestId ? { request_id: requestId } : {}),
    });
    return true;
  };
  const mergeAccounts = (accounts, requestId, publish = true) => {
    for (const account of accounts) {
      const id = value(account?.provider_account_id);
      if (!id || id !== state.currentAccountId) continue;
      const previous = state.accountsById.get(id) ?? {};
      state.accountsById.set(id, { ...previous, ...account, provider: "shopee", provider_account_id: id });
    }
    if (publish) postAccounts(requestId);
    return [...state.accountsById.values()];
  };
  const captureSessionAccount = (body, { cancelRecovery = true } = {}) => {
    const account = providerAdapter.currentAccountFromPayload(body);
    const nextId = value(account?.provider_account_id);
    const previousId = state.currentAccountId ?? null;
    if (previousId !== nextId || (!nextId && (state.listTemplate || state.getTemplate || state.sendTemplate || state.senderReadTemplate))) {
      if (previousId || !nextId) {
        state.routeSessionEpoch = (state.routeSessionEpoch ?? 0) + 1;
        if (cancelRecovery) resetRecovery("Shopee session changed. Retry sync for the open shop.");
        state.listTemplate = null;
        state.lookupListTemplate = null;
        state.getTemplate = null;
        state.historyTemplate = null;
        state.sendTemplate = null;
        state.senderReadTemplate = null;
        state.sendErrorsByClientMessageId.clear();
        state.activeConversationId = null;
        state.conversationsById.clear();
        state.routesByShopConversation.clear();
        state.profilesByConversation.clear();
        state.latestMessageIdsByConversation.clear();
        resetSellerCentreCapture();
        state.observedMessageKeys.clear();
        state.pollingConnected = false;
        state.sellerCentrePollOutcome = null;
        state.sellerCentreCaptureOutcome = null;
        state.sellerCentreListInitialized = false;
      }
      state.currentAccountId = nextId;
      resetPollGap(null);
      observeSocket();
      state.loginRequest = null;
      state.accountsById.clear();
      postLog("info", "session_account_changed", "Shopee session account changed; sync follows the open shop.", {
        previous_provider_account_id: previousId,
        provider_account_id: nextId,
      });
    }
    state.sendVerifiedAt = account ? new Date().toISOString() : null;
    state.sendVerifiedMono = account ? (globalThis.performance?.now() ?? Date.now()) : null;
    if (account) mergeAccounts([account]);
    publishSurfaceStatus();
    return account ? [account] : [];
  };
  const captureAccount = (response, request = null, sessionEpoch = state.routeSessionEpoch) => {
    if (!sessionIsCurrent(sessionEpoch)) return;
    if (response.status === 401 || response.status === 403) {
      captureSessionAccount(null);
      return;
    }
    // Provider outages and malformed responses are not evidence of logout.
    if (!response.ok) return;
    void response.clone().json().then((body) => {
      if (!sessionIsCurrent(sessionEpoch)) return;
      if (!providerAdapter.currentAccountFromPayload(body)) return;
      captureSessionAccount(body);
      // Keep native method, body and security parameters in page memory only.
      if (request) state.loginRequest = request;
    })
      .catch((error) => logAsyncError("account_capture", error));
  };
  // Keep browser networking and JSON parsing bounded, including hung responses.
  const fetchProviderJson = async (request, signal, timeoutMs = 15_000) => {
    const sessionEpoch = state.routeSessionEpoch;
    const controller = new AbortController();
    let timer;
    let onAbort;
    const timeout = new Promise((_, reject) => {
      onAbort = () => { controller.abort(); reject(new Error("Shopee request cancelled.")); };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        controller.abort();
        reject(Object.assign(new Error("Shopee provider request timed out."), { name: "TimeoutError", reason_code: "provider_timeout" }));
      }, Math.max(1, Math.min(15_000, timeoutMs)));
    });
    try {
      if (signal?.aborted) return await timeout;
      return await Promise.race([
        (async () => {
          const response = await state.nativeFetch(request, { signal: controller.signal });
          if (!response.ok) {
            const identityRequest = pathOf(request.url) === surfaceProfile().loginPath;
            if (sessionIsCurrent(sessionEpoch) && (response.status === 401 || (response.status === 403 && identityRequest))) {
              // Report this request's real failure instead of superseding it.
              captureSessionAccount(null, { cancelRecovery: false });
            }
            throw Object.assign(new Error(`Shopee provider request returned ${response.status}.`), { http_status: response.status, reason_code: "provider_rejected" });
          }
          const body = await response.json();
          if (!sessionIsCurrent(sessionEpoch)) {
            throw Object.assign(new Error("Shopee session changed during the request. Try again."), { reason_code: "session_changed" });
          }
          return body;
        })(),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };

  const detectSessionAccount = async ({ timeoutMs = 15_000 } = {}) => {
    const sessionEpoch = state.routeSessionEpoch;
    // New Webchat uses a native parameterized POST. Keep it in page memory only.
    // Seller Centre's authenticated session endpoint also works before capture.
    const requests = [
      ...(state.loginRequest ? [state.loginRequest.clone()] : []),
      new Request(new URL("/api/v2/login/", window.location.origin), { method: "GET", credentials: "include" }),
    ];
    const deadline = Date.now() + Math.max(1, Math.min(15_000, timeoutMs));
    let failure;
    for (const request of requests) {
      if (Date.now() >= deadline) break;
      try {
        const body = await fetchProviderJson(request, undefined, deadline - Date.now());
        if (!isBridgeActive()) throw new Error("Shopee bridge changed during detection. Try again.");
        const account = providerAdapter.currentAccountFromPayload(body);
        if (!account) throw new Error("Shopee session identity is unavailable. Refresh Seller Chat and try again.");
        if (state.routeSessionEpoch !== sessionEpoch) {
          // Native login may finish first on cold start; accept only the same shop.
          if (value(account.provider_account_id) === state.currentAccountId) return [account];
          throw new Error("Shopee session changed during detection. Try again.");
        }
        return captureSessionAccount(body);
      } catch (error) {
        if (state.routeSessionEpoch !== sessionEpoch) throw error;
        if (error.http_status === 401 || error.http_status === 403) {
          captureSessionAccount(null);
          throw error;
        }
        failure = error;
      }
    }
    throw failure ?? new Error("Shopee account detection timed out. Refresh Seller Chat and try again.");
  };
  const verifySessionAccount = async (expectedId, timeoutMs) => {
    const [account] = await detectSessionAccount({ timeoutMs });
    if (!expectedId || value(account?.provider_account_id) !== expectedId) {
      throw Object.assign(new Error("Shopee signed-in shop does not match this operation. Open the matching shop and retry."), { reason_code: "session_changed" });
    }
    return account;
  };
  const captureAccounts = (response, sessionEpoch) => {
    void response.clone().json().then((body) => {
      if (!sessionIsCurrent(sessionEpoch)) return;
      mergeAccounts(accountsFromPayload(body));
      captureProfiles(conversationItems(body));
    }).catch((error) => logAsyncError("accounts_capture", error));
  };
  const templateFrom = async (request) => ({
    url: request.url,
    body: request.method === "GET" || request.method === "HEAD" ? null : await request.clone().arrayBuffer(),
    init: {
      method: request.method,
      headers: new Headers(request.headers),
      mode: request.mode,
      credentials: request.credentials,
      cache: request.cache,
      redirect: request.redirect,
      referrerPolicy: request.referrerPolicy,
      integrity: request.integrity,
      keepalive: request.keepalive
    }
  });
  const timeMs = (value) => {
    if (typeof value === "string" && !/^\d+$/.test(value) && !Number.isNaN(Date.parse(value))) return Date.parse(value);
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return 0;
    if (numeric > 10_000_000_000_000) return numeric / 1_000_000;
    return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
  };

  const recoveryFetchJson = async (request) => {
    const signal = state.recoveryAbortController?.signal;
    const requestId = state.recoveryRequestId;
    const scheduledAt = Math.max(Date.now(), state.nextRecoveryRequestAt);
    state.nextRecoveryRequestAt = scheduledAt + MIN_RECOVERY_REQUEST_INTERVAL_MS;
    const waitMs = scheduledAt - Date.now();
    if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
    const body = await fetchProviderJson(request, signal);
    if (requestId && state.recoveryRequestId === requestId) {
      post({ type: "recovery_activity", request_id: requestId });
    }
    return body;
  };

  const waitForTemplate = async () => {
    if (!state.listTemplate || !state.getTemplate) {
      await discoverAccounts();
      await ensureSellerCentreChatOpen();
    }
    const deadline = Date.now() + 15_000;
    while ((!state.listTemplate || !state.getTemplate) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!state.listTemplate || !state.getTemplate) {
      postLog("warn", "initialization_timeout", "Shopee chat request templates are missing.", {
        provider_account_id: state.currentAccountId ?? null,
        list_template_ready: Boolean(state.listTemplate),
        message_template_ready: Boolean(state.getTemplate),
      });
      throw new Error("Open Shopee Webchat and refresh the page to initialize sync.");
    }
  };

  const waitForSellerCentreTemplates = async () => {
    if (state.listTemplate && state.getTemplate) return;
    if (typeof document?.getElementById !== "function") {
      throw new Error("Seller Centre chat is still initializing. Open the Chat panel and wait for its conversation list.");
    }
    await waitForTemplate();
  };

  const prepareSellerCentre = async () => {
    if (!isBridgeActive()) throw new Error("Shopee page bridge was replaced.");
    if (!isSellerCentreSurface()) throw new Error("Shopee Seller Centre is not open in this tab.");
    await ensureSellerCentreChatOpen();
    await waitForSellerCentreTemplates();
    publishSurfaceStatus();
    return {
      surface: state.surface,
      surface_ready: true,
      capabilities: surfaceCapabilities(),
    };
  };

  const isShopeeChatPage = () => Boolean(providerAdapter.surfaceForUrl?.(window.location.href));

  async function discoverAccounts() {
    if (state.accountDiscoveryPromise) return state.accountDiscoveryPromise;
    state.accountDiscoveryPromise = detectSessionAccount().then(accounts => {
      void initializeSender().catch(error => logAsyncError("sender_initialization", error));
      return accounts;
    }).finally(() => {
      state.accountDiscoveryPromise = null;
    });
    return state.accountDiscoveryPromise;
  }

  let discoveryRetryTimer = null;
  let discoveryAttempts = 0;
  const startAutomaticAccountDiscovery = () => {
    if (!isBridgeActive() || !isShopeeChatPage() || state.accountDiscoveryPromise) return;
    clearTimeout(discoveryRetryTimer);
    discoveryRetryTimer = null;
    void discoverAccounts().then(() => { discoveryAttempts = 0; }).catch((error) => {
      postLog("warn", "shop_discovery_failed", "Shopee account discovery failed.", errorDetails(error));
      if ([401, 403].includes(error.http_status) || ++discoveryAttempts >= 4 || !isBridgeActive()) return;
      discoveryRetryTimer = setTimeout(startAutomaticAccountDiscovery, 1000 * 2 ** (discoveryAttempts - 1));
    });
  };

  const waitForAcknowledgement = (requestId) => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      state.acknowledgements.delete(requestId);
      reject(Object.assign(new Error("Local message queue acknowledgement timed out."), { name: "TimeoutError", reason_code: "queue_ack_timeout" }));
    }, 20_000);
    state.acknowledgements.set(requestId, (message) => {
      clearTimeout(timeout);
      resolve(message);
    });
  });

  // Keep persistence diagnostics bounded: acknowledgement text can contain provider data.
  const recoveryAcknowledgement = async (acknowledged, stage, requestId, accountId, fallback) => {
    try {
      const result = await acknowledged;
      if (result.ok) return result;
      throw Object.assign(new Error(result.error ?? fallback), { reason_code: "persistence_failed" });
    } catch (error) {
      const failureKind = error?.reason_code === "queue_ack_timeout" ? "ack_timeout" : "ack_rejected";
      const errorName = ["Error", "TypeError", "AbortError", "TimeoutError", "SyntaxError"].includes(error?.name)
        ? error.name : "Error";
      const diagnostics = { diagnostic_version: 1, provider: "shopee", operation: "recovery",
        stage, failure_kind: failureKind, error_name: errorName };
      error.diagnostics = { ...error.diagnostics, ...diagnostics };
      postLog("error", "recovery_persistence_failed", "Shopee recovery persistence acknowledgement failed.", {
        ...diagnostics, request_id: requestId, provider_account_id: accountId,
      });
      throw error;
    }
  };

  const resetRecovery = (reason = "Provider bridge reconnected; retrying recovery.") => {
    const hadRecovery = Boolean(
      state.recoveryInFlight
      || state.recoveryRequestId
      || state.acknowledgements.size,
    );
    state.recoveryEpoch += 1;
    state.sellerCentreCaptureEpoch += 1;
    state.recoveryAbortController?.abort();
    state.recoveryAbortController = null;
    for (const [acknowledgementId, acknowledge] of state.acknowledgements) {
      state.acknowledgements.delete(acknowledgementId);
      try {
        acknowledge({ ok: false, error: reason });
      } catch {
        // A stale page acknowledgement must not prevent the bridge reset.
      }
    }
    state.recoveryRequestId = null;
    state.recoveryInFlight = false;
    return hadRecovery;
  };

  const captureProfiles = (conversations) => {
    const profiles = [];
    for (const conversation of Array.isArray(conversations) ? conversations : []) {
      const conversationId = String(conversation.id ?? "").trim();
      rememberRoute(conversation);
      const id = value(cachedRoute(conversationId, value(conversation.shop_id))?.to_id);
      if (!conversationId || !id) continue;
      const displayName = String(conversation.to_name ?? "").trim();
      const avatar = String(conversation.to_avatar ?? "").trim();
      let avatarUrl = "";
      try {
        const url = new URL(avatar);
        if (url.protocol === "https:") avatarUrl = url.toString();
      } catch { /* Ignore invalid provider avatar URLs. */ }
      const profile = {
        conversation_id: conversationId,
        id,
        ...(cachedRoute(conversationId, value(conversation.shop_id))?.observed_at ? {
          omnichat: { routing: { version: 1,
            fields: cachedRoute(conversationId, value(conversation.shop_id)).observed_fields,
            observed_at: cachedRoute(conversationId, value(conversation.shop_id)).observed_at } },
        } : {}),
        ...(String(conversation.shop_id ?? "").trim()
          ? { provider_account_id: String(conversation.shop_id).trim() }
          : {}),
        ...(displayName ? { display_name: displayName } : {}),
        ...(avatarUrl ? { avatar_url: avatarUrl } : {})
      };
      const cachedProfile = state.profilesByConversation.get(conversationId);
      const previous = cachedProfile?.id === id ? cachedProfile : null;
      // Known display data is refreshed only by the explicit metadata command.
      // Routing remains live and must reach content even when metadata is full.
      const display = {
        ...(previous?.display_name ? { display_name: previous.display_name } : profile.display_name ? { display_name: profile.display_name } : {}),
        ...(previous?.avatar_url ? { avatar_url: previous.avatar_url } : profile.avatar_url ? { avatar_url: profile.avatar_url } : {}),
      };
      state.profilesByConversation.set(conversationId, { ...profile, ...display });
      while (state.profilesByConversation.size > 1_000) state.profilesByConversation.delete(state.profilesByConversation.keys().next().value);
      profiles.push({ conversation_id: conversationId, id, ...(profile.provider_account_id ? { provider_account_id: profile.provider_account_id } : {}),
        ...(profile.omnichat ? { omnichat: profile.omnichat } : {}),
        ...(!previous?.display_name && profile.display_name ? { display_name: profile.display_name } : {}),
        ...(!previous?.avatar_url && profile.avatar_url ? { avatar_url: profile.avatar_url } : {}) });
    }
    if (profiles.length) post({ type: "profiles_detected", profiles });
  };

  const messageIdOf = (message) => firstValue(message ?? {}, ["id", "message_id"]);
  const latestMessageIdOf = (conversation) => firstValue(conversation ?? {}, [
    "latest_message_id",
    "last_message_id",
    "message_id",
  ]) ?? firstValue(conversation?.latest_message ?? {}, ["id", "message_id"])
    ?? firstValue(conversation?.last_message ?? {}, ["id", "message_id"]);
  const authQueryKeys = ["_uid", "_v", "csrf_token", "SPC_CDS_CHAT", "x-shop-region", "_api_source"];

  const emitRealtimeMessages = (messages, captureMethod = "poll") => {
    const accepted = [];
    for (const message of Array.isArray(messages) ? messages : []) {
      const conversationId = firstValue(message, ["conversation_id"]);
      const messageId = messageIdOf(message);
      if (!conversationId || !messageId) continue;
      const eventMs = timeMs(message.created_timestamp ?? message.created_at ?? message.timestamp);
      if (!eventMs) continue;
      const accountId = state.currentAccountId;
      if (!accountId) continue;
      if (state.observedMessageKeys.has("shopee", accountId, conversationId, messageId)) continue;
      state.observedMessageKeys.add("shopee", accountId, conversationId, messageId);
      accepted.push(message);
    }
    if (accepted.length) {
      post({
        type: "realtime_event",
        body: { messages: accepted },
        capture_method: captureMethod,
      });
    }
    return accepted.length;
  };

  const messageItems = (body, output = [], depth = 0, seen = new WeakSet()) => {
    if (depth > 8 || body === null || body === undefined) return output;
    if (Array.isArray(body)) {
      for (const item of body) messageItems(item, output, depth + 1, seen);
      return output;
    }
    if (typeof body !== "object" || seen.has(body)) return output;
    seen.add(body);
    if (messageIdOf(body) && firstValue(body, ["conversation_id"])) output.push(body);
    for (const value of Object.values(body)) messageItems(value, output, depth + 1, seen);
    return output;
  };

  const sellerCentreHistoryRequest = (conversation, template, offset = 0) => {
    const sourceUrl = new URL(template.url);
    const url = new URL(surfaceProfile().historyPath(conversation.id), sourceUrl.origin);
    for (const key of authQueryKeys) {
      if (sourceUrl.searchParams.has(key)) url.searchParams.set(key, sourceUrl.searchParams.get(key));
    }
    url.searchParams.set("shop_id", String(conversation.shop_id ?? ""));
    url.searchParams.set("biz_id", String(conversation.biz_id ?? 0));
    url.searchParams.set("offset", String(offset));
    url.searchParams.set("limit", String(HISTORY_LIMIT));
    url.searchParams.set("direction", "older");
    if (isSellerCentreSurface()) url.searchParams.set("on_message_received", "true");
    const headers = new Headers(template.init?.headers ?? {});
    headers.delete("content-type");
    return new Request(url, {
      ...template.init,
      method: "GET",
      headers,
      body: undefined,
    });
  };

  function resetPollGap(lastListAt) {
    state.sellerCentrePollGap = { accountId: state.currentAccountId, lastListAt, pendingMs: 0, retryAt: 0 };
  }

  // A resumed first page can miss conversations that moved off it while this
  // tab was suspended. Use the normal account sync and its durable checkpoint.
  function checkPollGap() {
    const now = Date.now();
    const clock = state.sellerCentrePollGap;
    const gap = clock.lastListAt === null ? 0 : now - clock.lastListAt;
    clock.lastListAt = now;
    if (gap > SELLER_CENTRE_CATCHUP_GAP_MS) clock.pendingMs = Math.max(gap, clock.pendingMs);
    if (!clock.pendingMs || now < clock.retryAt || state.recoveryInFlight
      || !state.currentAccountId || !state.getTemplate) return;
    const launcher = sellerCentreChatLauncher();
    if (launcher && !sellerCentreChatIsOpen(launcher)) return;
    // A request may be skipped during worker cooldown. Keep it pending until
    // a scan commits, without starting another recovery on each poll.
    clock.retryAt = now + SELLER_CENTRE_RESUME_RETRY_MS;
    postLog("warn", "seller_centre_poll_resumed", "Seller Centre polling resumed after a gap. Requesting catch-up.", {
      provider_account_id: state.currentAccountId, duration_ms: clock.pendingMs,
    });
    post({ type: "seller_centre_poll_resumed", provider_account_id: state.currentAccountId });
  }

  const resetSellerCentreCapture = () => {
    state.sellerCentreCaptureEpoch += 1;
    // An observed summary is not a durable cursor. Let an unchanged list
    // rediscover unfinished captures after the page bridge is reattached.
    for (const id of state.pendingSellerCentreMessages.keys()) state.latestMessageIdsByConversation.delete(id);
    state.pendingSellerCentreMessages.clear();
    state.lastSuccessfulSellerCentrePollAt = null;
    state.sellerCentreCaptureFailed = false;
    state.sellerCentreCaptureOutcome = null;
  };

  const sellerCentreFailureOutcome = (error) => {
    const status = error?.http_status;
    return status >= 400 && status < 500 || error?.reason_code === "session_changed"
      ? "failed" : "unknown";
  };

  async function loadRecoveryCheckpoint(requestId, accountId) {
    const acknowledged = waitForAcknowledgement(requestId);
    post({ type: "recovery_checkpoint", request_id: requestId, provider_account_id: accountId });
    const reply = await acknowledged.catch(error => {
      error.diagnostics = { ...error.diagnostics, stage: "checkpoint_load", request_id: requestId };
      throw error;
    });
    if (reply?.reason_code === "polling_owned_elsewhere") {
      throw Object.assign(new Error("Polling continues in another verified tab."), { reason_code: reply.reason_code });
    }
    const result = await recoveryAcknowledgement(Promise.resolve(reply), "checkpoint_load", requestId, accountId, "Could not load sync checkpoint.");
    return result.checkpoint ?? {};
  }

  async function waitForSellerCentreCapture(requestId, signal) {
    if (!sellerCentreCapturePromise) return;
    signal.throwIfAborted();
    const waiter = { requestId, signal };
    waitingRecovery = waiter;
    let onAbort;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      // Cancelling recovery releases its wait without interrupting durable polling.
      await Promise.race([sellerCentreCapturePromise.catch(() => undefined), cancelled]);
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (waitingRecovery === waiter) waitingRecovery = null;
    }
  }

  async function fetchSellerCentreConversationMessages(conversation, cursor, latestId, epoch, poll) {
    if (!state.historyTemplate && !state.getTemplate) return null;
    const result = await fetchHistory(conversation, cursor, async (messages, page) => {
      messages.sort((left, right) => timeMs(left.created_timestamp ?? left.created_at)
        - timeMs(right.created_timestamp ?? right.created_at));
      const requestId = `${poll.requestId}:${conversation.id}:${page}`;
      const acknowledged = waitForAcknowledgement(requestId);
      post({ type: "recovery_batch", request_id: requestId, provider_account_id: poll.accountId, body: messages });
      const acknowledgement = await recoveryAcknowledgement(acknowledged, "poll_batch_persist", poll.requestId, poll.accountId, "Could not persist polled messages.");
      if (waitingRecovery && !waitingRecovery.signal.aborted
        && epoch === state.sellerCentreCaptureEpoch) {
        post({ type: "recovery_activity", request_id: waitingRecovery.requestId });
      }
      return acknowledgement;
    }, poll.watermarkMs, null, {
      fetchJson: fetchProviderJson,
      expectedLatestId: latestId, requestId: poll.requestId, providerAccountId: poll.accountId,
      isCurrent: () => isBridgeActive() && epoch === state.sellerCentreCaptureEpoch,
    });
    return result.complete ? result.latestCursor ?? cursor : null;
  }

  async function captureSellerCentreConversationList(response, sessionEpoch = state.routeSessionEpoch) {
    const captureEpoch = state.sellerCentreCaptureEpoch;
    let body;
    try {
      body = typeof response?.clone === "function" ? await response.clone().json() : response;
    } catch (error) {
      logAsyncError("seller_centre_conversation_parse", error);
      return;
    }
    if (!sessionIsCurrent(sessionEpoch) || captureEpoch !== state.sellerCentreCaptureEpoch) return;
    const conversations = conversationItems(body);
    mergeAccounts(accountsFromPayload(body), null, true);
    captureProfiles(conversations);
    const wasInitialized = state.sellerCentreListInitialized;
    for (const conversation of conversations) {
      if (state.currentAccountId && String(conversation?.shop_id ?? "").trim() !== state.currentAccountId) continue;
      const conversationId = String(conversation?.id ?? "").trim();
      if (!conversationId) continue;
      const latestId = latestMessageIdOf(conversation);
      const hadPrevious = state.latestMessageIdsByConversation.has(conversationId);
      const previousId = state.latestMessageIdsByConversation.get(conversationId) ?? null;
      state.latestMessageIdsByConversation.set(conversationId, latestId);
      if (wasInitialized && latestId && (!hadPrevious || latestId !== previousId)) {
        state.pendingSellerCentreMessages.set(conversationId, { conversation, latestId });
      }
    }
    state.sellerCentreListInitialized = true;
    if (!wasInitialized) return;
    if (state.recoveryInFlight || sellerCentreCapturePromise || !state.pendingSellerCentreMessages.size) return;
    sellerCentreCapturePromise = capturePendingSellerCentreMessages();
    try {
      await sellerCentreCapturePromise;
    } finally {
      sellerCentreCapturePromise = null;
    }
  }

  async function capturePendingSellerCentreMessages() {
    const epoch = state.sellerCentreCaptureEpoch;
    const poll = { requestId: `poll:${epoch}-${Date.now()}`, accountId: state.currentAccountId };
    activeSellerCentrePoll = poll;
    publishSurfaceStatus();
    try {
      const checkpoint = await loadRecoveryCheckpoint(`${poll.requestId}:checkpoint`, poll.accountId);
      if (!isBridgeActive() || epoch !== state.sellerCentreCaptureEpoch) return;
      if (!(timeMs(checkpoint.watermark) > 0)) return;
      poll.watermarkMs = timeMs(checkpoint.watermark);
      const cursors = checkpoint.conversations ?? {};
      const captureDeadline = Date.now() + 15_000;
      for (const [conversationId, item] of state.pendingSellerCentreMessages) {
        if (state.recoveryInFlight || Date.now() >= captureDeadline) break;
        try {
          const cursor = cursors[conversationId] ?? null;
          const summaryMs = conversationTime(item.conversation);
          const cursorMs = timeMs(cursor?.event_timestamp);
          const alreadyCaptured = cursorMs && summaryMs && (summaryMs < cursorMs
            || (summaryMs === cursorMs && item.latestId === String(cursor.message_id)));
          const captured = alreadyCaptured ? cursor : await fetchSellerCentreConversationMessages(
            item.conversation, cursor, item.latestId, epoch, poll,
          );
          if (!isBridgeActive() || epoch !== state.sellerCentreCaptureEpoch) return;
          if (!captured) {
            state.sellerCentreCaptureFailed = true;
            state.sellerCentreCaptureOutcome = "failed";
            continue;
          }
          if (!alreadyCaptured) {
            const requestId = `${poll.requestId}:${conversationId}:cursor`;
            const acknowledged = waitForAcknowledgement(requestId);
            post({ type: "recovery_cursor", request_id: requestId, provider_account_id: poll.accountId,
              conversation_id: conversationId, cursor: captured });
            const result = await recoveryAcknowledgement(acknowledged, "poll_cursor_save", poll.requestId, poll.accountId, "Could not save sync cursor.");
            if (!isBridgeActive() || epoch !== state.sellerCentreCaptureEpoch) return;
            cursors[conversationId] = captured;
          }
          // A newer summary may have arrived while this fetch was in flight.
          if (state.pendingSellerCentreMessages.get(conversationId) === item) {
            state.pendingSellerCentreMessages.delete(conversationId);
          }
        } catch (error) {
          if (isBridgeActive() && epoch === state.sellerCentreCaptureEpoch) {
            state.sellerCentreCaptureFailed = true;
            if (error?.http_status === 403) state.lastSuccessfulSellerCentrePollAt = null;
            if (state.sellerCentreCaptureOutcome !== "failed") state.sellerCentreCaptureOutcome = sellerCentreFailureOutcome(error);
          }
          logAsyncError("seller_centre_message_poll", error, { conversation_id: conversationId });
        }
      }
      if (!state.pendingSellerCentreMessages.size) {
        state.sellerCentreCaptureFailed = false;
        state.sellerCentreCaptureOutcome = null;
      }
    } catch (error) {
      if (error?.reason_code !== "polling_owned_elsewhere") throw error;
    } finally {
      if (activeSellerCentrePoll === poll) activeSellerCentrePoll = null;
      publishSurfaceStatus();
    }
  }

  async function refreshSellerCentreConversations() {
    if (!isBridgeActive() || !isSellerCentreSurface() || !state.listTemplate || state.pollingRefreshInFlight || state.recoveryInFlight) return;
    state.pollingRefreshInFlight = true;
    const epoch = state.sellerCentreCaptureEpoch;
    try {
      await loadRecoveryCheckpoint(`poll:list-${epoch}-${Date.now()}:checkpoint`, state.currentAccountId);
      if (!isBridgeActive() || epoch !== state.sellerCentreCaptureEpoch) return;
      const template = await initialRecoveryListTemplate();
      const body = await fetchProviderJson(new Request(template.url, {
        ...template.init,
        body: template.body?.slice(0),
      }));
      if (!isBridgeActive() || epoch !== state.sellerCentreCaptureEpoch) return;
      if (!Array.isArray(body) && ![body?.conversations, body?.items, body?.data?.conversations, body?.data?.items, body?.data].some(Array.isArray)) {
        throw Object.assign(new Error("Shopee conversation polling returned an invalid response."), { reason_code: "invalid_conversation_list" });
      }
      await captureSellerCentreConversationList(body);
      if (!isBridgeActive() || epoch !== state.sellerCentreCaptureEpoch) return;
      checkPollGap();
      state.lastProviderCheckAt = new Date().toISOString();
      if (!state.sellerCentreCaptureFailed && !state.pendingSellerCentreMessages.size) {
        state.lastSuccessfulSellerCentrePollAt = state.lastProviderCheckAt;
      }
    } catch (error) {
      if (error?.http_status === 403 && isBridgeActive() && epoch === state.sellerCentreCaptureEpoch) {
        state.lastSuccessfulSellerCentrePollAt = null;
      }
      if (error?.reason_code === "polling_owned_elsewhere") return false;
      throw error;
    } finally {
      state.pollingRefreshInFlight = false;
    }
  }

  function startSellerCentrePolling() {
    if (!isBridgeActive() || !isSellerCentreSurface() || !state.listTemplate || state.sellerCentrePollingStarted) return;
    state.sellerCentrePollingStarted = true;
    state.sellerCentrePollGap.lastListAt ??= Date.now();
    let lastAttemptAt = state.sellerCentrePollGap.lastListAt;
    let nextDelayLogAt = 0;
    const poll = () => {
      if (!isBridgeActive() || !state.listTemplate || state.pollingRefreshInFlight || state.recoveryInFlight) return;
      const now = Date.now();
      const delay = now - lastAttemptAt;
      lastAttemptAt = now;
      if (delay >= SELLER_CENTRE_POLL_WAKE_MS && now >= nextDelayLogAt) {
        nextDelayLogAt = now + SELLER_CENTRE_RESUME_RETRY_MS;
        postLog("warn", "seller_centre_poll_delayed", "Seller Centre polling timer was delayed.", {
          duration_ms: delay, interval_ms: SELLER_CENTRE_POLL_INTERVAL_MS,
          tab_backgrounded: typeof document !== "undefined" && document.hidden === true,
        });
      }
      void (async () => {
        const epoch = state.sellerCentreCaptureEpoch;
        try {
          const refreshed = await refreshSellerCentreConversations();
          if (refreshed === false) return;
          if (!isBridgeActive() || epoch !== state.sellerCentreCaptureEpoch) return;
          state.pollingConnected = true;
          state.sellerCentrePollOutcome = "passed";
          state.pollingConnectedAt ??= new Date().toISOString();
        } catch (error) {
          if (!isBridgeActive() || epoch !== state.sellerCentreCaptureEpoch) return;
          state.pollingConnected = false;
          state.sellerCentrePollOutcome = sellerCentreFailureOutcome(error);
          const requestId = error?.diagnostics?.request_id ?? activeSellerCentrePoll?.requestId;
          postLog("error", "seller_centre_message_poll", "Seller Centre conversation polling failed.", {
             ...errorDetails(error),
             diagnostic_version: 1, provider: "shopee", operation: "poll",
             stage: error?.diagnostics?.stage ?? "conversation_list_fetch",
             ...(Number.isInteger(error?.http_status) && error.http_status >= 100 && error.http_status <= 599
               ? { http_status: error.http_status } : {}),
             ...(error?.reason_code === "provider_rejected" ? { failure_kind: "provider_rejection" } : {}),
             ...(error?.reason_code === "provider_timeout" ? { failure_kind: "transport_failure" } : {}),
             timed_out: error?.name === "TimeoutError",
             error_name: ["Error", "TypeError", "AbortError", "TimeoutError", "SyntaxError"].includes(error?.name)
               ? error.name : "Error",
             provider_account_id: state.currentAccountId ?? null,
             ...(requestId ? { request_id: requestId } : {}),
           });
        } finally {
          publishSurfaceStatus();
        }
      })();
    };
    // A background tab's interval can be throttled. Reply to the status
    // probe first, then reuse the same poll and its ownership/in-flight guards.
    wakeSellerCentrePoll = () => {
      if (Date.now() - lastAttemptAt >= SELLER_CENTRE_POLL_WAKE_MS) poll();
    };
    state.sellerCentrePollingTimer = setInterval(poll, SELLER_CENTRE_POLL_INTERVAL_MS);
    postLog("info", "seller_centre_polling_started", "Seller Centre conversation polling started.", {
      interval_ms: SELLER_CENTRE_POLL_INTERVAL_MS,
    });
  }

  const captureSendTemplate = async (request, sessionEpoch) => {
    try {
      const payload = JSON.parse(await request.clone().text());
      if (!sessionIsCurrent(sessionEpoch)) return;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
      state.sendTemplate = {
        url: request.url,
        headers: Object.fromEntries(request.headers.entries()),
        payload,
      };
      publishSurfaceStatus();
    } catch (error) {
      logAsyncError("send_template_capture", error);
    }
  };

  const senderTemplate = (routing, requestId, clientMessageId) => {
    if (state.sendTemplate && pathOf(state.sendTemplate.url) === surfaceProfile().sendPath) {
      return state.sendTemplate;
    }
    const source = sendRequestSource();
    if (!source) return null;

    const sourceUrl = new URL(source.url);
    const profile = surfaceProfile();
    const url = new URL(profile.sendPath, sourceUrl.origin);
    for (const key of authQueryKeys) {
      if (sourceUrl.searchParams.has(key)) url.searchParams.set(key, sourceUrl.searchParams.get(key));
    }
    if (!isSellerCentreSurface()) {
      url.searchParams.set("shop_id", routing.shop_id);
      url.searchParams.set("biz_id", routing.biz_id ?? "0");
      url.searchParams.set("uuid", clientMessageId);
    }

    const headers = Object.fromEntries(new Headers(source.init.headers).entries());
    headers["content-type"] = "application/json";
    return {
      url: url.toString(),
      headers,
      payload: {
        request_id: requestId,
        type: "text",
        conversation_id: routing.conversation_id,
        shop_id: numericId(routing.shop_id),
        to_id: numericId(routing.to_id),
        biz_id: numericId(routing.biz_id ?? "0"),
        ...(routing.to_shop_id ? { to_shop_id: numericId(routing.to_shop_id) } : {}),
        content: { uid: clientMessageId },
        chat_send_option: {
          force_send_cancel_order_warning: false,
          comply_cancel_order_warning: false,
        },
        source_content: {},
        entry_point: "direct_chat_entry_point",
        choice_info: { real_shop_id: isSellerCentreSurface() ? numericId(routing.shop_id) : null },
        ...(profile.sendSource ? { source: profile.sendSource } : {}),
      },
    };
  };

  const sendThroughSurface = async (template, url, payload) => {
    if (isSellerCentreSurface()) {
      if (typeof state.nativeFetch !== "function") {
        throw new Error("Shopee Seller Centre native sender is unavailable. Refresh Seller Chat.");
      }
      const sourceInit = sendRequestSource()?.init ?? {};
      const init = {
        method: "POST",
        headers: new Headers(template.headers ?? sourceInit.headers ?? {}),
        body: JSON.stringify(payload),
        credentials: sourceInit.credentials ?? "include",
        mode: sourceInit.mode ?? "cors",
      };
      for (const key of ["cache", "redirect", "referrerPolicy", "integrity", "keepalive"]) {
        if (sourceInit[key] !== undefined) init[key] = sourceInit[key];
      }
      return state.nativeFetch(new Request(url, init));
    }
    const poster = window.__chat_anti_fraud__?.poster;
    if (typeof poster !== "function") {
      throw new Error("Shopee secure sender is unavailable. Refresh Seller Chat.");
    }
    return poster(url, payload, { headers: template.headers });
  };

  const numericId = (value) => {
    const normalized = String(value ?? "").trim();
    if (!/^\d+$/.test(normalized)) return value;
    const parsed = Number(normalized);
    return Number.isSafeInteger(parsed) ? parsed : value;
  };

  const shopeeError = (body) => {
    // Shopee can return HTTP 200 and an ID for a message hidden from the buyer.
    // These bit values come from Seller Chat's MessageOption enum.
    const option = Number(body?.message_option);
    if (Number.isSafeInteger(option) && option >= 0) {
      if (option & 2) return "Shopee blocked this message.";
      if (option & 16) return "Shopee rejected this message because it violates chat rules.";
      if (option & 256) return "Shopee did not deliver this message to the buyer. Check Seller Chat for the rejection reason before retrying.";
    }
    const rawCode = body?.error_code;
    const code = (typeof rawCode === "string" || typeof rawCode === "number")
      && String(rawCode).trim()
      && !["0", "success"].includes(String(rawCode).trim().toLowerCase())
      ? String(rawCode).trim()
      : null;
    const rawError = body?.error;
    const error = (typeof rawError === "string" || typeof rawError === "number")
      && String(rawError).trim()
      && !["0", "success"].includes(String(rawError).trim().toLowerCase())
      ? String(rawError).trim()
      : null;
    if (!code && !error) return null;
    return typeof body?.message === "string" && body.message.trim()
      ? body.message.trim()
      : code ?? error;
  };

  const quotedMessageId = (message) => {
    if (message?.reply_to_provider_message_id === undefined) return null;
    if (typeof message.reply_to_provider_message_id !== "string") {
      throw new Error("Reply quote is invalid.");
    }
    const normalized = message.reply_to_provider_message_id.trim();
    if (!normalized || normalized.length > 200) throw new Error("Reply quote is invalid.");
    return normalized;
  };

  const withQuotedMessageId = (content, providerMessageId) => providerMessageId
    ? { ...content, quoted_msg_id: providerMessageId }
    : content;

  const captureShopeeSendError = async (request, response, sessionEpoch) => {
    let clientMessageId = new URL(request.url).searchParams.get("uuid");
    if (!clientMessageId) {
      try {
        const payload = await request.clone().json();
        clientMessageId = firstValue(payload?.content ?? payload, ["uid", "client_message_id"]);
      } catch (error) {
        logAsyncError("send_error_request_parse", error);
      }
    }
    if (!clientMessageId) return;
    let body = null;
    try {
      body = await response.clone().json();
    } catch (error) {
      logAsyncError("send_error_response_parse", error);
    }
    const error = shopeeError(body);
    if (!sessionIsCurrent(sessionEpoch)) return;
    if (!error) return;
    state.sendErrorsByClientMessageId.set(clientMessageId, error);
    setTimeout(() => state.sendErrorsByClientMessageId.delete(clientMessageId), 60_000);
  };

  const uploadImage = async (message, routing) => {
    if (!(message.image_bytes instanceof ArrayBuffer) || message.image_bytes.byteLength === 0) {
      throw new Error("Reply image is invalid.");
    }
    const sourceTemplateUrl = sendRequestSource()?.url ?? state.sendTemplate?.url;
    if (!sourceTemplateUrl) throw new Error("Shopee image uploader is still initializing.");
    const sourceUrl = new URL(sourceTemplateUrl);
    const url = new URL(surfaceProfile().imagePath, sourceUrl.origin);
    for (const key of authQueryKeys) {
      if (sourceUrl.searchParams.has(key)) url.searchParams.set(key, sourceUrl.searchParams.get(key));
    }
    url.searchParams.set("shop_id", routing.shop_id);
    url.searchParams.set("biz_id", routing.biz_id ?? "0");

    const type = String(message.image_type ?? "image/jpeg").trim();
    const extension = type.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "jpg";
    const form = new FormData();
    form.append("file", new Blob([message.image_bytes], { type }), `omnichat-reply.${extension}`);
    form.append("conversation_id", routing.conversation_id);
    const headers = new Headers(
      sendRequestSource()?.init?.headers ?? state.sendTemplate?.headers ?? {},
    );
    headers.delete("content-type");
    headers.delete("content-length");
    const response = await state.nativeFetch(url.toString(), {
      method: "POST",
      body: form,
      credentials: "include",
      headers,
    });
    let responseFormat = "json";
    const body = await response.json().catch(() => { responseFormat = "non_json"; return null; });
    const providerReason = shopeeError(body);
    if (!response.ok || providerReason || !body?.url) {
      const error = new Error(`Shopee image upload failed (${response.status}).`);
      const code = [body?.error_code, body?.error].map(String)
        .find(value => /^-?\d{1,6}$/.test(value) || ["param_error", "illegal", "unauthorized", "forbidden", "invalid_parameter"].includes(value));
      error.diagnostics = { diagnostic_version: 1, provider: "shopee", operation: "upload", stage: "upload_transfer",
        http_status: response.status, response_format: responseFormat,
        failure_kind: !response.ok || providerReason ? "provider_rejection" : "unrecognized_response",
        ...(code ? { native_error_code: code } : {}),
      };
      throw error;
    }
    return {
      uid: String(message.client_message_id ?? message.request_id),
      url_hash: String(body.url).split("/").pop(),
      url: body.url,
      thumb_url: body.thumbnail,
      thumb_width: body.thumb_width,
      thumb_height: body.thumb_height,
      file_server_id: body.file_server_id,
    };
  };

  const sendApi = async (message) => {
    if (!isBridgeActive()) return;
    const requestId = String(message?.request_id ?? "").trim();
    const conversationId = String(message?.conversation_id ?? "").trim();
    const commandType = String(message?.command_type ?? "").trim();
    const clientMessageId = String(message?.client_message_id ?? requestId).trim();
    let routing;
    const deadlineAt = Number.isFinite(message?.deadline_at_ms) ? message.deadline_at_ms : Infinity;
    const deadlineExpired = () => Date.now() >= deadlineAt;
    let nativeAttempted = false;
    let nativeResponseReceived = false;
    const sendStartedAt = Date.now();
    const sendStartedMono = globalThis.performance?.now() ?? Date.now();
    const stage = (sendStage) => postLog("info", "send_stage", "Shopee send progressed.", {
      request_id: requestId, conversation_id: conversationId, provider_account_id: message.provider_account_id,
      execution_stage: sendStage, dispatch_duration_ms: Math.round((globalThis.performance?.now() ?? Date.now()) - sendStartedMono),
      remaining_budget_ms: Number.isFinite(deadlineAt) ? Math.max(0, deadlineAt - Date.now()) : 30_000,
      dispatch_started: nativeAttempted,
    });
    stage("initialization");
    let providerRejected = false;
    let diagnostics = { diagnostic_version: 1, command_type: commandType, surface: state.surface };
    if (deadlineExpired()) {
      post({ type: "api_send_result", request_id: requestId, ok: false, execution_stage: "preparation", dispatch_started: false, retryable: false, error: "Reply deadline expired before sending." });
      return;
    }
    if (!requestId || !conversationId || !clientMessageId || !providerAdapter.supportsSend(commandType)) {
      post({ type: "api_send_result", request_id: requestId, ok: false, execution_stage: "preparation", dispatch_started: false, retryable: false, error: "Reply command is invalid." });
      return;
    }
    if (commandType === "send_video" && ((state.surface !== NEW_WEBCHAT_SURFACE
      && !isSellerCentreSurface())
      || !globalThis.OmnichatShopeeVideo)) {
      post({ type: "api_send_result", request_id: requestId, ok: false, execution_stage: "preparation", dispatch_started: false, retryable: false,
        error: "Shopee video sending requires initialized New Webchat or Seller Centre." });
      return;
    }
    if (!surfaceSendReady()) {
      post({ type: "api_send_result", request_id: requestId, ok: false, execution_stage: "preparation", dispatch_started: false, retryable: false,
        error: "Shopee sender is not initialized or its verified session has expired. Refresh the provider connection." });
      publishSurfaceStatus();
      return;
    }
    if (!isBridgeActive()) return;
    const accountId = value(message.provider_account_id) || state.currentAccountId;
    if (state.currentAccountId && accountId !== state.currentAccountId) {
      post({ type: "api_send_result", request_id: requestId, ok: false, execution_stage: "preparation", dispatch_started: false, retryable: false,
        error: "Shopee signed-in shop does not match the reply command." });
      return;
    }
    const resolutionDeadline = Math.min(deadlineAt, Date.now() + 15_000);
    const sessionAccountId = state.currentAccountId;
    const sessionEpoch = state.routeSessionEpoch ?? 0;
    const sessionUnchanged = () => state.currentAccountId === sessionAccountId
      && (state.routeSessionEpoch ?? 0) === sessionEpoch;
    stage("route_resolution");
    const supplied = providerAdapter.normalizeRouting?.(message.omnichat?.routing);
    const commandRouteValid = supplied?.fields.to_id && !/^0+$/.test(supplied.fields.to_id)
      && accountId && accountId === state.currentAccountId;
    routing = commandRouteValid
      ? { ...supplied.fields, shop_id: accountId, conversation_id: conversationId }
      : cachedRoute(conversationId, accountId);
    if (!routeComplete(routing) && accountId && accountId === sessionAccountId) {
      const saved = providerAdapter.normalizeRouting?.(message.cached_shopee_routing);
      if (saved?.fields.to_id) routing = { ...saved.fields, shop_id: accountId, conversation_id: conversationId };
    }
    if (!commandRouteValid) {
      postLog("warn", "send_route_fallback", "Legacy Shopee route resolution is deprecated. Provide omnichat.routing.version and fields.to_id; include to_shop_id and biz_id when known. Falling back to cache/lookup.", {
        request_id: requestId, conversation_id: conversationId, provider_account_id: accountId,
        fallback_reason: !message.omnichat?.routing ? "missing" : !supplied ? "invalid" : !supplied.fields.to_id || supplied.fields.to_id === "0" ? "incomplete" : "shop_mismatch",
        missing_fields: !supplied?.fields.to_id ? "to_id" : "none",
        warning_code: !message.omnichat?.routing ? "SHOPEE_LEGACY_ROUTE_FALLBACK" : "SHOPEE_ROUTE_INVALID_FALLBACK",
      });
    }
    const cacheReason = routeComplete(routing) ? "complete" : routing ? "incomplete"
      : [...state.routesByShopConversation.values()].some((route) => route.conversation_id === conversationId)
        ? accountId ? "shop_mismatch" : "ambiguous_shop" : "absent";
    let lookup = null;
    if (!routeComplete(routing)) {
      try {
        await waitForTemplate();
        // Initialization/polling can capture routing while templates are awaited.
        routing = cachedRoute(conversationId, accountId);
        if (!routeComplete(routing)) {
          lookup = await fetchConversationPages({ requiredIds: [conversationId],
            accountId, sendLookup: true, deadlineAt: resolutionDeadline });
          routing = cachedRoute(conversationId, accountId);
        }
      } catch (error) {
        routing = cachedRoute(conversationId, accountId);
        if (!routeComplete(routing)) {
          postLog("warn", "send_route_resolution", "Shopee reply routing could not be resolved.", {
            request_id: requestId, route_resolution_version: 1, cache_reason: cacheReason, stop_reason: "lookup_failed",
          });
          post({ type: "api_send_result", request_id: requestId, ok: false, execution_stage: "preparation", dispatch_started: false, retryable: false,
            error: `Shopee conversation lookup failed: ${error instanceof Error ? error.message : String(error)}` });
          return;
        }
      }
    }
    diagnostics = { ...diagnostics, cache_reason: cacheReason,
      route_source: commandRouteValid ? "command" : lookup ? "lookup" : "cache", route_resolved: routeComplete(routing),
      ...(routing && accountId ? { route_shop_matches_account: value(routing.shop_id) === value(accountId) } : {}) };
    postLog("info", "send_route_resolution", "Shopee reply routing checked.", {
      request_id: requestId, route_resolution_version: 1,
      route_source: commandRouteValid ? "command" : lookup ? "lookup" : "cache",
      ...(!commandRouteValid ? { cache_reason: cacheReason } : {}), pages: lookup?.pages ?? 0,
      stop_reason: commandRouteValid ? "command" : lookup?.stopReason ?? "cache",
      lookup_scope: commandRouteValid ? "not_needed" : lookup ? "captured_filters" : "cache",
      route_resolved: routeComplete(routing),
    });
    if (!routeComplete(routing)) {
      post({ type: "api_send_result", request_id: requestId, ok: false, execution_stage: "preparation", dispatch_started: false, retryable: false,
        error_code: "SHOPEE_CONVERSATION_MISSING",
        error: "Shopee conversation routing could not be resolved. Please check Seller Chat for the correct shop." });
      return;
    }
    try {
      if (!sessionUnchanged()) throw new Error("Shopee session changed. Retry from the connected shop.");
      const template = senderTemplate(routing, requestId, clientMessageId);
      if (!template) throw new Error("Shopee Seller Chat is still initializing. Refresh and wait for the conversation list.");
      diagnostics.template_source = template === state.sendTemplate ? "captured" : "derived";
      diagnostics.endpoint_path = pathOf(template.url);
      const payload = structuredClone(template.payload);
      payload.request_id = requestId;
      payload.conversation_id = conversationId;
      payload.shop_id = numericId(routing.shop_id);
      payload.choice_info = { ...payload.choice_info,
        real_shop_id: isSellerCentreSurface() ? numericId(routing.shop_id) : null };
      payload.to_id = numericId(routing.to_id);
      delete payload.to_shop_id;
      delete payload.biz_id;
      if (value(routing.to_shop_id) !== null) payload.to_shop_id = numericId(routing.to_shop_id);
      payload.biz_id = numericId(routing.biz_id ?? "0");
      if (commandType === "send_text") {
        const text = String(message?.text ?? "").trim();
        if (!text) throw new Error("Reply text is invalid.");
        const providerMessageId = quotedMessageId(message);
        payload.type = "text";
        payload.content = withQuotedMessageId({ text, uid: clientMessageId }, providerMessageId);
      } else if (commandType === "send_image") {
        const providerMessageId = quotedMessageId(message);
        payload.type = "image";
        payload.content = withQuotedMessageId(await uploadImage(message, routing), providerMessageId);
      } else if (commandType === "send_video") {
        payload.type = "video";
        const source = new URL(sendRequestSource()?.url ?? state.sendTemplate.url);
        const headers = new Headers(sendRequestSource()?.init?.headers ?? state.sendTemplate.headers);
        headers.set("content-type", "application/json");
        payload.content = { ...await globalThis.OmnichatShopeeVideo.upload({
          bytes: message.media_bytes, type: message.media_type, region: surfaceProfile().videoRegion,
          deadline: Math.min(deadlineAt, sendStartedAt + 30_000), fetch: state.nativeFetch,
          chatRequest: (action, init) => {
            const url = new URL(`${surfaceProfile().videoPath}/${action}`, source.origin);
            for (const key of authQueryKeys) if (source.searchParams.has(key)) url.searchParams.set(key,source.searchParams.get(key));
            const { vid, ...options } = init;
            if (vid) url.searchParams.set("vid",vid);
            return state.nativeFetch(url.toString(),{...options,headers,credentials:"include"});
          },
        }), uid: clientMessageId };
      } else {
        const providerProductId = String(message?.provider_product_id ?? "").trim();
        const productName = String(message?.product_name ?? "").trim();
        if (!/^\d+$/.test(providerProductId) || !productName) {
          throw new Error("Shopee product is invalid.");
        }
        payload.type = "product";
        payload.content = {
          uid: clientMessageId,
          product_id: numericId(providerProductId),
          shop_id: numericId(routing.shop_id),
          product_name: productName,
        };
      }
      const url = new URL(template.url);
      for (const [field, id] of [["shop_id", routing.shop_id], ["biz_id", routing.biz_id ?? "0"]]) {
        if (url.searchParams.has(field)) url.searchParams.set(field, id);
      }
      if (isSellerCentreSurface()) url.searchParams.delete("uuid");
      else url.searchParams.set("uuid", clientMessageId);
      if (url.pathname !== surfaceProfile().sendPath) {
        throw new Error("Shopee Seller Chat send profile does not match the active surface.");
      }
      if (!isBridgeActive()) return;
      if (!sessionUnchanged()) throw new Error("Shopee session changed. Retry from the connected shop.");
      if (deadlineExpired()) throw new Error("Reply deadline expired before sending.");
      const fieldState = (key) => !Object.hasOwn(payload, key) ? "absent"
        : ["number", "string"].includes(typeof payload[key]) ? typeof payload[key] : "other";
      diagnostics = { ...diagnostics, endpoint_path: url.pathname,
        request_conversation_id: payload.conversation_id,
        client_id_is_uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(payload.content?.uid ?? "")),
        quoted_message_id_state: !Object.hasOwn(payload.content ?? {}, "quoted_msg_id") ? "absent"
          : ["number", "string"].includes(typeof payload.content.quoted_msg_id) ? typeof payload.content.quoted_msg_id : "other",
        ...(commandType === "send_text" ? { text_length: String(payload.content?.text ?? "").length } : {}),
        route_shop_id: routing.shop_id, route_recipient_id: routing.to_id,
        route_recipient_shop_id: routing.to_shop_id, route_business_id: routing.biz_id,
        request_shop_id: payload.shop_id, request_recipient_id: payload.to_id,
        request_recipient_shop_id: payload.to_shop_id, request_business_id: payload.biz_id,
        query_shop_id: url.searchParams.get("shop_id"), query_business_id: url.searchParams.get("biz_id"),
        choice_shop_id: payload.choice_info?.real_shop_id,
        payload_conversation_id_state: fieldState("conversation_id"),
        payload_conversation_matches_route: value(payload.conversation_id) === value(conversationId),
        payload_to_shop_matches_route: value(payload.to_shop_id) === value(routing.to_shop_id),
        payload_biz_matches_route: value(payload.biz_id) === value(routing.biz_id),
        payload_shop_id_state: fieldState("shop_id"), payload_to_id_state: fieldState("to_id"),
        payload_to_shop_id_state: fieldState("to_shop_id"), payload_biz_id_state: fieldState("biz_id"),
        payload_shop_matches_route: value(payload.shop_id) === value(routing.shop_id),
        payload_to_matches_route: value(payload.to_id) === value(routing.to_id),
        ...(url.searchParams.has("shop_id") ? { url_shop_matches_route: value(url.searchParams.get("shop_id")) === value(routing.shop_id) } : {}),
        ...(url.searchParams.has("biz_id") ? { url_biz_matches_route: value(url.searchParams.get("biz_id")) === value(routing.biz_id) } : {}),
        ...(Object.hasOwn(payload.choice_info ?? {}, "real_shop_id")
          ? { choice_shop_matches_route: value(payload.choice_info.real_shop_id) === value(routing.shop_id) } : {}) };
      if (!sessionUnchanged() || !sendIdentityFresh()) throw new Error("Shopee verified session changed or expired before sending.");
      nativeAttempted = true;
      stage("provider_dispatch");
      const providerRequestStarted = globalThis.performance?.now() ?? Date.now();
      let response;
      try { response = await sendThroughSurface(template, url.toString(), payload); }
      finally { diagnostics.provider_request_duration_ms = Math.round((globalThis.performance?.now() ?? Date.now()) - providerRequestStarted); }
      nativeResponseReceived = true;
      if ([401, 403].includes(response?.status)) {
        state.sendVerifiedAt = null;
        state.sendVerifiedMono = null;
        publishSurfaceStatus();
      }
      stage("provider_response");
      if (!sessionUnchanged() || !isBridgeActive()) throw new Error("Shopee session changed after sending. Check Seller Chat before retrying.");
      let body = response;
      if (typeof response?.clone === "function") {
        try {
          body = await response.clone().json();
        } catch (error) {
          logAsyncError("send_response_parse", error);
          body = null;
        }
      }
      if (!sessionUnchanged() || !isBridgeActive()) throw new Error("Shopee session changed after sending. Check Seller Chat before retrying.");
      const providerReason = state.sendErrorsByClientMessageId.get(clientMessageId) ?? shopeeError(body);
      state.sendErrorsByClientMessageId.delete(clientMessageId);
      const nativeCode = [body?.error_code, body?.error]
        .map((code) => typeof code === "string" ? code : Number.isSafeInteger(code) ? String(code) : "")
        .find((code) => /^[a-zA-Z0-9_]{1,64}$/.test(code) && !["0", "success"].includes(code.toLowerCase()));
      diagnostics = { ...diagnostics, ...(nativeCode ? { native_error_code: nativeCode } : {}),
        ...(Number.isInteger(response?.status) && response.status >= 100 && response.status <= 599 ? { http_status: response.status } : {}),
        provider_duration_ms: Math.min(300_000, Math.max(0, Date.now() - sendStartedAt)) };
      if (response?.ok === false || providerReason) {
        providerRejected = true;
        throw new Error(providerReason ?? `Shopee API returned ${response?.status ?? "an error"}.`);
      }
      // Accept only the direct message response with an explicit normal option.
      // An HTTP 200, success code, or message ID alone does not prove acceptance.
      const providerMessageId = typeof body?.id === "string" ? body.id.trim() : "";
      const successfulCode = (value) => value === undefined || value === null
        || value === 0 || value === "0" || value === "success";
      const knownAcceptance = body && typeof body === "object" && !Array.isArray(body)
        && providerMessageId.length > 0 && providerMessageId.length <= 200
        && body.message_option === 0
        && (body.status === undefined || body.status === "normal")
        && (body.msg_tag === undefined || (body.msg_tag && typeof body.msg_tag === "object"
          && body.msg_tag.msg_ui_opt === 0))
        && (body.conversation_id === undefined || body.conversation_id === conversationId)
        && successfulCode(body.error_code) && successfulCode(body.error);
      if (!knownAcceptance) {
        throw new Error("Shopee returned an unrecognized send result. Delivery is uncertain; check Seller Chat before retrying.");
      }
      post({ type: "api_send_result", request_id: requestId, ok: true, execution_stage: "completed", dispatch_started: true, retryable: false, provider_message_id: providerMessageId, diagnostics: { ...diagnostics, confirmation_duration_ms: 0 } });
    } catch (error) {
      diagnostics.provider_duration_ms = Math.min(300_000, Math.max(0, Date.now() - sendStartedAt));
      const providerReason = state.sendErrorsByClientMessageId.get(clientMessageId);
      state.sendErrorsByClientMessageId.delete(clientMessageId);
      diagnostics = { ...diagnostics, ...error?.diagnostics, provider: "shopee", native_attempted: nativeAttempted,
        delivery_uncertain: nativeAttempted && !providerRejected && !providerReason,
        failure_kind: error?.diagnostics?.failure_kind ?? (providerRejected || providerReason ? "provider_rejection"
          : !nativeAttempted ? "pre_dispatch_failure" : nativeResponseReceived ? "unrecognized_response" : "transport_failure") };
      postLog("error", "send_failed", "Provider reply failed. See routing diagnostics.", {
        scope: "send_api", request_id: requestId, conversation_id: conversationId, provider_account_id: accountId,
        ...diagnostics,
      });
      post({ type: "api_send_result", request_id: requestId, ok: false, execution_stage: nativeAttempted ? "provider_dispatch" : "preparation", dispatch_started: nativeAttempted, retryable: false, diagnostics, ...(nativeAttempted && !providerRejected && !providerReason ? { uncertain: true } : {}), error: providerReason ?? (error instanceof Error ? error.message : String(error)) });
    }
  };
  const captureActiveConversation = (request) => {
    const path = pathOf(request.url);
    if (!isHistoryPath(path)) return;
    const match = path.match(/\/conversations\/([^/]+)\/messages$/);
    if (!match) return;
    const conversationId = decodeURIComponent(match[1]);
    if (!conversationId || state.activeConversationId === conversationId) return;
    state.activeConversationId = conversationId;
    post({ type: "active_conversation", conversation_id: conversationId });
  };

  const conversationTime = (conversation) => timeMs(
    conversation?.last_message_time,
  );

  const nextConversationUrl = (currentUrl, body, items) => {
    const url = new URL(currentUrl);
    const nextCursor = firstValue(body ?? {}, ["next_cursor", "nextCursor"])
      ?? firstValue(body?.data ?? {}, ["next_cursor", "nextCursor"]);
    if (nextCursor) {
      url.searchParams.set(
        url.searchParams.has("next_cursor") ? "next_cursor" : "cursor",
        nextCursor,
      );
      return url.toString();
    }
    const limit = Number(url.searchParams.get("limit") ?? url.searchParams.get("page_size"));
    if (!Number.isFinite(limit) || limit <= 0 || items.length !== limit) return null;
    if (url.searchParams.has("offset")) {
      const offset = Number(url.searchParams.get("offset")) || 0;
      url.searchParams.set("offset", String(offset + limit));
      return url.toString();
    }
    if (url.searchParams.has("page")) {
      const page = Number(url.searchParams.get("page")) || 0;
      url.searchParams.set("page", String(page + 1));
      return url.toString();
    }
    return null;
  };

  const nextConversationRequest = async (request, body, items, strict = false) => {
    // Both observed Shopee chat surfaces paginate this POST schema with a string cursor.
    if (request.method === "POST") {
      let payload;
      try { payload = await request.clone().json(); } catch { return null; }
      if (payload && typeof payload === "object" && Object.hasOwn(payload, "next_timestamp_nano")) {
        const cursor = value(items.at(-1)?.next_timestamp_nano);
        if (!cursor || cursor === "0") return null;
        if (cursor === String(payload.next_timestamp_nano)) {
          if (strict) throw Object.assign(new Error("Shopee conversation pagination repeated a cursor."), { reason_code: "invalid_conversation_list" });
          return null;
        }
        return new Request(request.url, {
          ...(await templateFrom(request.clone())).init,
          body: JSON.stringify({ ...payload, next_timestamp_nano: cursor }),
        });
      }
    }
    const nextUrl = nextConversationUrl(request.url, body, items);
    return nextUrl ? new Request(nextUrl, {
      ...(await templateFrom(request.clone())).init,
      ...(request.method !== "GET" && request.method !== "HEAD" ? { body: await request.clone().arrayBuffer() } : {}),
    }) : null;
  };

  const lookupTemplateFrom = async (template) => {
    const lookup = { ...template, init: { ...template.init }, body: template.body?.slice(0) ?? null };
    // This initial cursor is observed in both chat surfaces. Other paging schemes
    // retain their captured values; an exhausted scoped list is never proof of absence.
    if (template.init.method === "POST" && template.body) {
      try {
        const payload = await new Request(template.url, { ...template.init, body: template.body.slice(0) }).json();
        if (payload && Object.hasOwn(payload, "next_timestamp_nano")) {
          lookup.body = await new Blob([JSON.stringify({ ...payload, next_timestamp_nano: "0" })]).arrayBuffer();
        }
      } catch { /* Preserve an opaque provider request without guessing its shape. */ }
    }
    return lookup;
  };

  async function initialRecoveryListTemplate() {
    const template = await lookupTemplateFrom(state.listTemplate);
    if (template.init.method === "GET") {
      const url = new URL(template.url);
      if (url.searchParams.has("offset")) url.searchParams.set("offset", "0");
      url.searchParams.delete("cursor");
      url.searchParams.delete("next_cursor");
      template.url = url.toString();
    }
    return template;
  }

  function metadataProfile(conversation, accountId) {
    const conversationId = value(conversation?.id);
    const id = value(conversation?.to_id);
    if (!conversationId || !id || value(conversation?.shop_id) !== accountId) return null;
    const displayName = value(conversation?.to_name);
    let avatarUrl = "";
    try { const url = new URL(value(conversation?.to_avatar)); if (url.protocol === "https:") avatarUrl = url.toString(); } catch { /* Optional metadata. */ }
    return { conversation_id: conversationId, id, provider_account_id: accountId,
      ...(displayName ? { display_name: displayName } : {}), ...(avatarUrl ? { avatar_url: avatarUrl } : {}) };
  }

  async function fetchConversationPage(requestUrl = state.listTemplate.url, accountId = null, publish = true, sendLookup = false, deadlineAt = Infinity, strict = false) {
    const request = requestUrl instanceof Request ? requestUrl : new Request(requestUrl, {
      ...state.listTemplate.init,
      body: state.listTemplate.body?.slice(0),
    });
    const body = await (sendLookup ? fetchProviderJson(request.clone(), undefined, deadlineAt - Date.now()) : recoveryFetchJson(request.clone()));
    if ((!Array.isArray(body) && ![
      body?.conversations, body?.items, body?.data?.conversations, body?.data?.items, body?.data,
    ].some(Array.isArray) || shopeeError(body))) {
      throw Object.assign(new Error("Shopee returned an invalid conversation list."), { reason_code: "invalid_conversation_list" });
    }
    const allItems = conversationItems(body);
    mergeAccounts(accountsFromPayload(body), null, publish);
    captureProfiles(allItems);
    const items = accountId
      ? allItems.filter((conversation) => String(conversation?.shop_id ?? "").trim() === accountId)
      : allItems;
    return {
      items,
      raw_count: allItems.length,
      raw_items: allItems,
      next: await nextConversationRequest(request, body, allItems, strict),
    };
  }

  async function fetchConversations(publish = true) {
    return (await fetchConversationPage(state.listTemplate.url, null, publish)).items;
  }

  async function fetchConversationPages({
    requiredIds = null,
    accountId = null,
    sendLookup = false,
    deadlineAt = Infinity,
    onProgress = null,
    metadata = null,
    checkpointMs = 0,
  } = {}) {
    const conversations = [];
    const seenIds = new Set();
    const required = requiredIds ? new Set(requiredIds) : null;
    const template = sendLookup
      ? state.lookupListTemplate ?? await lookupTemplateFrom(state.listTemplate)
      : await initialRecoveryListTemplate();
    let url = new Request(template.url, { ...template.init, body: template.body?.slice(0) });
    // Live older-direction POST lists are descending by last activity. Only use
    // that shortcut while every observed row confirms the contract (including
    // other shops); unknown/pinned/unordered rows disable it for this scan.
    let orderedOlder = false;
    if (!sendLookup && checkpointMs > 0 && url.method === "POST") {
      try {
        const payload = await url.clone().json();
        orderedOlder = payload?.direction === "older" && Object.hasOwn(payload, "next_timestamp_nano");
      } catch { /* Opaque/unknown list schemes require a complete scan. */ }
    }
    let previousActivity = Infinity;
    let firstPage = [];
    const seenPages = new Set();
    let exhausted = false;
    let pages = 0;
    let stopReason = "scoped_end";
    while (url) {
      if (sendLookup && Date.now() >= deadlineAt) throw new Error("Reply deadline expired before sending.");
      const pageKey = url instanceof Request
        ? `${url.url}:${await url.clone().text()}` : url;
      if (seenPages.has(pageKey)) {
        if (!sendLookup) throw Object.assign(new Error("Shopee conversation pagination repeated a page."), { reason_code: "invalid_conversation_list" });
        stopReason = "repeated_page"; break;
      }
      seenPages.add(pageKey);
      onProgress?.("loading_conversations", pages);
      const page = await fetchConversationPage(url, accountId, true, sendLookup, deadlineAt, !sendLookup);
      pages += 1;
      let allOlder = page.raw_items.length > 0;
      if (orderedOlder) for (const item of page.raw_items) {
        const activity = conversationTime(item);
        if (!(activity > 0) || item?.pinned !== false || activity > previousActivity) orderedOlder = false;
        if (!(activity < checkpointMs)) allOlder = false;
        previousActivity = activity;
      }
      onProgress?.("checking_conversations", pages);
      exhausted = !page.next;
      if (!firstPage.length) firstPage = page.items;
      let added = 0;
      for (const conversation of page.items) {
        const id = String(conversation?.id ?? "");
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);
        conversations.push(conversation);
        required?.delete(id);
        added += 1;
      }
      if (metadata?.collecting) {
        if (Date.now() >= metadata.deadlineAt) { metadata.partial = true; metadata.collecting = false; }
        else for (const conversation of page.items) {
          const id = value(conversation?.id);
          if (!id || metadata.seen.has(id)) continue;
          if (metadata.seen.size >= 100 || Date.now() >= metadata.deadlineAt) { metadata.partial = true; metadata.collecting = false; continue; }
          metadata.seen.add(id);
          const profile = metadataProfile(conversation, accountId);
          if (profile) metadata.profiles.push(profile);
        }
        if (metadata.seen.size >= 100) {
          metadata.collecting = false;
          if (page.next) metadata.partial = true;
        }
      }
      const needsMetadata = metadata?.collecting === true;
      if (sendLookup && required && !needsMetadata
        && (required.size === 0 || [...required].every((id) => routeComplete(cachedRoute(id, accountId))))) {
        stopReason = "target_found"; break;
      }
      if (orderedOlder && allOlder && !needsMetadata && (!required || required.size === 0)) {
        stopReason = "checkpoint_reached"; break;
      }
      if (!page.next || (!added && !page.raw_count)) break;
      url = page.next;
    }
    return { conversations, firstPage, exhausted, pages, stopReason };
  }

  // Late attachment can miss page-load traffic. Reuse only known read endpoints
  // already observed on this origin; never replay a send or a POST list request.
  async function initializeSender() {
    if (state.sendTemplate || sendRequestSource() || !state.currentAccountId) return;
    if (senderInitializationPromise) return senderInitializationPromise;
    const epoch = state.routeSessionEpoch;
    const operation = (async () => {
      const entries = globalThis.performance?.getEntriesByType?.("resource") ?? [];
      const urls = [...new Set(entries.map(entry => entry.name))].reverse();
      const candidate = urls.find(name => {
        try {
          const url = new URL(name);
          return url.origin === window.location.origin
            && (isHistoryPath(url.pathname) || ["/webchat/api/workbenchapi/v1.2/mini/shop/setting",
              "/webchat/api/v1.2/mini/user/setting", "/webchat/api/v1.2/shop_list"].includes(url.pathname))
            && (!url.searchParams.has("shop_id") || url.searchParams.get("shop_id") === state.currentAccountId);
        } catch { return false; }
      });
      if (!candidate) {
        postLog("debug", "sender_initialization_waiting", "Waiting for Shopee request configuration.", {});
        return;
      }
      const request = new Request(candidate, { method: "GET", credentials: "include" });
      const body = await fetchProviderJson(request, undefined, 5_000);
      const failed = body?.error || (body?.error_code !== undefined && ![0, "0", null].includes(body.error_code));
      const valid = isHistoryPath(new URL(request.url).pathname)
        ? Array.isArray(body) || Array.isArray(body?.messages) || Array.isArray(body?.data?.messages)
        : value(providerAdapter.currentAccountFromPayload(body)?.provider_account_id) === state.currentAccountId;
      if (failed || !valid) throw new Error("Shopee initialization read did not confirm usable request configuration.");
      if (!sessionIsCurrent(epoch) || state.sendTemplate || sendRequestSource()) return;
      // Request configuration is for sending only, not a recovered history cursor.
      const template = await templateFrom(request);
      if (!sessionIsCurrent(epoch)) return;
      state.senderReadTemplate = template;
      publishSurfaceStatus();
    })();
    senderInitializationPromise = operation;
    try { await operation; }
    finally { if (senderInitializationPromise === operation) senderInitializationPromise = null; }
  }

  async function detectCurrentAccount(requestId) {
    try {
      await discoverAccounts();
      const account = state.accountsById.get(state.currentAccountId);
      if (!account) throw new Error("Log in to Shopee to detect the current shop.");
      post({ type: "accounts_detected", accounts: [account], request_id: requestId });
    } catch (error) {
      logAsyncError("account_detection", error);
      post({ type: "account_detection_failed", request_id: requestId, error: String(error) });
    }
  }

  async function fetchHistory(conversation, cursor, onPage, sinceFloorMs = 0, onProgress = null, {
    fetchJson = recoveryFetchJson, expectedLatestId = null, isCurrent = isBridgeActive,
    requestId = null, providerAccountId = state.currentAccountId,
    maxMessages = null, untilMs = Infinity,
  } = {}) {
    const sinceMs = Math.max(sinceFloorMs, timeMs(cursor?.event_timestamp));
    const seenIds = new Set();
    let parsed = 0;
    let queued = 0;
    let latestCursor = null;
    let sawExpectedLatest = !expectedLatestId;
    let captured = 0;
    let offset = "0";
    const diagnostics = { diagnostic_version: 1, provider: "shopee", operation: "poll",
      conversation_id: String(conversation.id), provider_account_id: providerAccountId,
      request_id: requestId, expected_latest_message_id: expectedLatestId,
      cursor_message_id: cursor?.message_id ?? null, since_ms: sinceMs };
    try {
      for (let page = 0; ; page += 1) {
        const template = state.historyTemplate ?? state.getTemplate;
        if (!template) throw Object.assign(new Error("Shopee message history is still initializing. Refresh Seller Chat."), { reason_code: "history_not_ready" });
        onProgress?.("fetching_messages");
        delete diagnostics.page_count;
        delete diagnostics.first_message_id;
        delete diagnostics.last_message_id;
        Object.assign(diagnostics, { stage: "history_fetch", page_index: page, page_offset: offset });
        const body = await fetchJson(sellerCentreHistoryRequest(conversation, template, offset));
        if (!isCurrent()) return { parsed, queued, latestCursor, complete: false };
        if (!Array.isArray(body) && ![body?.conversations, body?.items, body?.data?.conversations, body?.data?.items, body?.data].some(Array.isArray)) {
          throw Object.assign(new Error("Shopee returned invalid message history."), { reason_code: "invalid_message_history" });
        }
        const pageMessages = Array.isArray(body) ? body : conversationItems(body);
        Object.assign(diagnostics, { page_count: pageMessages.length,
          first_message_id: messageIdOf(pageMessages[0]) ?? null,
          last_message_id: messageIdOf(pageMessages.at(-1)) ?? null });
        if (pageMessages.some((message) => messageIdOf(message) === expectedLatestId)) sawExpectedLatest = true;
        const unseen = pageMessages.filter((message) => {
          const id = messageIdOf(message);
          if (!id || seenIds.has(id)) return false;
          seenIds.add(id);
          return true;
        });
        if (pageMessages.length && !unseen.length) {
          throw Object.assign(new Error("Shopee message history pagination repeated a page."), { reason_code: "invalid_message_history" });
        }
        onProgress?.("fetching_messages");
        const currentMessages = unseen.filter((message) =>
          timeMs(message.created_timestamp ?? message.created_at) >= sinceMs
            && timeMs(message.created_timestamp ?? message.created_at) <= untilMs)
          .sort((left, right) => timeMs(right.created_timestamp ?? right.created_at)
            - timeMs(left.created_timestamp ?? left.created_at))
          .slice(0, maxMessages === null ? undefined : Math.max(0, maxMessages - captured));
        if (currentMessages.length) {
          diagnostics.stage = "history_persistence";
          const acknowledgement = await onPage(currentMessages, page);
          if (!isCurrent()) return { parsed, queued, latestCursor, complete: false };
          captured += currentMessages.length;
          parsed += acknowledgement.parsed ?? 0;
          queued += acknowledgement.queued ?? 0;
          const candidate = acknowledgement.latest_cursor;
          if (candidate && (!latestCursor || timeMs(candidate.event_timestamp) > timeMs(latestCursor.event_timestamp)
            || (timeMs(candidate.event_timestamp) === timeMs(latestCursor.event_timestamp)
              && String(candidate.message_id) > String(latestCursor.message_id)))) {
            latestCursor = candidate;
          }
        }
        const oldest = pageMessages.reduce((value, message) => {
          const candidate = timeMs(message.created_timestamp ?? message.created_at);
          return candidate && candidate < value ? candidate : value;
        }, Number.POSITIVE_INFINITY);
        // Include the whole timestamp boundary; provider IDs do not encode order.
        if ((maxMessages !== null && captured >= maxMessages) || pageMessages.length < HISTORY_LIMIT || oldest < sinceMs) break;
        // Shopee uses the final message ID as an exclusive older-page cursor.
        const nextOffset = messageIdOf(pageMessages.at(-1));
        if (!nextOffset || String(nextOffset) === offset) {
          throw Object.assign(new Error("Shopee history cursor did not advance."), { reason_code: "invalid_message_history" });
        }
        offset = String(nextOffset);
      }
      diagnostics.stage = "history_completeness";
      if (!sawExpectedLatest) {
        throw Object.assign(new Error("Shopee message history has not reached its latest summary."), { reason_code: "invalid_message_history" });
      }
      return { parsed, queued, latestCursor, complete: true };
    } catch (error) {
      error.diagnostics = { ...error.diagnostics, ...diagnostics };
      throw error;
    }
  }

  async function recover(requestId, checkpoint = {}) {
    if (!isBridgeActive()) return;
    if (state.recoveryInFlight) {
      post({ type: "recovery_complete", request_id: requestId, ok: false, error: "Recovery is already running." });
      return;
    }
    const accountId = value(checkpoint?.provider_account_id);
    const recoveryEpoch = state.recoveryEpoch;
    const assertSessionUnchanged = () => {
      if (state.recoveryEpoch !== recoveryEpoch
        || (state.currentAccountId && state.currentAccountId !== accountId)) {
        throw Object.assign(new Error("Shopee session changed. Retry sync for the open shop."), { reason_code: "session_changed" });
      }
    };
    state.recoveryInFlight = true;
    state.recoveryRequestId = requestId;
    state.recoveryAbortController = new AbortController();
    const startedAt = Date.now();
    const metadata = checkpoint.refresh_metadata === true
      ? { deadlineAt: startedAt + 30_000, seen: new Set(), profiles: [], collecting: true, partial: false, account: null } : null;
    let parsed = 0;
    let queued = 0;
    let checked = 0;
    let recoveryContext = { stage: "checkpoint_load" };
    try {
      // Finish any active page scan before using the same durable coverage.
      await waitForSellerCentreCapture(requestId, state.recoveryAbortController.signal);
      assertSessionUnchanged();
      const current = await loadRecoveryCheckpoint(`${requestId}:checkpoint`, accountId);
      assertSessionUnchanged();
      checkpoint = { ...checkpoint, ...current };
      postLog("info", "recovery_started", "Shopee recovery started.", {
        provider_account_id: accountId,
        current_provider_account_id: state.currentAccountId ?? null,
        checkpoint_present: Boolean(checkpoint?.watermark),
      });
      recoveryContext.stage = "provider_identity";
      await ensureSellerCentreChatOpen();
      const verifiedAccount = await verifySessionAccount(accountId);
      if (metadata) {
        if (Date.now() < metadata.deadlineAt) metadata.account = verifiedAccount;
        else metadata.partial = true;
      }
      assertSessionUnchanged();
      await waitForTemplate();
      assertSessionUnchanged();
      const watermarkMs = timeMs(checkpoint?.watermark);
      const bootstrap = !(watermarkMs > 0);
      const bootstrapStartedAt = timeMs(checkpoint?.bootstrap?.started_at) || startedAt;
      const defaultSinceMs = bootstrap ? bootstrapStartedAt - INITIAL_SYNC_LOOKBACK_MS : watermarkMs;
      const historyDays = Number(checkpoint?.history_days);
      const historySinceMs = Number(checkpoint?.history_since_ms);
      const historyIds = Array.isArray(checkpoint?.history_conversation_ids)
        ? checkpoint.history_conversation_ids.map((id) => String(id).trim()).filter(Boolean)
        : [];
      const historyBackfill = checkpoint?.history_backfill && typeof checkpoint.history_backfill === "object"
        ? checkpoint.history_backfill
        : {};
      const historyActive = Number.isInteger(historyDays) && historyDays >= 1
        && Number.isFinite(historySinceMs) && historySinceMs > 0;
      const historyWindow = historyActive && historyIds.length === 0
        && (Number(checkpoint?.history_window_days) || 0) < historyDays;
      const deepIds = historyActive
        ? historyIds.filter((id) => (Number(historyBackfill[id]) || 0) < historyDays)
        : [];
      const frozenBootstrap = Array.isArray(checkpoint?.bootstrap?.conversations)
        ? checkpoint.bootstrap.conversations
        : [];
      const pageRequired = deepIds;
      recoveryContext.stage = "conversation_list_fetch";
      const pages = await fetchConversationPages({
        metadata,
        checkpointMs: historyWindow ? historySinceMs : Math.max(defaultSinceMs, watermarkMs),
        requiredIds: pageRequired.length ? pageRequired : null,
        accountId,
        onProgress: (phase, conversationPages) => {
          assertSessionUnchanged();
          post({ type: "recovery_phase", request_id: requestId, provider_account_id: accountId,
            phase, conversation_pages: conversationPages });
        },
      });
      assertSessionUnchanged();
      const sorted = [...pages.conversations]
        .sort((left, right) => conversationTime(right) - conversationTime(left));
      let recoveryConversations = sorted;
      if (bootstrap && !historyWindow && deepIds.length === 0) {
        if (checkpoint?.bootstrap?.started_at) {
          const liveById = new Map(sorted.map(conversation => [String(conversation.id), conversation]));
          recoveryConversations = frozenBootstrap.map(conversation => liveById.get(String(conversation.id)) ?? conversation);
        } else {
          recoveryConversations = sorted.slice(0, INITIAL_SYNC_MAX_CONVERSATIONS);
          const bootstrapRequestId = `${requestId}:bootstrap`;
          const acknowledged = waitForAcknowledgement(bootstrapRequestId);
          post({ type: "recovery_bootstrap", request_id: bootstrapRequestId, provider_account_id: accountId,
            conversations: recoveryConversations, started_at: new Date(bootstrapStartedAt).toISOString() });
          const result = await recoveryAcknowledgement(acknowledged, "bootstrap_save", requestId, accountId, "Could not save bootstrap state.");
        }
      }
      const nextWatermarkMs = bootstrap && !historyWindow && deepIds.length === 0 ? bootstrapStartedAt : startedAt;
      const cursors = checkpoint?.conversations ?? {};
      const classify = (conversation) => {
        const cursor = cursors[String(conversation.id)];
        const cursorMs = timeMs(cursor?.event_timestamp);
        const summaryMs = conversationTime(conversation);
        const latestId = latestMessageIdOf(conversation);
        if (historyWindow) {
          const summaryMs = conversationTime(conversation);
          if (summaryMs && summaryMs < historySinceMs) {
            return { decision: "skip", reason: "older_than_history_window", cursor };
          }
          return { decision: "history_job", reason: "configured_history_window", cursor, historyWindow: true };
        }
        if (deepIds.includes(String(conversation.id))) {
          return { decision: "history_job", reason: "configured_history", cursor, deep: true };
        }
        if (summaryMs && summaryMs < defaultSinceMs) {
          return { decision: "skip", reason: bootstrap ? "older_than_initial_window" : "summary_older_than_checkpoint", cursor };
        }
        if (bootstrap) return { decision: "history_job", reason: "bootstrap", cursor };
        if (!summaryMs) return { decision: "probe", reason: "missing_summary_time", cursor };
        if (!cursorMs) {
          return summaryMs >= watermarkMs
            ? { decision: "history_job", reason: "new_conversation", cursor }
            : { decision: "skip", reason: "summary_older_than_checkpoint", cursor };
        }
        if (summaryMs > cursorMs) return { decision: "history_job", reason: "summary_newer", cursor };
        if (summaryMs < cursorMs) return { decision: "skip", reason: "summary_older_than_cursor", cursor };
        if (latestId && cursor.message_id && latestId === String(cursor.message_id)) {
          return { decision: "skip", reason: "same_cursor_message", cursor };
        }
        return latestId && cursor.message_id
          ? { decision: "history_job", reason: "same_timestamp_new_message", cursor }
          : { decision: "probe", reason: "same_timestamp_unknown_message", cursor };
      };
      const classified = recoveryConversations.map((conversation) => ({
        conversation,
        ...classify(conversation),
      }));
      post({
        type: "sync_plan",
        request_id: requestId,
        provider_account_id: accountId,
        mode: bootstrap ? "bootstrap" : "incremental",
        checkpoint: watermarkMs ? new Date(watermarkMs).toISOString() : null,
        conversations: classified.slice(0, 10).map(({ conversation, cursor, decision, reason }) => {
          const cursorMs = timeMs(cursor?.event_timestamp);
          const summaryMs = conversationTime(conversation);
          return {
            conversation_id: String(conversation.id ?? ""),
            summary_timestamp: summaryMs ? new Date(summaryMs).toISOString() : null,
            cursor_timestamp: cursorMs ? new Date(cursorMs).toISOString() : null,
            cursor_message_id: cursor?.message_id ? String(cursor.message_id) : null,
            decision,
            reason,
          };
        }),
      });
      const probes = classified.filter(({ decision }) => decision === "probe");
      const recoveryJobs = classified.filter(({ decision }) => decision === "history_job");
      const totalConversations = probes.length + recoveryJobs.length;
      const reasons = classified.reduce((counts, { reason }) => {
        const key = `reason_${reason}`;
        counts[key] = (counts[key] ?? 0) + 1;
        return counts;
      }, {});
      postLog("info", "recovery_plan", "Shopee recovery plan prepared.", {
        candidates: classified.length,
        history_jobs: recoveryJobs.length,
        probes: probes.length,
        skipped: classified.filter(({ decision }) => decision === "skip").length,
        ...reasons,
      });
      let completedConversations = 0;
      if (totalConversations) {
        post({ type: "recovery_progress", request_id: requestId, provider_account_id: accountId, completed_conversations: completedConversations, total_conversations: totalConversations });
      }
      for (const item of [...probes, ...recoveryJobs]) {
        assertSessionUnchanged();
        const { conversation, cursor, decision } = item;
        recoveryContext = { conversation_id: String(conversation.id), stage: "history_fetch",
          expected_latest_message_id: latestMessageIdOf(conversation), cursor_message_id: cursor?.message_id ?? null };
        checked += 1;
        postLog("debug", "conversation_started", "Checking one conversation for missed messages.", {
          position: checked,
          total: probes.length + recoveryJobs.length,
          decision,
        });
        const deep = item.deep === true;
        const windowJob = item.historyWindow === true;
        const history = await fetchHistory(
          conversation,
          deep || windowJob ? null : cursor,
          async (messages, page) => {
            assertSessionUnchanged();
            const batchRequestId = `${requestId}:${conversation.id}:${page}`;
            const acknowledged = waitForAcknowledgement(batchRequestId);
            post({ type: "recovery_batch", request_id: batchRequestId, provider_account_id: accountId, body: messages });
            const acknowledgement = await recoveryAcknowledgement(acknowledged, "recovery_batch_persist", requestId, accountId, "Could not queue recovered messages.");
            return acknowledgement;
          },
          deep || windowJob ? historySinceMs : defaultSinceMs,
          (phase) => {
            assertSessionUnchanged();
            post({ type: "recovery_phase", request_id: requestId, provider_account_id: accountId,
              phase, conversation_id: String(conversation.id), conversation_pages: pages.pages,
              completed_conversations: completedConversations, total_conversations: totalConversations });
          },
          { expectedLatestId: latestMessageIdOf(conversation), requestId, providerAccountId: accountId,
            maxMessages: bootstrap && !deep && !windowJob ? INITIAL_SYNC_MAX_MESSAGES_PER_CONVERSATION : null,
            untilMs: bootstrap && !deep && !windowJob ? bootstrapStartedAt : Infinity },
        );
        if (!history.complete) {
          throw Object.assign(new Error("Shopee message history has not reached its latest summary."), { reason_code: "invalid_message_history" });
        }
        if (deep) {
          recoveryContext.stage = "history_backfill";
          const backfillRequestId = `${requestId}:${conversation.id}:history`;
          post({
            type: "history_backfill",
            request_id: backfillRequestId,
            provider_account_id: accountId,
            conversation_id: String(conversation.id),
            history_days: historyDays,
          });
          const backfillAcknowledgement = await recoveryAcknowledgement(waitForAcknowledgement(backfillRequestId), "history_backfill_save", requestId, accountId, "Could not save history backfill.");
          checkpoint.history_backfill = {
            ...(checkpoint.history_backfill ?? {}),
            [String(conversation.id)]: historyDays,
          };
          postLog("info", "history_backfill_completed", "Configured conversation history was loaded.", {
            provider_account_id: accountId,
            conversation_id: String(conversation.id),
            history_days: historyDays,
          });
        }
        parsed += history.parsed;
        queued += history.queued;
        const summaryMs = conversationTime(conversation);
        const completedCursor = history.latestCursor
          ?? cursor
          ?? (summaryMs ? {
            event_timestamp: new Date(summaryMs).toISOString(),
            message_id: "",
          } : null);
        if (completedCursor) {
          recoveryContext.stage = "checkpoint_save";
          const cursorRequestId = `${requestId}:${conversation.id}:cursor`;
          post({
            type: "recovery_cursor",
            request_id: cursorRequestId,
            provider_account_id: accountId,
            conversation_id: String(conversation.id),
            cursor: completedCursor,
          });
          const acknowledgement = await recoveryAcknowledgement(waitForAcknowledgement(cursorRequestId), "cursor_save", requestId, accountId, "Could not save sync cursor.");
        }
        completedConversations += 1;
        post({ type: "recovery_phase", request_id: requestId, provider_account_id: accountId,
          phase: "conversation_complete", conversation_id: String(conversation.id), conversation_pages: pages.pages,
          completed_conversations: completedConversations, total_conversations: totalConversations });
        post({ type: "recovery_progress", request_id: requestId, provider_account_id: accountId, completed_conversations: completedConversations, total_conversations: totalConversations });
        postLog("debug", "conversation_completed", "Conversation recovery check completed.", {
          position: checked,
          parsed: history.parsed,
          queued: history.queued,
          decision,
        });
      }
      assertSessionUnchanged();
      const recoveredDeepIds = new Set(
        (checkpoint.history_backfill && typeof checkpoint.history_backfill === "object"
          ? Object.keys(checkpoint.history_backfill)
          : []
        ),
      );
      if (historyWindow) {
        const windowRequestId = `${requestId}:history-window`;
        post({
          type: "history_window",
          request_id: windowRequestId,
          provider_account_id: accountId,
          history_days: historyDays,
        });
        const windowAcknowledgement = await recoveryAcknowledgement(waitForAcknowledgement(windowRequestId), "history_window_save", requestId, accountId, "Could not save history window.");
        checkpoint.history_window_days = historyDays;
        postLog("info", "history_window_completed", "Configured history window was loaded.", {
          provider_account_id: accountId,
          history_days: historyDays,
        });
      }
      for (const id of deepIds) {
        if (recoveredDeepIds.has(id) || (Number(historyBackfill[id]) || 0) >= historyDays) continue;
        postLog("warn", "history_conversation_skipped", "Configured history conversation was not in the chat list.", {
          provider_account_id: accountId,
          conversation_id: id,
        });
      }
      assertSessionUnchanged();
      const completionRequestId = `${requestId}:complete`;
      const completion = waitForAcknowledgement(completionRequestId);
      post({ type: "recovery_scan_complete", request_id: completionRequestId, provider_account_id: accountId,
        watermark: new Date(nextWatermarkMs).toISOString() });
      const completed = await recoveryAcknowledgement(completion, "scan_checkpoint_save", requestId, accountId, "Could not save recovery checkpoint.");
      assertSessionUnchanged();
      if (isSellerCentreSurface()) resetPollGap(Date.now());
      post({
        type: "recovery_complete",
        request_id: requestId,
        provider_account_id: accountId,
        ok: true,
        recovered: parsed,
        queued,
        conversations_checked: checked,
        duration_ms: Date.now() - startedAt,
        ...(metadata ? { metadata: { ok: Boolean(metadata.account), account: metadata.account,
          profiles: metadata.profiles, partial: metadata.partial } } : {}),
        watermark: Number.isFinite(nextWatermarkMs)
          ? new Date(nextWatermarkMs).toISOString()
          : checkpoint?.watermark ?? null,
      });
    } catch (error) {
      if (state.recoveryEpoch !== recoveryEpoch) {
        post({
          type: "recovery_complete",
          request_id: requestId,
          provider_account_id: accountId,
          ok: false,
          reason_code: "superseded",
          error: "Recovery was superseded by a bridge reconnect.",
        });
        return;
      }
      // Content owns the recovery outcome log. Keep diagnostic fields bounded;
      // preserve the existing UI error separately.
      const status = error?.http_status;
      const reasonCode = ["provider_timeout", "provider_rejected", "queue_ack_timeout", "invalid_conversation_list", "invalid_message_history",
        "history_not_ready", "session_changed", "persistence_failed"].includes(error?.reason_code) ? error.reason_code : "recovery_failed";
      post({ type: "recovery_complete", request_id: requestId, provider_account_id: accountId,
        ok: false, error: String(error), reason_code: reasonCode, conversations_checked: checked,
        duration_ms: Date.now() - startedAt,
        diagnostics: { ...recoveryContext, ...error?.diagnostics, diagnostic_version: 1, provider: "shopee", operation: "recovery",
          ...(Number.isInteger(status) && status >= 100 && status <= 599 ? { http_status: status } : {}),
          timed_out: error?.name === "TimeoutError",
          ...(reasonCode === "provider_rejected" ? { failure_kind: "provider_rejection" } : {}),
          ...(reasonCode === "provider_timeout" ? { failure_kind: "transport_failure" } : {}),
          error_name: ["Error", "TypeError", "AbortError", "TimeoutError", "SyntaxError"].includes(error?.name) ? error.name : "Error",
        } });
    } finally {
      if (state.recoveryEpoch === recoveryEpoch && state.recoveryRequestId === requestId) {
        state.recoveryInFlight = false;
        state.recoveryRequestId = null;
        state.recoveryAbortController = null;
      }
    }
  }

  {
    fetchBeforeBridge = window.fetch;
    const originalFetch = state.nativeFetch;
    observedFetch = async (input, init) => {
      if (!isBridgeActive()) return originalFetch(input, init);
      // Constructing a Request from a POST Request transfers its body. Observe a
      // copy so Shopee can still send the original conversation-list request.
      const request = new Request(input instanceof Request && input.body ? input.clone() : input, init);
      const path = pathOf(request.url);
      const loginRequest = path === surfaceProfile().loginPath ? request.clone() : null;
      const requestSessionEpoch = state.routeSessionEpoch;
      if (isSendPath(path) && request.method === "POST") {
        void observeAsync("send_template_capture", () => captureSendTemplate(request, requestSessionEpoch));
      }
      const response = await originalFetch(input, init);
      if (!sessionIsCurrent(requestSessionEpoch)) return response;
      if ((response.status === 401 && (path.startsWith("/webchat/api/") || path === surfaceProfile().loginPath))
        || (response.status === 403 && path === surfaceProfile().loginPath)) {
        captureSessionAccount(null);
        return response;
      }
      if (isSendPath(path) && request.method === "POST") {
        await captureShopeeSendError(request, response, requestSessionEpoch);
      }
      if (request.method === "GET") {
        captureActiveConversation(request);
        if (isHistoryPath(path)) {
          void observeAsync("history_template", () => templateFrom(request).then((template) => {
            if (!sessionIsCurrent(requestSessionEpoch)) return;
            state.historyTemplate = template;
            state.getTemplate ??= template;
            publishSurfaceStatus();
            postLog("info", "history_template_ready", "Shopee message-history request template captured.");
          }));
        }
      }
      if (path.startsWith("/webchat/api/") && request.method === "GET" && !state.getTemplate) {
        void observeAsync("history_template", () => templateFrom(request).then((template) => {
          if (!sessionIsCurrent(requestSessionEpoch)) return;
          state.getTemplate = template;
          publishSurfaceStatus();
          postLog("info", "history_template_ready", "Shopee history request template captured.");
        }));
      }
      if (isListPath(path)) {
        void observeAsync("conversation_template", () => templateFrom(request).then(async (template) => {
          const lookupTemplate = await lookupTemplateFrom(template);
          if (!sessionIsCurrent(requestSessionEpoch)) return;
          const firstCapture = !state.listTemplate;
          state.listTemplate = template;
          state.lookupListTemplate = lookupTemplate;
          startSellerCentrePolling();
          publishSurfaceStatus();
          if (firstCapture) postLog("info", "list_template_ready", "Shopee conversation-list request template captured.");
          startAutomaticAccountDiscovery();
        }));
        if (isSellerCentreSurface()) {
          void observeAsync("seller_centre_conversation_capture", () => captureSellerCentreConversationList(response, requestSessionEpoch));
        } else {
          captureAccounts(response, requestSessionEpoch);
        }
      } else if (surfaceProfile().loginPath && path === surfaceProfile().loginPath) {
        captureAccount(response, loginRequest, requestSessionEpoch);
      } else if (isSellerCentreSurface() && path === "/webchat/api/workbenchapi/v1.2/mini/shop/setting") {
        captureAccount(response, null, requestSessionEpoch);
      } else if (isSellerCentreSurface() && path === surfaceProfile().syncPath && request.method === "POST") {
        state.pollingConnected = response.ok;
        if (response.status === 403) state.lastSuccessfulSellerCentrePollAt = null;
        if (!response.ok) state.sellerCentrePollOutcome = response.status >= 500 ? "unknown" : "failed";
        if (state.pollingConnected) {
          state.pollingConnectedAt ??= new Date().toISOString();
          state.lastProviderCheckAt = new Date().toISOString();
        }
        publishSurfaceStatus();
        void observeAsync("seller_centre_sync_response", async () => {
          const body = await response.clone().json();
          if (!sessionIsCurrent(requestSessionEpoch)) return;
          if (body?.have_new_msg) await refreshSellerCentreConversations();
        });
      }
      return response;
    };
    Object.defineProperty(observedFetch, "__omnichatRealtimeBridge", { value: true });
    Object.defineProperty(observedFetch, "__omnichatRealtimeBridgeSource", { value: SOURCE });
    window.fetch = observedFetch;
  }

  // Identity discovery is independent of conversation traffic. The popup uses
  // the same discoverAccounts request, joining an active check or retrying it.
  if (!state.currentAccountId) startAutomaticAccountDiscovery();

  const detachObservedSocket = () => {
    if (!observedSocket || !socketListeners) return;
    const removeListener = observedSocket.off ?? observedSocket.removeListener;
    if (typeof removeListener === "function") {
      for (const [event, listener] of Object.entries(socketListeners)) {
        try {
          removeListener.call(observedSocket, event, listener);
        } catch {
          // Socket cleanup is best effort; the generation guard keeps stale handlers inert.
        }
      }
    }
    observedSocket = null;
    socketListeners = null;
  };

  function observeSocket(requestId = null) {
    if (!isBridgeActive()) return;
    if (isSellerCentreSurface()) {
      publishSurfaceStatus(requestId);
      return;
    }
    const socket = window.__CHAT_GLOBAL__?.socket;
    if (!socket?.on) {
      detachObservedSocket();
      state.socket = null;
      state.lastProviderCheckAt = null;
      publishSurfaceStatus(requestId);
      return;
    }
    const connected = typeof socket.connected === "boolean" ? socket.connected : true;
    if (connected) state.lastProviderCheckAt = new Date().toISOString();
    if (state.socket === socket && observedSocket === socket) {
      publishSurfaceStatus(requestId);
      return;
    }
    detachObservedSocket();
    state.socket = socket;
    observedSocket = socket;
    publishSurfaceStatus(requestId);
    if (document.documentElement) {
      document.documentElement.dataset.omnichatRealtime = connected ? "connected" : "disconnected";
    }
    if (connected) {
      post({ type: "socket_connected" });
      postLog("info", "socket_connected", "Shopee realtime socket connected.");
    }
    const onConnect = () => {
      if (!isBridgeActive() || observedSocket !== socket) return;
      if (document.documentElement) document.documentElement.dataset.omnichatRealtime = "connected";
      state.lastProviderCheckAt = new Date().toISOString();
      post({ type: "socket_connected" });
      publishSurfaceStatus();
    };
    const onDisconnect = () => {
      if (!isBridgeActive() || observedSocket !== socket) return;
      if (document.documentElement) document.documentElement.dataset.omnichatRealtime = "disconnected";
      publishSurfaceStatus();
    };
    const onMessage = (event) => {
      if (!isBridgeActive() || observedSocket !== socket) return;
      const envelope = event?.data ?? event;
      if (envelope?.message_type !== "message") return;
      try {
        const body = typeof envelope.message_content === "string"
          ? JSON.parse(envelope.message_content)
          : envelope.message_content;
        const messages = messageItems(body);
        if (messages.length) emitRealtimeMessages(messages, "realtime_socket");
        else post({ type: "realtime_event", body, capture_method: "realtime_socket" });
      } catch (error) {
        logAsyncError("socket_message", error);
      }
    };
    socketListeners = { connect: onConnect, disconnect: onDisconnect, message: onMessage };
    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    socket.on("message", onMessage);
  }

  if (isSellerCentreSurface() && state.listTemplate) startSellerCentrePolling();
  void observeAsync("socket_observer", observeSocket);
  const onPageSessionChange = () => { void observeAsync("socket_observer", observeSocket); };
  window.addEventListener("popstate", onPageSessionChange);
  window.addEventListener("pageshow", onPageSessionChange);

  pageMessageListener = (event) => {
    if (!isBridgeActive()) return;
    if (event.source !== window || event.origin !== window.location.origin || event.data?.source !== SOURCE) return;
    if (event.data.type === "check_provider_status_v3") {
      observeSocket(event.data.request_id);
      wakeSellerCentrePoll?.();
    } else if (event.data.type === "sync_v3") {
      const providerAccountId = value(event.data.provider_account_id);
      void observeAsync("recovery", () => recover(event.data.request_id, {
        ...(event.data.checkpoint ?? {}),
        ...(event.data.refresh_metadata === true ? { refresh_metadata: true } : {}),
        ...(providerAccountId ? { provider_account_id: providerAccountId } : {}),
        ...(Number.isInteger(event.data.history_days) ? {
          history_days: event.data.history_days,
          history_since_ms: event.data.history_since_ms,
          ...(Array.isArray(event.data.history_conversation_ids)
            ? { history_conversation_ids: event.data.history_conversation_ids }
            : {}),
        } : {}),
      }));
    } else if (event.data.type === "cancel_sync_v3") {
      if (state.recoveryRequestId === event.data.request_id) {
        state.recoveryAbortController?.abort();
      }
    } else if (event.data.type === "reset_recovery_v3") {
      resetRecovery();
    } else if (event.data.type === "detect_account_v3") {
      void observeAsync("account_detection", () => detectCurrentAccount(event.data.request_id));
    } else if (event.data.type === "send_api_v3") {
      void observeAsync("send_api", () => sendApi(event.data));
    } else if (event.data.type === "prepare_provider_v3") {
      void observeAsync("prepare_provider", async () => {
        const requestId = String(event.data.request_id ?? "").trim();
        try {
          const result = isSellerCentreSurface()
            ? await prepareSellerCentre()
            : { surface: state.surface, surface_ready: true, capabilities: surfaceCapabilities() };
          post({ type: "prepare_provider_result", request_id: requestId, ok: true, ...result });
        } catch (error) {
          post({ type: "prepare_provider_result", request_id: requestId, ok: false, error: String(error) });
        }
      });
    } else if (event.data.type === "recovery_ack_v3") {
      const acknowledge = state.acknowledgements.get(event.data.request_id);
      if (acknowledge) {
        state.acknowledgements.delete(event.data.request_id);
        acknowledge(event.data);
      }
    }
  };
  window.addEventListener("message", pageMessageListener);

  const dispose = (reason = "Page bridge was replaced.") => {
    if (disposed) return false;
    disposed = true;
    clearTimeout(discoveryRetryTimer);
    state.observedMessageKeys.clear();
    resetSellerCentreCapture();
    resetRecovery(reason);
    window.removeEventListener?.("popstate", onPageSessionChange);
    window.removeEventListener?.("pageshow", onPageSessionChange);
    if (state.sellerCentrePollingTimer != null) clearInterval(state.sellerCentrePollingTimer);
    state.sellerCentrePollingTimer = null;
    state.sellerCentrePollingStarted = false;
    state.pollingRefreshInFlight = false;
    state.pollingConnected = false;
    state.pollingConnectedAt = null;
    state.lastProviderCheckAt = null;
    state.sellerCentrePollOutcome = null;
    state.sellerCentreCaptureOutcome = null;
    state.sellerCentreChatOpenPromise = null;
    detachObservedSocket();
    state.socket = null;
    if (window.fetch === observedFetch && fetchBeforeBridge) window.fetch = fetchBeforeBridge;
    window.removeEventListener?.("error", onWindowError);
    window.removeEventListener?.("unhandledrejection", onUnhandledRejection);
    if (pageMessageListener) window.removeEventListener?.("message", pageMessageListener);
    if (sellerCentreClickListener) document.removeEventListener?.("click", sellerCentreClickListener, true);
    return true;
  };
  window.__omnichatRealtimeBridgeControl = {
    source: SOURCE,
    compatibility_version: 8,
    combined_metadata_sync: true,
    fresh_provider_status: true,
    bounded_message_ids: true,
    grace_classification: true,
    generation: bridgeGeneration,
    dispose,
    resetRecovery,
    openSellerCentreChat: ensureSellerCentreChatOpen,
    prepareSellerCentre,
  };
})();
