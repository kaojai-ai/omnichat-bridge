import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { findAccountConfig, historySyncSettings } from "../extension/lib/config.js";
import { compareMessageCursor } from "../extension/lib/sync-state.js";

const source = await readFile(new URL("../extension/background.js", import.meta.url), "utf8");
const manifest = JSON.parse(await readFile(new URL("../extension/manifest.json", import.meta.url), "utf8"));

test("persists the acknowledged recovery cursor and clears unused summary state", async () => {
  const start = source.indexOf("async function advanceScanCursor(");
  const end = source.indexOf("\nasync function completeScan(", start);
  assert.ok(start >= 0 && end > start);
  let state = {
    version: 1,
    conversations: { "conversation-1": {
      event_timestamp: "2026-08-20T10:00:00.000Z",
      message_id: "message-1",
      summary_token: "message:message-1",
    } },
  };
  const advanceScanCursor = vm.runInNewContext(`(${source.slice(start, end).trim()})`, {
    compareMessageCursor,
    STORAGE: { scanState: "scanState" },
    getAccountScanState: async () => ({ context: {}, state, stored: { scanState: {} } }),
    writeAccountScanState: async (_context, patch) => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; },
  });

  await advanceScanCursor("shop-1", "conversation-1", {
    event_timestamp: "2026-08-20T10:01:00.000Z",
    message_id: "message-2",
  }, "shopee");

  assert.deepEqual(JSON.parse(JSON.stringify(state.conversations["conversation-1"])), {
    event_timestamp: "2026-08-20T10:01:00.000Z",
    message_id: "message-2",
  });
});

for (const provider of ["line_oa", "shopee"]) {
  test(`reopening ${provider} refreshes account readiness before publishing live status without a popup`, async () => {
    const calls = [];
    const start = source.indexOf("async function reconnectProviderTab(tab)");
    const end = source.indexOf("\nfunction invalidateProviderSession", start);
    const reconnect = vm.runInNewContext(`(${source.slice(start, end).trim()})`, {
      providerAdapters: { list: () => [{ id: provider, supports: capability => capability === "account_detection", matchesUrl: () => true }] },
      STORAGE: { consent: "consent" }, readStorage: async () => ({ consent: true }),
      hasLocalConsent: (consent) => consent,
      ensureProviderBridge: async () => calls.push("bridge"),
      detectOpenProviderAccount: async (id, tabId) => {
        calls.push(`${id}:${tabId}`);
        return { ok: true };
      },
      autoStartSellerCentreTab: async () => {},
      ensureLiveConnection: async () => calls.push("live"),
    });
    await reconnect({ id: 42, url: "https://provider.example/chat" });
    assert.deepEqual(calls, ["bridge", `${provider}:42`, "live"]);
  });
}

test("reports an unhealthy provider tab without reloading it", () => {
  assert.match(source, /record\?\.opened_by_extension === true/);
  assert.match(source, /!activeProviderSendAccounts.has\(context.key\)/);
  assert.doesNotMatch(source, /allowTabRecovery && attempts >= 2/);
  assert.match(source, /PROVIDER_RECOVERY_STATES\.needsAttention/);
  assert.match(source, /providerRecoveryFailureReason\(/);
  assert.match(source, /content_unready/);
  assert.match(source, /Refresh the tab manually and try again/);
});

test("keeps provider recovery one-tab and toggle-gated across retries", () => {
  assert.match(source, /const providerRecoveryTabLocks = new Map\(\)/);
  assert.match(source, /if \(existing\) return existing;/);
  assert.match(source, /providerHealthWatchdogPromise/);
  assert.match(source, /stored\[STORAGE\.unattendedRecovery\] === true/);
  assert.match(source, /tab_id: null/);
  assert.match(source, /opened_by_extension: true/);
  assert.match(source, /opened_by_extension: record\?\.tab_id === trackedTab.id \? record\?\.opened_by_extension === true : false/);
  assert.match(source, /Recovery will create one replacement on its next retry/);
});

test("keeps provider recovery state scoped to the matching provider accounts", () => {
  const start = source.indexOf("function providerRecoveryContexts(");
  const end = source.indexOf("\n}\n\nasync function updateProviderRecoveryLiveState", start);
  assert.ok(start >= 0);
  assert.ok(end > start);
  const providerRecoveryContexts = vm.runInNewContext(`(${source.slice(start, end + 2)})`);
  const contexts = [
    { key: "line_oa:@line", adapter: { id: "line_oa" } },
    { key: "shopee:shop-1", adapter: { id: "shopee" } },
  ];
  assert.deepEqual(
    providerRecoveryContexts(contexts, { id: "shopee" }).map((context) => context.key),
    ["shopee:shop-1"],
  );
  assert.match(source, /import \{ accountConfigKey, accountKey, findAccountConfig,/);
  assert.match(source, /const key = accountConfigKey\(configuredAccount\)/);
});

test("reattaches an invalidated content bridge without refreshing the provider page", () => {
  assert.match(source, /async function reinjectProviderBridge\(/);
  assert.match(source, /async function reattachOpenProviderBridges\(/);
  assert.match(source, /chrome\.scripting\.executeScript/);
  assert.match(source, /world: "MAIN"/);
  assert.match(source, /world: "ISOLATED"/);
  assert.match(source, /bridge_reinjected/);
  assert.match(source, /void refreshRegionalShopeePermissions\(\)\.catch/);
  assert.match(source, /await reattachOpenProviderBridges\(\)/);
  assert.match(source, /existing\.socket\?\.readyState === WebSocket\.OPEN/);
  assert.match(source, /sendConnectionStatus\(existing\.socket, context\)/);
  assert.ok(manifest.permissions.includes("scripting"));
});

test("keeps connection status compatible with the server's strict version 1 envelope", () => {
  const statusStart = source.indexOf("async function connectionStatusSnapshot(");
  const statusEnd = source.indexOf("\n}\n\nasync function sendConnectionStatus", statusStart);
  assert.ok(statusStart >= 0);
  assert.ok(statusEnd > statusStart);
  const statusSource = source.slice(statusStart, statusEnd);
  assert.match(statusSource, /schema: "omnichat\.connection_status"/);
  assert.match(statusSource, /version: 1/);
  assert.match(statusSource, /ready,/);
  assert.match(statusSource, /current\?\.reason_code === "ready" \? health\.reason_code/);
  assert.match(statusSource, /readiness_grace_expires_at/);
  assert.match(statusSource, /chrome\.runtime\.getPlatformInfo/);
  assert.match(statusSource, /client: \{ platform: platform\.os \}/);
  assert.match(statusSource, /last_sync_at: health\.last_sync_at/);
  assert.match(source, /extension_version: status\.extension_version/);
  assert.match(source, /os: status\.client\?\.platform/);
  assert.match(source, /last_sync_at: status\.last_sync_at/);
  assert.match(source, /sendConnectionStatus\(live\.socket, context\)/);
  assert.doesNotMatch(statusSource, /health,/);
  assert.doesNotMatch(statusSource, /provider_surface:/);
  assert.doesNotMatch(statusSource, /provider_capabilities:/);
  assert.doesNotMatch(statusSource, /provider_realtime_transport:/);
});

test("derives v3 ticket and control endpoints and preserves v2 routes", () => {
  const start = source.indexOf("function liveEndpoint(config)");
  const end = source.indexOf("\n\nasync function signedLeaderRequest", start);
  assert.ok(start >= 0);
  assert.ok(end > start);
  const getEndpoints = vm.runInNewContext(`(function() { ${source.slice(start, end)}; return { liveEndpoint, leaderEndpoint }; })()`, { URL });
  const v3 = {
    api_url: "https://admin.example.com/api/omnichat/shopee/tenant-1/shop-1",
  };
  assert.equal(getEndpoints.liveEndpoint(v3).pathname, "/api/omnichat/shopee/tenant-1/shop-1/tickets");
  assert.equal(getEndpoints.leaderEndpoint(v3).pathname, "/api/omnichat/shopee/tenant-1/shop-1/control");

  const scoped = getEndpoints.leaderEndpoint({
    commands_url: "https://admin.example.com/api/omnichat/shopee/tenant-1/shop-1/tickets",
  });
  assert.equal(scoped.pathname, "/api/omnichat/shopee/tenant-1/shop-1/control");
  const legacy = getEndpoints.leaderEndpoint({
    commands_url: "https://admin.example.com/api/omnichat/tickets",
  });
  assert.equal(legacy.pathname, "/api/omnichat/leader");
});

test("only opens live command channels for adapters that declare send commands", () => {
  assert.match(source, /function liveCommandContexts\(contexts\)/);
  const start = source.indexOf("async function ensureLiveConnection()");
  const end = source.indexOf("\n}\n\nasync function ensureAccountLiveConnection", start);
  assert.ok(start >= 0);
  assert.ok(end > start);
  assert.match(source.slice(start, end), /await activeLiveCommandContexts\(configuredContexts\)/);
});

test("refreshes leader status after live presence is sent", () => {
  assert.match(source, /function scheduleLeaderStatusRefresh\(context, socket, attemptsRemaining = 2\)/);
  assert.match(source, /connection\.statusReporter\.publish\(status, key\)[\s\S]*scheduleLeaderStatusRefresh\(context, socket\);/);
  assert.match(source, /getLiveState\(context\.account\.provider_account_id, context\.account\.provider\)/);
  assert.match(source, /attemptsRemaining - 1/);
});

test("uses a 20-second worker keepalive and preserves immediate status sends", () => {
  assert.match(source, /const KEEPALIVE_INTERVAL_MS = 20_000/);
  const start = source.indexOf("async function ensureAccountLiveConnection(context)");
  const end = source.indexOf("\n}\n\nfunction scheduleLeaderStatusRefresh", start);
  assert.ok(start >= 0);
  assert.ok(end > start);
  const connectionSource = source.slice(start, end);
  assert.match(connectionSource, /sendConnectionStatus\(socket, context\)/);

  assert.match(connectionSource, /scheduleKeepalive\(context, socket\)/);
  assert.doesNotMatch(connectionSource, /60_000/);
});

test("repairs live status independently of manual retry", () => {
  const start = source.indexOf("async function initializeAndStartSync(trigger, provider = null)");
  const end = source.indexOf("\n}\n\nasync function startUnattendedSellerCentreSync", start);
  assert.ok(start >= 0);
  assert.ok(end > start);
  const syncStartSource = source.slice(start, end);
  assert.match(syncStartSource, /void ensureLiveConnection\(\)[\s\S]*syncAccountsForTab\(provider, tab.id, trigger\)/);
});

test("scopes leader changes to the provider shown in the popup", () => {
  assert.match(source, /function providerLiveCommandContexts\(contexts, provider\)/);
  assert.match(source, /context\.adapter\.id === providerId/);
  assert.match(source, /claimLeader\(message\.tab_id, message\.provider, message\.provider_account_id\)/);
  assert.match(source, /releaseLeader\(message\.provider, message\.provider_account_id\)/);
});

test("uses the account API base for a signed generic ping", () => {
  assert.match(source, /async function signedApiPing\(context\)/);
  assert.match(source, /apiEndpoint\(context\.config, "ping"\)/);
  assert.match(source, /schema: "omnichat\.ping"/);
  assert.match(source, /schema !== "omnichat\.ping_ack"/);
  assert.match(source, /ensureApiPings\(pingContexts\)/);
});

test("keeps API pings periodic and bounds stalled requests", () => {
  assert.match(source, /const API_PING_ALARM = "omnichat-api-ping"/);
  assert.match(source, /const API_PING_INTERVAL_MINUTES = 5/);
  assert.match(source, /const API_PING_TIMEOUT_MS = 15_000/);
  assert.match(source, /periodInMinutes: API_PING_INTERVAL_MINUTES/);
  assert.match(source, /async function pingConfiguredAccountApis\(\)/);
  assert.match(source, /function apiPingContexts\(contexts\)/);
  assert.match(source, /ensureApiPings\(contexts, \{ force: true \}\)/);
  assert.match(source, /alarm\.name === API_PING_ALARM/);

  const pingStart = source.indexOf("async function signedApiPing(context)");
  const pingEnd = source.indexOf("\n}\n\nfunction pingAccountApi", pingStart);
  assert.ok(pingStart >= 0);
  assert.ok(pingEnd > pingStart);
  const pingSource = source.slice(pingStart, pingEnd);
  assert.match(pingSource, /new AbortController\(\)/);
  assert.match(pingSource, /setTimeout\(\(\) => controller\.abort\(\), API_PING_TIMEOUT_MS\)/);
  assert.match(pingSource, /signal: controller\.signal/);
  assert.match(pingSource, /clearTimeout\(timeoutId\)/);

  const attemptStart = source.indexOf("function pingAccountApi(context");
  const attemptEnd = source.indexOf("\n}\n\nfunction ensureApiPings", attemptStart);
  assert.ok(attemptStart >= 0);
  assert.ok(attemptEnd > attemptStart);
  assert.match(source.slice(attemptStart, attemptEnd), /\{ force = false \} = \{\}/);
  assert.match(source.slice(attemptStart, attemptEnd), /!force && Date\.now\(\) - previous\.at < API_PING_COOLDOWN_MS/);
});

test("does not redeclare page bridge dependencies during reattachment", () => {
  assert.match(source, /hasUrl: Boolean\(globalThis\.OmnichatShopeeUrl\)/);
  assert.match(source, /hasProviderAdapter: Boolean\(globalThis\.OmnichatProviderAdapters\?\.get\?\.\(providerId\)\)/);
  assert.match(source, /adapter\.id === "line_oa"/);
  assert.match(source, /const mainFiles = adapter\.id === "line_oa"/);
  assert.match(source, /const isolatedFiles = adapter\.id === "line_oa"/);
  assert.match(source, /\.\.\.\(mainStatus\.hasUrl \? \[\] : \["lib\/shopee-url\.js"\]\)/);
  assert.match(source, /\.\.\.\(isolatedStatus\.hasShopee \? \[\] : \["lib\/shopee\.js"\]\)/);
});

test("bounds the provider sync handoff when a page reload interrupts its response", () => {
  assert.match(source, /RECOVERY_IDLE_TIMEOUT_MS = 60_000/);
  assert.match(source, /PROVIDER_STATUS_RESPONSE_TIMEOUT_MS = 5_000/);
  assert.match(source, /function sendProviderMessage\(/);
  assert.match(source, /providerMessageTimeout\(label, operation\)/);
  assert.match(source, /sendProviderMessage\(tab\.id, \{[\s\S]*type: "sync_now_v3"/);
  assert.match(source, /type: "get_provider_status_v3"[\s\S]*timeoutMs: PROVIDER_STATUS_RESPONSE_TIMEOUT_MS/);
  assert.match(source, /const providerBridgeReinjections = new Map\(\)/);
  assert.match(source, /providerBridgeReinjections\.get\(tabId\)/);
});

test("resets stale page-side recovery before reinjection without replaying the scan", () => {
  assert.match(source, /async function resetProviderRecovery\(/);
  assert.match(source, /window\.__omnichatRealtimeBridgeControl/);
  assert.doesNotMatch(source, /operation: "retry sync request"/);
  assert.match(source, /await awaitProviderRecovery\(tab.id, syncMessage, control, signal\)/);
  assert.match(source, /state\.recoveryAbortController\?\.abort\(\)/);
});

test("retires old bridge listeners before reattaching without a provider reload", () => {
  assert.match(source, /const BRIDGE_SOURCE = "omnichat-realtime-bridge-v4"/);
  assert.match(source, /response\.bridge_source === BRIDGE_SOURCE/);
  assert.match(source, /!bridgeReady && await reinjectProviderBridge\(tabId, adapter\)/);
  assert.match(source, /async function retireProviderMainBridge\(/);
  assert.match(source, /async function retireProviderContentBridge\(/);
  assert.match(source, /typeof control\?\.dispose === "function"/);
  assert.match(source, /await retireProviderContentBridge\(tabId\)/);
  assert.match(source, /type: "sync_now_v3"/);
});

test("resumes an interrupted sync after the service worker restarts", () => {
  assert.match(source, /async function resumeInterruptedSync\(/);
  assert.match(source, /scanState\?\.in_progress === true/);
  assert.match(source, /\["discovering", "syncing"\]\.includes\(status\?\.state\)/);
  assert.match(source, /void resumeInterruptedSync\(\)\.catch/);
});

test("starts provider recovery with visible conversation progress", () => {
  assert.match(source, /state: "syncing",\n      phase: context.adapter.id === "line_oa" \? "connecting_provider" : "checking_conversations",\n      completed_conversations: 0,\n      total_conversations: 0,/);
});

test("records unattended provider recovery through account sync bookkeeping", () => {
  const start = source.indexOf("function startUnattendedProviderSync(");
  const end = source.indexOf("\n}\n\nasync function runProviderHealthWatchdogOnce", start);
  assert.ok(start >= 0);
  assert.ok(end > start);
  const automaticSource = source.slice(start, end);
  assert.match(automaticSource, /requestAccountSync\(context, "automatic",/);
  assert.match(automaticSource, /tab_id: tabId/);
  assert.match(source, /const trackedTabId = providerRecoveryRecord\(/);
  assert.match(source, /const preferredTabId = control\.preferredTabId \?\? trackedTabId/);
  assert.match(source, /if \(result\?\.error\) throw new Error\(result\.error\);/);
});

test("cooldown also covers a successful manual sync before lifecycle resume", () => {
  assert.match(source, /STORAGE\.status,/);
  assert.match(source, /const lastSyncAt = Date\.parse\([\s\S]*last_sync_at/);
  assert.match(source, /const lastCompletedAt = Math\.max\(/);
  assert.match(source, /Number\.isFinite\(lastSyncAt\) \? lastSyncAt : 0/);
  assert.match(source, /Date\.now\(\) - lastCompletedAt < RESUME_SYNC_COOLDOWN_MS/);
});

test("discards pending messages only for the selected configured account", () => {
  assert.match(source, /async function discardPending\(providerAccountId, provider = ""\)/);
  assert.match(source, /message\?\.type === "discard_pending"/);
  assert.match(source, /exclusive\(\(\) => discardPending\(message\.provider_account_id, message\.provider\)\)/);
  assert.match(source, /\[STORAGE\.pending\]: writeAccountState\(stored\[STORAGE\.pending\], context\.key, \[\]\)/);
  assert.match(source, /watermark: discardWatermark/);
  assert.match(source, /bootstrap: null/);
  assert.match(source, /caught_up: true/);
  assert.match(source, /sync_error: null/);
  assert.match(source, /Cancel sync before discarding pending messages\./);
  assert.match(source, /clearDeliveryRetryAlarmIfIdle\(\)/);
});

test("flushes automatic poll delivery for one provider account", () => {
  assert.match(source, /message\?\.type === "flush_pending"/);
  assert.match(source, /flushAccountPending\(message\.provider_account_id, message\.provider\)/);
  assert.match(source, /async function flushAccountPending\(providerAccountId, provider = ""\)/);
  assert.match(source, /return attemptDelivery\(context, \{ resetBackoff: false \}\)/);
});

test("correlates pending delivery failures to safe per-message batch diagnostics", () => {
  assert.match(source, /batch_acknowledged/);
  assert.match(source, /batch_blocked/);
  assert.match(source, /message_blocked/);
  assert.match(source, /queue_index/);
  assert.match(source, /request_bytes/);
  assert.match(source, /deliveryBatchDetails/);
  assert.match(source, /accepted_messages: acknowledgedMessages/);
});

test("requires unattended recovery before an automatic Seller Centre sync", () => {
  assert.match(source, /message\?\.type === "auto_sync_now"/);
  assert.match(source, /STORAGE\.unattendedRecovery/);
  assert.match(source, /stored\[STORAGE\.unattendedRecovery\] !== true/);
  assert.match(source, /message.type === "auto_sync_now" && stored\[STORAGE.unattendedRecovery\] !== true/);
});

test("opens Seller Centre mini chat during unattended recovery", () => {
  assert.match(source, /chrome\.tabs\.onUpdated\.addListener/);
  assert.match(source, /changeInfo\.status !== "complete"/);
  assert.match(source, /async function reconnectProviderTab\(/);
  assert.match(source, /await ensureProviderBridge\(tabId, adapter\)/);
  assert.match(source, /await ensureLiveConnection\(\)/);
  assert.match(source, /async function autoStartSellerCentreTab\(/);
  assert.match(source, /type: "auto_open_chat_and_sync_v3"/);
  assert.match(source, /const sellerCentreLandingStarts = new Map\(\)/);
  assert.match(source, /sellerCentreLandingStarts\.get\(tabId\)/);
  assert.match(source, /await ensureProviderBridge\(tabId, shopeeAdapter\)/);
});

test("requires an already-open Shopee tab for outbound replies", () => {
  const sendStart = source.indexOf("async function sendViaProvider(");
  const sendEnd = source.indexOf("\n}\n\nasync function selectCommandTab", sendStart);
  assert.ok(sendStart >= 0);
  assert.ok(sendEnd > sendStart);
  const sendSource = source.slice(sendStart, sendEnd);
  assert.match(sendSource, /selectSendContext\(context, \{ expectedGeneration \}\)/);
  assert.doesNotMatch(sendSource, /chrome\.tabs\.create\s*\(/);
  assert.match(source, /The browser selected to send this reply has no/);
});

test("command selection consumes shared readiness without independent preparation", () => {
  const commandStart = source.indexOf("async function commandTab(");
  const commandEnd = source.indexOf("\n}\n\nfunction providerAdapterForCommand", commandStart);
  assert.ok(commandStart >= 0);
  assert.ok(commandEnd > commandStart);
  const commandSource = source.slice(commandStart, commandEnd);
  assert.match(commandSource, /prepareForSend = false/);
  assert.match(commandSource, /await selectSendContext/);
  assert.doesNotMatch(commandSource, /prepareProviderTab\(/);
  assert.match(commandSource, /for \(const candidate of orderedTabs\)/);
  assert.match(source, /policy\?\.evidence\?\.tab/);
  assert.match(commandSource, /orderedTabs\[0\] \?\? selectedTab/);
  assert.match(source, /function orderProviderTabs\(adapter, tabs, preferredTabId = null\)/);
  assert.match(source, /leftRank !== rightRank/);
  assert.match(source, /leftActive = left\.active === true/);
  assert.match(source, /type: "prepare_provider_v3"/);
  assert.match(source, /operation: "surface preparation"/);
});

test("orders New Webchat ahead of an active preferred Seller Centre tab", () => {
  const start = source.indexOf("function orderProviderTabs(");
  const end = source.indexOf("\n}\n\nasync function providerTabStatus", start);
  assert.ok(start >= 0);
  assert.ok(end > start);
  const orderProviderTabs = vm.runInNewContext(`(${source.slice(start, end + 2)})`);
  const adapter = {
    surfacePriority: ["new-webchat", "seller-centre"],
    surfaceForUrl(url) {
      return url.includes("/portal/") ? "seller-centre" : "new-webchat";
    },
  };
  const ordered = orderProviderTabs(adapter, [
    { id: 7, url: "https://seller.shopee.co.th/new-webchat/conversations", active: false },
    { id: 3, url: "https://seller.shopee.co.th/portal/chat-management", active: true },
  ], 3);
  assert.deepEqual(Array.from(ordered, (tab) => tab.id), [7, 3]);
});

test("does not cross-send a Seller Centre command through the standalone endpoint", () => {
  const sendStart = source.indexOf("async function sendViaProvider(");
  const sendEnd = source.indexOf("\n}\n\nasync function selectCommandTab", sendStart);
  assert.ok(sendStart >= 0);
  assert.ok(sendEnd > sendStart);
  const sendSource = source.slice(sendStart, sendEnd);
  assert.match(sendSource, /selectSendContext/);
  assert.doesNotMatch(sendSource, /sendPath|webchat\/api\/v1\.2\/messages/);
  assert.match(sendSource, /sessionEligibility\.isCurrent/);
});

test("keeps tab creation limited to an explicit open-tab action", () => {
  const openStart = source.indexOf("async function openCommandTab(");
  const openEnd = source.indexOf("\n}\n", openStart);
  assert.ok(openStart >= 0);
  assert.ok(openEnd > openStart);
  assert.match(source.slice(openStart, openEnd), /commandTab\(context, \{ createIfMissing: true \}\)/);
});

test("resolves legacy LINE channel identity from the scoped API for both accounts", () => {
  const start = source.indexOf("function canonicalProviderAccountId(context)");
  const end = source.indexOf("\nfunction hasServerInitialized", start);
  const resolve = vm.runInNewContext(`(${source.slice(start, end).trim()})`, { URL });
  for (const [basic, channel] of [["@first", "2009125912"], ["@second", "2007958960"]]) {
    const context = {
      account: { provider: "line_oa", provider_account_id: basic },
      config: { api_url: `https://admin.example.com/api/omnichat/line_oa/tenant-1/${channel}` },
    };
    assert.equal(resolve(context), channel);
    assert.equal(resolve({ ...context, config: { ...context.config, canonical_provider_account_id: " explicit " } }), "explicit");
    assert.equal(resolve({ ...context, config: { api_url: "https://server.example.com/custom/api" } }), basic);
    assert.equal(resolve({ ...context, account: { provider: "shopee", provider_account_id: "shop-1" } }), "shop-1");
  }
});

for (const provider of ['line_oa', 'shopee']) {
  test(`${provider}: shared checkpoint response caps stale recovery at one week without rewriting stored coverage`, async () => {
    const now = Date.parse('2026-11-04T07:00:00Z');
    const weekAgo = new Date(now - 7 * 24 * 60 * 60 * 1_000).toISOString();
    const start = source.indexOf('  if (message?.type === "get_sync_state")');
    const end = source.indexOf('  if (message?.type === "discard_pending")', start);
    let state;
    const config = { accounts: [] };
    const read = vm.runInNewContext(`(message => new Promise(resolve => {
      const respond = resolve;
      ${source.slice(start, end)}
    }))`, {
      Date: class extends Date { static now() { return now; } },
      exclusive: action => action(), getAccountScanState: async () => ({ state }),
      STORAGE: { config: "config" }, readStorage: async () => ({ config }), findAccountConfig, historySyncSettings,
      historySinceMs: days => now - days * 24 * 60 * 60 * 1_000,
    });
    for (const watermark of ['2026-10-02T08:22:04.759Z', '2026-11-03T07:00:00.000Z', weekAgo, null, 'invalid']) {
      state = { version: 1, watermark, in_progress: true, conversations: { chat: { event_timestamp: '2026-11-03T08:00:00Z', message_id: 'id' } } };
      const saved = JSON.stringify(state);
      const result = await read({ type: 'get_sync_state', provider, provider_account_id: 'account' });
      assert.equal(result.ok, true);
      assert.equal(result.checkpoint.watermark, watermark === '2026-10-02T08:22:04.759Z' ? weekAgo : watermark);
      assert.equal(result.checkpoint.conversations, state.conversations);
      assert.equal(JSON.stringify(state), saved, 'read must not mark skipped history as durably complete');
    }
    config.history_days = 30;
    config.accounts.push({ provider, provider_account_id: 'selected', history_days: 7 });
    const selected = await read({ type: 'get_sync_state', provider, provider_account_id: 'selected' });
    assert.equal(selected.history_days, 7);
    const explicit = await read({ type: 'get_sync_state', provider, provider_account_id: 'account' });
    assert.equal(explicit.history_days, 30);
    assert.equal(explicit.history_since_ms, now - 30 * 24 * 60 * 60 * 1_000);
  });
}

for (const provider of ["line_oa", "shopee"]) {
  test(`${provider}: ownership gates routine polling while manual sync keeps its checkpoint flow`, async () => {
    const start = source.indexOf('  if (message?.type === "get_sync_state")');
    const end = source.indexOf('  if (message?.type === "discard_pending")', start);
    let selections = 0;
    let reads = 0;
    let mutationQueueReads = 0;
    let ownerTabId = 1;
    const read = vm.runInNewContext(`(message => new Promise(resolve => {
      const respond = resolve;
      ${source.slice(start, end)}
    }))`, {
      _sender: { tab: { id: 2 } },
      exclusive: action => { mutationQueueReads++; return action(); },
      PROVIDER_STATUS_RESPONSE_TIMEOUT_MS: Infinity,
      getAccountScanState: async () => { reads++; return { state: {} }; },
      STORAGE: {}, readStorage: async () => ({}), readAccountState: (_state, _key, fallback) => fallback, findAccountConfig, historySyncSettings,
      accountContextFor: () => ({ key: "account" }), hasLocalConsent: () => true,
      pollingOwner: { select: async () => { selections++; return { tab: { id: ownerTabId } }; } },
    });
    const manual = await read({ type: "get_sync_state", provider, provider_account_id: "account", request_id: "manual-uuid:checkpoint" });
    assert.equal(manual.ok, true);
    assert.equal(reads, 1);
    assert.equal(selections, 0);
    const poll = await read({ type: "get_sync_state", provider, provider_account_id: "account", request_id: "poll:uuid:checkpoint" });
    assert.equal(poll.polling_allowed, false);
    assert.equal(reads, 1);
    assert.equal(selections, 1);

    ownerTabId = 2;
    const retry = await read({ type: "get_sync_state", provider, provider_account_id: "account", request_id: "poll:retry:checkpoint" });
    assert.equal(retry.ok, true);
    assert.equal(reads, 2);
    assert.equal(selections, 2);
    assert.equal(mutationQueueReads, 1, "only manual sync waits on the general mutation queue");
    if (provider === "shopee") {
      const list = () => read({ type: "get_sync_state", provider, request_id: "poll:list-1-123:checkpoint" });
      assert.equal((await list()).ok, true);
      ownerTabId = 1;
      assert.equal((await list()).polling_allowed, false);
      assert.equal(selections, 4);
      assert.equal(reads, 2, "list checks still require ownership but never load conversation cursors");
    }
  });
}

for (const failedProvider of [null, "line_oa"]) {
  test(`reattachment immediately runs shared recovery after all provider tabs (${failedProvider ?? "all healthy"})`, async () => {
    const events = [];
    let finishRecovery;
    const recovery = new Promise(resolve => { finishRecovery = resolve; });
    const start = source.indexOf("async function reattachOpenProviderBridges(");
    const end = source.indexOf("\nasync function autoStartSellerCentreTab", start);
    const reattach = vm.runInNewContext(`(${source.slice(start, end)})`, {
      providerAdapters: { list: () => ["line_oa", "shopee"].map(id => ({ id,
        tabQueryPattern: id, matchesUrl: url => url === id })) },
      chrome: { tabs: { query: async ({ url }) => [{ id: 1, url }] } },
      reconnectProviderTab: async tab => {
        events.push(tab.url);
        if (tab.url === failedProvider) throw new Error("Provider unavailable");
      },
      recordUnexpected: async () => {},
      runProviderHealthWatchdog: async () => { events.push("recover"); await recovery; },
    });
    let completed = false;
    const task = reattach().then(() => { completed = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ["line_oa", "shopee", "recover"]);
    assert.equal(completed, false, "reattachment includes recovery instead of waiting for an alarm");
    finishRecovery();
    await task;
  });
}

for (const provider of ["line_oa", "shopee"]) {
  test(`${provider}: a replacement tab restores polling as soon as its bridge is verified`, async () => {
    let onUpdated, finishVerification;
    const verification = new Promise(resolve => { finishVerification = resolve; });
    const events = [];
    const start = source.indexOf("chrome.tabs.onUpdated.addListener(");
    const end = source.indexOf("\nchrome.tabs.onRemoved.addListener", start);
    vm.runInNewContext(source.slice(start, end), {
      chrome: { tabs: { onUpdated: { addListener: listener => { onUpdated = listener; } } } },
      providerAdapters: { list: () => [{ id: provider, matchesUrl: url => url === provider }] },
      invalidateProviderTab: () => events.push("invalidate"),
      reconnectProviderTab: async tab => { assert.equal(tab.id, 42); events.push("verify"); await verification; },
      runProviderHealthWatchdog: async () => { events.push("recover"); },
      recordUnexpected: () => assert.fail("the healthy replacement must not report an error"),
    });
    onUpdated(42, { status: "loading" }, { url: provider });
    onUpdated(42, { status: "complete" }, { url: "unrelated" });
    assert.deepEqual(events, ["invalidate"], "unrelated tabs must not trigger provider recovery");
    onUpdated(42, { status: "complete" }, { url: provider });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ["invalidate", "verify"], "recovery must wait for verified injection");
    finishVerification();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ["invalidate", "verify", "recover"], "no minute alarm or manual Sync is needed");
  });
}
