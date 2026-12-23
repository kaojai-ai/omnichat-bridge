import { createReplyQueue } from "../extension/lib/reply-queue.js";
import { createSessionEligibility } from "../extension/lib/session-eligibility.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { PROVIDER_RECOVERY_STATES } from "../extension/lib/provider-recovery.js";
import { providerConnectionStatus } from "../extension/lib/popup-status.js";

import { readinessLogDetails } from "../extension/lib/logs.js";
const source = await readFile(new URL("../extension/background.js", import.meta.url), "utf8");

function functionSource(name, next) {
  const start = source.indexOf(`async function ${name}(`);
  const end = source.indexOf(`\n${next}`, start);
  assert.ok(start >= 0 && end > start);
  return source.slice(start, end);
}

function harness({ provider = "line_oa", recoveryEnabled = false, tabOpen = true, healthy = true, record = null, consent = true, chatOpen = null, alternativeHealthyTab = false, catchUpAt, redirected = false, accounts = ["account"], pollingAccounts = accounts, activeShop = accounts[0], missingBridge = false } = {}) {
  const adapter = { id: provider, matchesUrl: () => !redirected,
    surfaceForUrl: url => url.includes("/new-webchat") ? "new-webchat" : "seller-centre" };
  const contexts = accounts.map(id => ({ key: `${provider}:${id}`, adapter, account: { provider_account_id: id } }));
  const primaryUrl = "https://seller.shopee.co.th/new-webchat/conversations";
  const tab = { id: 42, url: provider === "shopee" ? (chatOpen === null ? primaryUrl : "https://seller.shopee.co.th/portal") : "https://provider.example/chat", status: "complete" };
  const alternative = { ...tab, id: 43, url: primaryUrl };
  const calls = { created: 0, reloaded: 0, checked: 0, cleared: 0, polling: [], alarm: null, live: null, lives: {} };
  const stored = { config: {}, consent, serverInitialized: true, unattendedRecovery: recoveryEnabled };
  const globals = {
    replyQueue: createReplyQueue(), providerPolicyTabIds: new Map(contexts.map(item => [item.key, tab.id])),
    readinessLogDetails, providerWatchdogFailures: new Map(), providerRepairAttempts: new Map(),
    providerTabCanSend: status => status?.healthy === true, autoStartSellerCentreTab: async () => {},
    refreshSendPrerequisites: async () => {},
    sessionEligibility: createSessionEligibility({ setTimer: () => 1, clearTimer: () => {} }),
    STORAGE: { config: "config", consent: "consent", serverInitialized: "serverInitialized", unattendedRecovery: "unattendedRecovery" },
    readStorage: async () => stored,
    configuredAccountContexts: () => contexts,
    lineSessionContexts: async (items) => items,
    accountSyncs: new Map(),
    hasServerInitialized: () => true,
    hasLocalConsent: (value) => value === true,
    providerAdapters: { list: () => [adapter] },
    providerRecoveryContexts: (contexts) => contexts,
    providerRecoveryRecord: () => record,
    providerChatTabs: async () => tabOpen && !redirected ? [tab, ...(alternativeHealthyTab ? [alternative] : [])] : [],
    getTab: async id => tabOpen && id === tab.id ? tab
      : tabOpen && alternativeHealthyTab && id === alternative.id ? alternative : null,
    orderProviderTabs: (_adapter, tabs) => tabs,
    providerTabStatus: async (candidate) => { calls.checked++; if (missingBridge) return missingBridge === "timeout" ? { ok: false, provider_check_outcome: "unknown" } : null; if (candidate?.id === alternative.id) return { healthy: true, current_provider_account_id: activeShop, surface: "new-webchat", chat_open: true }; return { healthy, provider_polling_active: pollingAccounts.length > 0, provider_polling_account_ids: pollingAccounts, current_provider_account_id: activeShop, ...(chatOpen === null ? {} : { surface: "seller-centre", chat_open: chatOpen }) }; },
    pollingOwner: { select: async (_context, selected) => ({ tab: selected, status: await globals.providerTabStatus(selected), catchUpAt }) },
    providerTabHealthy: (status) => status.healthy,
    reconnectProviderTab: async () => { missingBridge = false; },
    persistProviderSurfaceState: async () => {},
    updateProviderRecoveryLiveState: async (contexts, _adapter, state) => {
      calls.live = state;
      for (const context of contexts) calls.lives[context.account.provider_account_id] = state;
    },
    updateProviderRecoveryTabState: async (_provider, patch) => (record = { ...record, ...patch }),
    clearProviderRecoveryLiveState: async () => { calls.cleared++; },
    ensureProviderHealthAlarm: async (enabled) => { calls.alarm = enabled; },
    PROVIDER_RECOVERY_STATES,
    recoveryRetryDue: (value) => !value?.next_retry_at || value.next_retry_at <= Date.now(),
    recoveryRetryDelay: () => 60_000,
    providerRecoveryFailureReason: () => "Provider unavailable",
    providerRecoveryUrl: () => provider === "shopee" ? primaryUrl : tab.url,
    providerLabel: () => provider,
    recordLog: async () => {},
    recordUnexpected: async () => {},
    startUnattendedProviderSync: (receiver, context, stamp) => {
      calls.polling.push(context.account.provider_account_id);
      calls.sync = { tabId: receiver.id, stamp };
    },
    exclusive: async (operation) => operation(),
    attemptAllDeliveries: async () => {},
    apiPingContexts: () => [],
    ensureApiPingAlarm: async () => {},
    liveCommandContexts: () => [],
    activeLiveCommandContexts: async (items) => {
      if (provider !== "shopee") return items;
      if (missingBridge) return [];
      for (const item of items) {
        if (item.account.provider_account_id !== activeShop) calls.lives[item.account.provider_account_id] = { state: null };
      }
      return items.filter((item) => item.account.provider_account_id === activeShop);
    },
    liveConnections: new Map(),
    ensureAccountLiveConnection: async () => {},
    stopAccountLiveConnection: () => {},
    stopLiveConnection: () => {},
    chrome: { tabs: {
      query: async () => tabOpen ? [tab] : [],
      create: async () => { calls.created++; tabOpen = true; return tab; },
      reload: async () => { calls.reloaded++; },
    } },
  };
  const runtime = vm.createContext({ recoveryTemplateReloads: new Map(), activeProviderSendAccounts: new Set(), ...globals });
  vm.runInContext(source.slice(source.indexOf("function providerRecoveryKey("), source.indexOf("function providerRecoveryUrl(")), runtime);
  vm.runInContext([
    functionSource("resolveProviderRecoveryTab", "function ensureProviderRecoveryTab("),
    functionSource("handleProviderRecoveryFailure", "function startUnattendedProviderSync("),
    functionSource("runProviderHealthWatchdogOnce", "async function runProviderHealthWatchdog("),
    functionSource("ensureLiveConnection", "async function ensureAccountLiveConnection("),
    "const ensureProviderRecoveryTab = resolveProviderRecoveryTab;",
  ].join("\n"), runtime);
  return { calls, replyQueue: globals.replyQueue, run: () => runtime.runProviderHealthWatchdogOnce(), connect: () => runtime.ensureLiveConnection() };
}

for (const provider of ["line_oa", "shopee"]) {
  test(`${provider}: an open healthy tab reports ready with automatic recovery off`, async () => {
    const { run, calls } = harness({ provider });
    await run();
    assert.ok(calls.checked > 0);
    assert.equal(calls.live.state, "ready");
    assert.equal(providerConnectionStatus({ socket: "connected", provider_recovery_state: calls.live.state }).label, "Ready");
    assert.equal(calls.alarm, true);
    assert.equal(calls.cleared, 0);
    assert.equal(calls.created, 0);
    assert.equal(calls.reloaded, 0);
    assert.equal(calls.polling.length, 0);
  });
}

test("a missing tab requests attention without opening a tab when recovery is off", async () => {
  const { run, calls } = harness({ tabOpen: false });
  await run();
  assert.equal(calls.live.state, "needs_attention");
  assert.match(calls.live.reason, /Open line_oa in Chrome/);
  assert.equal(calls.created, 0);
  assert.equal(calls.reloaded, 0);
});

for (const recoveryEnabled of [false, true]) {
  test(`automatic recovery ${recoveryEnabled} never reloads a repeatedly unhealthy tab`, async () => {
    const { run, calls } = harness({ recoveryEnabled, healthy: false, record: { tab_id: 42, failure_count: 2 } });
    for (let tick = 0; tick < 10; tick++) await run();
    assert.ok(calls.checked >= 10);
    assert.equal(calls.live.state, "needs_attention");
    assert.equal(calls.reloaded, 0);
    assert.equal(calls.created, 0);
  });
}

test("turning recovery off still checks a recovered tab during an old retry backoff", async () => {
  const { run, calls } = harness({ record: { tab_id: 42, state: "needs_attention", next_retry_at: Date.now() + 60_000 } });
  await run();
  assert.equal(calls.live.state, "ready");
  assert.ok(calls.checked > 0);
});

test("automatic recovery opens one missing provider tab and reuses its replacement", async () => {
  const { run, calls } = harness({ recoveryEnabled: true, tabOpen: false });
  for (let tick = 0; tick < 4; tick++) await run();
  assert.equal(calls.created, 1);
  assert.equal(calls.live.state, "ready");
});

test("an unconsented installation does not check provider tabs or schedule health checks", async () => {
  const { run, calls } = harness({ consent: false });
  await run();
  assert.equal(calls.checked, 0);
  assert.equal(calls.alarm, false);
  assert.equal(calls.cleared, 1);
});

test("connecting schedules provider health checks before the first watchdog run with recovery off", async () => {
  const { connect, calls } = harness();
  await connect();
  assert.equal(calls.alarm, true);
  assert.equal(calls.cleared, 0);
});

test("closed Shopee mini-chat waits for user action when recovery is disabled", async () => {
  const { run, calls } = harness({ provider: "shopee", recoveryEnabled: false, healthy: false, chatOpen: false,
    record: { tab_id: 42, state: "needs_attention", failure_count: 3, next_retry_at: Date.now() + 60_000 } });
  await run();
  assert.equal(calls.reloaded, 0);
  assert.equal(calls.created, 0);
  assert.match(calls.live.reason, /Open Shopee mini-chat/);
  assert.equal(calls.live.state, PROVIDER_RECOVERY_STATES.needsAttention);
});

for (const provider of ["shopee", "line_oa"]) {
  test(`${provider}: a healthy tab clears old backoff with automatic recovery enabled`, async () => {
    const { run, calls } = harness({ provider, recoveryEnabled: true, healthy: true,
      record: { tab_id: 42, state: "needs_attention", failure_count: 8, next_retry_at: Date.now() + 30 * 60_000 } });
    await run();
    assert.equal(calls.live.state, "ready");
    assert.equal(calls.reloaded, 0);
  });
  test(`${provider}: unhealthy tabs are probed but not reloaded during backoff`, async () => {
    const { run, calls } = harness({ provider, recoveryEnabled: true, healthy: false,
      record: { tab_id: 42, state: "needs_attention", failure_count: 8, next_retry_at: Date.now() + 30 * 60_000 } });
    await run();
    assert.ok(calls.checked > 0);
    assert.equal(calls.reloaded, 0);
  });
}


for (const recoveryEnabled of [false, true]) {
  test(`Shopee adopts an existing healthy matching tab over a tracked closed mini-chat (recovery ${recoveryEnabled})`, async () => {
    const { run, calls } = harness({ provider: "shopee", recoveryEnabled, healthy: false, chatOpen: false,
      alternativeHealthyTab: true, record: { tab_id: 42, state: "needs_attention" } });
    await run();
    assert.equal(calls.live.state, "ready");
    assert.equal(calls.live.tabId, 43);
    assert.equal(calls.live.reason, null);
    assert.equal(calls.reloaded, 0);
    assert.equal(calls.created, 0);
  });
}

test("fresh matching provider health clears stale attention without hiding unhealthy or mismatched tabs", async () => {
  let patch;
  const runtime = vm.createContext({ recoveryTemplateReloads: new Map(), activeProviderSendAccounts: new Set(),
    PROVIDER_RECOVERY_STATES,
    updateLiveState: async (_context, value) => { patch = value; },
    providerTabCanSend: (status) => status.matches === true,
    providerTabHealthy: (status) => status.healthy === true,
  });
  vm.runInContext(functionSource("persistProviderSurfaceState", "async function getAccountScanState("), runtime);
  for (const [healthy, matches] of [[false, true], [true, false], [true, true]]) {
    await runtime.persistProviderSurfaceState({}, {}, { surface: "seller-centre", healthy, matches }, { id: 43 });
    if (healthy && matches) {
      assert.equal(patch.provider_recovery_state, "ready");
      assert.equal(patch.provider_recovery_reason, null);
      assert.equal(patch.provider_recovery_tab_id, 43);
    } else {
      assert.equal(Object.hasOwn(patch, "provider_recovery_state"), false);
    }
  }
});

for (const provider of ["shopee", "line_oa"]) {
  test(`${provider}: repeated signed-out checks retain the existing login tab`, async () => {
    const { run, calls } = harness({ provider, recoveryEnabled: true, redirected: true,
      healthy: false, record: { tab_id: 42, opened_by_extension: true } });
    for (let tick = 0; tick < 4; tick++) await run();
    assert.equal(calls.created, 0);
    assert.equal(calls.reloaded, 0);
    assert.equal(calls.live.tabId, 42);
    assert.equal(calls.live.state, "needs_attention");
    assert.match(calls.live.reason, /sign in using the existing tab/);
  });
}

test("Shopee: a tracked same-origin sign-in page does not open another chat", async () => {
  const { run, calls } = harness({ provider: "shopee", recoveryEnabled: true,
    healthy: false, chatOpen: false, record: { tab_id: 42 } });
  for (let tick = 0; tick < 4; tick++) await run();
  assert.equal(calls.created, 0);
  assert.equal(calls.reloaded, 0);
  assert.equal(calls.live.tabId, 42);
});


test("LINE watchdog restores every missing OA without marking them ready from another account's polling", async () => {
  const { run, calls } = harness({ recoveryEnabled: true,
    accounts: ["oa-a", "oa-b", "oa-c"], pollingAccounts: ["oa-a"] });
  await run();
  assert.deepEqual(calls.polling, ["oa-b", "oa-c"]);
  assert.equal(calls.lives["oa-a"].state, "ready");
  assert.equal(calls.lives["oa-b"].state, "needs_attention");
  assert.equal(calls.lives["oa-c"].state, "needs_attention");
});

test("LINE watchdog restores missing OA polling in an open tab when automatic tab recovery is disabled", async () => {
  const { run, calls } = harness({ accounts: ["oa-a", "oa-b"], pollingAccounts: ["oa-a"] });
  await run();
  assert.deepEqual(calls.polling, ["oa-b"]);
  assert.equal(calls.created, 0);
  assert.equal(calls.reloaded, 0);
  assert.equal(calls.lives["oa-a"].state, "ready");
  assert.equal(calls.lives["oa-b"].state, "needs_attention");
});

for (const restorePolling of [false, true]) {
  test(`recent successful sync ${restorePolling ? "still restores missing polling" : "keeps normal automatic cooldown"}`, async () => {
    const context = { key: "line_oa:oa-a", account: { provider: "line_oa", provider_account_id: "oa-a" }, adapter: { id: "line_oa" } };
    const control = { controller: new AbortController(), restorePolling };
    const state = { in_progress: false, last_auto_at: new Date().toISOString() };
    let recoveries = 0;
    const runtime = vm.createContext({ STORAGE: { status: "status", scanState: "scan" }, RESUME_SYNC_COOLDOWN_MS: 60_000,
      exclusive: async operation => operation(), throwIfSyncCancelled: () => {},
      getAccountScanState: async () => ({ state, stored: {} }),
      readAccountState: (_stored, _key, fallback) => fallback,
      writeAccountScanState: async (_context, patch) => Object.assign(state, typeof patch === "function" ? patch(state) : patch),
      isCurrentSyncControl: () => true,
      updateScopedState: async () => {}, recordLog: async () => {},
      attemptDelivery: async () => ({ sent: 0, pending: 0 }),
      providerLabel: () => "LINE OA", liveConnections: new Map(),
      syncOpenProvider: async () => { recoveries++; state.in_progress = false; return { recovered: 0 }; },
    });
    vm.runInContext(functionSource("runAccountSync", "async function openSessionSyncContexts("), runtime);
    const result = await runtime.runAccountSync("automatic", control, context);
    assert.equal(recoveries, restorePolling ? 1 : 0);
    assert.equal(result.skipped, restorePolling ? undefined : "cooldown");
    assert.equal(state.in_progress, false);
  });
}

test("unattended failure clears in-progress scan state instead of treating its own control as superseded", async () => {
  const context = { key: "line_oa:oa-a", account: { provider: "line_oa", provider_account_id: "oa-a" }, adapter: { id: "line_oa" } };
  const control = { accountKey: context.key, controller: new AbortController(), restorePolling: true };
  const state = {};
  let status;
  const runtime = vm.createContext({ providerPolicyContexts: new Map(), accountSyncs: new Map([[context.key, control]]),
    STORAGE: { status: "status", scanState: "scan" }, RESUME_SYNC_COOLDOWN_MS: 60_000,
    exclusive: async operation => operation(), throwIfSyncCancelled: () => {},
    getAccountScanState: async () => ({ state, stored: {} }),
    readAccountState: (stored, key, fallback) => stored?.[key] ?? fallback,
    writeAccountScanState: async (_context, patch) => Object.assign(state, patch),
    updateScopedState: async (_key, _context, patch) => { status = patch; },
    recordLog: async () => {}, recordUnexpected: async () => {},
    readStorage: async () => ({ scan: { [context.key]: state } }), providerLabel: () => "LINE OA",
    attemptDelivery: async () => ({ sent: 0, pending: 0 }),
    syncOpenProvider: async () => { throw new Error("Provider unavailable"); },
  });
  const helpers = source.slice(source.indexOf("function isCurrentSyncControl("), source.indexOf("async function initializeAndStartSync("));
  vm.runInContext(helpers + functionSource("runAccountSync", "async function openSessionSyncContexts("), runtime);
  const result = await runtime.runAccountSync("automatic", control, context);
  assert.match(result.error, /Provider unavailable/);
  assert.equal(state.in_progress, false);
  assert.equal(status.state, "error");
});


test("Shopee recovery follows the active second shop without marking inactive shops ready or failed", async () => {
  for (const healthy of [true, false]) {
    const { run, calls } = harness({ provider: "shopee", accounts: ["a", "b"], activeShop: "b", healthy });
    await run();
    assert.equal(calls.lives.a.state, null);
    assert.equal(calls.lives.b.state, healthy ? "ready" : "needs_attention");
  }
});

test("unverified Shopee session pauses all shops without reloading or opening a tab", async () => {
  const { run, calls } = harness({ provider: "shopee", accounts: ["a", "b"], activeShop: null, recoveryEnabled: true });
  await run();
  assert.equal(calls.lives.a.state, null);
  assert.equal(calls.lives.b.state, null);
  assert.equal(calls.created, 0);
  assert.equal(calls.reloaded, 0);
});


test("Shopee unattended recovery may restore a missing tab without advertising an unverified shop", async () => {
  const { run, calls } = harness({ provider: "shopee", accounts: ["a", "b"], activeShop: null, tabOpen: false, recoveryEnabled: true });
  await run();
  assert.equal(calls.created, 1);
  assert.equal(calls.lives.a.state, null);
  assert.equal(calls.lives.b.state, null);
});


test("Shopee repairs a missing bridge before selecting its active shop", async () => {
  const { run, calls } = harness({ provider: "shopee", accounts: ["a", "b"], activeShop: "b", missingBridge: true });
  await run();
  assert.equal(calls.lives.a.state, null);
  assert.equal(calls.lives.b.state, "ready");
  assert.equal(calls.created, 0);
});

test("Shopee retries a timed-out page probe without opening or reloading a tab", async () => {
  const { run, calls } = harness({ provider: "shopee", missingBridge: "timeout" });
  await run();
  assert.equal(calls.live.state, "ready");
  assert.equal(calls.created + calls.reloaded, 0);
});

test("Shopee keeps working mini-chat even with healthy Webchat available during and after a reply", async () => {
  const { run, calls, replyQueue } = harness({ provider: "shopee", chatOpen: true, alternativeHealthyTab: true,
    record: { tab_id: 42, state: "ready" } });
  await replyQueue.run("shopee:account", run);
  assert.equal(calls.live.tabId, 42);
  await new Promise(setImmediate);
  await run();
  assert.equal(calls.live.tabId, 42);
  assert.deepEqual(calls.polling, []);
  assert.equal(calls.created + calls.reloaded, 0);
});

test("Shopee catches up after replacing a closed mini-chat even if the replacement reports ready", async () => {
  const { run, calls } = harness({ provider: "shopee", chatOpen: false, alternativeHealthyTab: true,
    record: { tab_id: 42, state: "ready" }, catchUpAt: 100 });
  await run();
  assert.equal(calls.live.tabId, 43);
  assert.deepEqual(calls.sync, { tabId: 43, stamp: 100 });
  assert.deepEqual(calls.polling, ["account"]);
});

test("repeated timeouts reattach only while the shop is idle and the tab is unchanged", async () => {
  const tab = { id: 7, url: "https://seller.shopee.co.th/portal" };
  const adapter = { id: "shopee", matchesUrl: url => url === tab.url };
  const accounts = [{ key: "shop" }];
  const events = [];
  const scope = vm.createContext({
    getTab: async () => tab, accountSyncs: new Map(), replyQueue: createReplyQueue(),
    invalidateProviderTab: () => events.push("invalidate"),
    reinjectProviderBridge: async (_id, _adapter, options) => { events.push("replace"); return options.replacePage; },
    ensureProviderBridge: async () => events.push("verify"),
  });
  vm.runInContext(functionSource("repairIdleProviderTab", "let manualBridgeRepair"), scope);
  const repair = () => scope.repairIdleProviderTab(adapter, tab, accounts, { replacePage: true });
  await scope.replyQueue.run("shop", async () => assert.equal(await repair(), false));
  scope.accountSyncs.set("shop", { adapter });
  assert.equal(await repair(), false);
  scope.accountSyncs.clear();
  scope.getTab = async () => ({ ...tab, url: "https://seller.shopee.co.th/login" });
  assert.equal(await repair(), false);
  assert.deepEqual(events, []);
  scope.getTab = async () => tab;
  assert.equal(await repair(), true);
  assert.deepEqual(events, ["invalidate", "replace", "verify"]);
});

test("send prerequisite refresh runs before recovery and still publishes when recovery is unavailable", async () => {
  const events = [];
  const adapter = { id: "shopee" };
  const context = { key: "shopee:shop", adapter };
  const scope = vm.createContext({
    providerAdapters: { list: () => [adapter] }, providerSessionEpoch: () => 0,
    providerObservationSequence: 0, providerChatTabs: async () => [{ id: 7 }],
    providerTabContext: () => "tab-session", ensureProviderBridge: async () => {},
    sendProviderMessage: async () => { events.push("verify"); return { ok: true }; },
    providerLabel: () => "Shopee", providerTabStatus: async () => ({ send_verified_at: new Date().toISOString() }),
    providerReadiness: async (_context, options) => { events.push("policy"); assert.equal(options.statuses.length, 1); },
    ensureLiveConnection: async () => { events.push("publish"); },
  });
  vm.runInContext(functionSource("refreshSendPrerequisites", "async function runProviderHealthWatchdogOnce("), scope);
  await scope.refreshSendPrerequisites([context]);
  assert.deepEqual(events, ["verify", "policy", "publish"]);

});


test("minute ticks refresh send evidence while an earlier recovery remains busy", async () => {
  const events = [];
  let finishRecovery;
  const recovery = new Promise(resolve => { finishRecovery = resolve; });
  const scope = vm.createContext({
    sendPrerequisitesPromise: null, providerHealthWatchdogPromise: null,
    STORAGE: {}, readStorage: async () => ({ consent: true }),
    hasServerInitialized: () => true, hasLocalConsent: () => true,
    configuredAccountContexts: () => ["account"],
    refreshSendPrerequisites: async () => { events.push("refresh"); },
    runProviderHealthWatchdogOnce: async () => { events.push("recovery"); await recovery; },
  });
  vm.runInContext(functionSource("runProviderHealthWatchdog", "async function pingConfiguredAccountApis("), scope);
  const first = scope.runProviderHealthWatchdog();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ["refresh", "recovery"]);
  const second = scope.runProviderHealthWatchdog();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ["refresh", "recovery", "refresh"]);
  finishRecovery();
  await Promise.all([first, second]);
});

test("concurrent watchdog calls share one active prerequisite refresh", async () => {
  let refreshes = 0, recoveries = 0, finishRefresh;
  const refresh = new Promise(resolve => { finishRefresh = resolve; });
  const scope = vm.createContext({
    sendPrerequisitesPromise: null, providerHealthWatchdogPromise: null,
    STORAGE: {}, readStorage: async () => ({ consent: true }),
    hasServerInitialized: () => true, hasLocalConsent: () => true,
    configuredAccountContexts: () => ["account"],
    refreshSendPrerequisites: async () => { refreshes++; await refresh; },
    runProviderHealthWatchdogOnce: async () => { recoveries++; },
  });
  vm.runInContext(functionSource("runProviderHealthWatchdog", "async function pingConfiguredAccountApis("), scope);
  const first = scope.runProviderHealthWatchdog();
  const second = scope.runProviderHealthWatchdog();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(refreshes, 1);
  assert.equal(recoveries, 0, "verification precedes recovery");
  finishRefresh();
  await Promise.all([first, second]);
  assert.equal(refreshes, 1);
  assert.equal(recoveries, 1);
});

test("only a completed catch-up clears the matching Shopee handover", async () => {
  const context = { key: "shopee:shop", adapter: { id: "shopee" } };
  const owner = { tab_id: 42, catch_up_at: 100 };
  let result = { skipped: "provider_access_denied" };
  const scope = vm.createContext({
    accountSyncs: new Map(), providerAutomaticRetryAt: new Map(), providerAutomaticRetryAttempts: new Map(),
    STORAGE: { pollingOwners: "owners" },
    updateScopedState: async (_, key, patch) => { assert.equal(key, context.key); Object.assign(owner, patch(owner)); },
    requestAccountSync: async (_, trigger, options) => {
      assert.equal(trigger, "automatic");
      assert.equal(options.restorePolling, true);
      return result;
    },
  });
  const start = source.indexOf("function startUnattendedProviderSync(");
  vm.runInContext(source.slice(start, source.indexOf("\n// Verify send prerequisites", start)), scope);
  const sync = stamp => scope.startUnattendedProviderSync({ id: 42 }, context, stamp);
  await sync(100);
  assert.equal(owner.catch_up_at, 100);
  result = { recovered: 0 };
  await sync(90);
  assert.equal(owner.catch_up_at, 100);
  await sync(100);
  assert.equal(owner.catch_up_at, null);
});

test("LINE polling restoration reuses verified shared-session access and bypasses cooldown", async () => {
  const context = { key: "line_oa:oa-b", adapter: { id: "line_oa" } };
  let options;
  const scope = vm.createContext({
    accountSyncs: new Map(), providerAutomaticRetryAt: new Map(), providerAutomaticRetryAttempts: new Map(),
    requestAccountSync: async (selected, trigger, value) => {
      assert.equal(selected, context);
      assert.equal(trigger, "automatic");
      options = value;
      return {};
    },
  });
  const start = source.indexOf("function startUnattendedProviderSync(");
  const end = source.indexOf("\n// Verify send prerequisites", start);
  vm.runInContext(source.slice(start, end), scope);
  scope.startUnattendedProviderSync({ id: 42 }, context);
  assert.equal(options.shared_session, true);
  assert.equal(options.restorePolling, true);
  assert.equal(options.tab_id, 42);
});

test("upgrading a live Seller Centre bridge preserves pending work even when the old page clears it", async () => {
  const pending = new Map([["chat", { latestId: "m2" }]]);
  const state = { currentAccountId: "shop", pendingSellerCentreMessages: pending };
  const scope = vm.createContext({
    Map, invalidateBridgeVerification: () => {},
    chrome: { scripting: { executeScript: async ({ func }) => [{ result: func() }] } },
    window: { __omnichatRealtimeState: state,
      __omnichatRealtimeBridgeControl: { dispose() { pending.clear(); return true; } } },
  });
  vm.runInContext(functionSource("retireProviderMainBridge", "async function retireProviderContentBridge"), scope);
  await scope.retireProviderMainBridge(42);
  assert.equal(pending.size, 0);
  assert.equal(state.pendingSellerCentreMessages.get("chat").latestId, "m2");
  scope.window.__omnichatRealtimeBridgeControl.dispose = () => {
    state.currentAccountId = "other";
    state.pendingSellerCentreMessages.clear();
    return true;
  };
  await scope.retireProviderMainBridge(42);
  assert.equal(state.pendingSellerCentreMessages.size, 0);
});
