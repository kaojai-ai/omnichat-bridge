import { installProviderPolicy } from "./helpers/provider-policy.js";
import { webcrypto as crypto } from "node:crypto";
import { createSessionEligibility } from "../extension/lib/session-eligibility.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
const source = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
function runWithPolicy(code, globals) {
  const scope = vm.createContext({ preemptAutomaticLogUpload: () => {}, ...globals });
  installProviderPolicy(scope);
  return vm.runInContext(code, scope);
}
const start = source.indexOf("async function openSessionSyncContexts(");
const end = source.indexOf("\nasync function syncAccountsForTab", start);
const context = (provider, id) => ({ key: id, adapter: { id: provider, sendCommands: ["send_text"] }, account: { provider, provider_account_id: id } });
for (const currentId of ["A", "B", null]) {
  test(`sync follows current Shopee session ${currentId} and retains all LINE accounts`, async () => {
    const contexts = [context("shopee", "A"), context("shopee", "B"), context("line_oa", "L1"), context("line_oa", "L2")];
    const skipped = [];
    const select = runWithPolicy(`(${source.slice(start, end)})`, { preemptAutomaticLogUpload: () => {},
      throwIfSyncCancelled: () => {},
      lineSessionContexts: async (contexts) => contexts,
      accountSyncs: new Map(),
      sessionEligibility: createSessionEligibility({ setTimer: () => 1, clearTimer: () => {} }),
      shopeeAdapter: { id: "shopee" }, crypto, STORAGE: {},
      findReadyProviderChatTab: async () => ({ id: 42 }), findProviderChatTab: async () => null,
      detectOpenProviderAccount: async () => ({ ok: Boolean(currentId) }),
      providerTabStatus: async () => ({ current_provider_account_id: currentId, provider_account_ids: ["A", "B"] }),
      readStorage: async () => ({}), configuredAccountContexts: () => contexts,
      recordLog: async (_level, _area, _event, _message, data) => skipped.push(data.provider_account_id),
      updateScopedState: async (_storage, _key, patch) => { if (typeof patch === "function") patch({}); },
    });
    const selected = await select(contexts, { controller: { signal: {} } });
    assert.deepEqual(Array.from(selected, (entry) => entry.key), [...(currentId ? [currentId] : []), "L1", "L2"]);
    assert.deepEqual(skipped, ["A", "B"].filter((id) => id !== currentId));
  });
}
test("LINE-only sync does not inspect a Shopee session", async () => {
  const select = runWithPolicy(`(${source.slice(start, end)})`, { preemptAutomaticLogUpload: () => {},
      throwIfSyncCancelled: () => {},
      lineSessionContexts: async (contexts) => contexts,
      accountSyncs: new Map(),
      sessionEligibility: createSessionEligibility({ setTimer: () => 1, clearTimer: () => {} }),});
  const contexts = [context("line_oa", "L1"), context("line_oa", "L2")];
  assert.equal(await select(contexts, { controller: { signal: {} } }), contexts);
});

test("a failed fresh lookup cannot reuse the previous shop ID", async () => {
  const contexts = [context("shopee", "A"), context("line_oa", "L1")];
  const select = runWithPolicy(`(${source.slice(start, end)})`, { preemptAutomaticLogUpload: () => {},
      throwIfSyncCancelled: () => {},
      lineSessionContexts: async (contexts) => contexts,
      accountSyncs: new Map(),
      sessionEligibility: createSessionEligibility({ setTimer: () => 1, clearTimer: () => {} }),
    shopeeAdapter: {}, crypto, STORAGE: {}, findReadyProviderChatTab: async () => ({ id: 42 }),
    detectOpenProviderAccount: async () => ({ ok: false }),
    providerTabStatus: async () => assert.fail("stale status must not be read"),
    readStorage: async () => ({}), configuredAccountContexts: () => contexts,
    recordLog: async () => {}, updateScopedState: async (_storage, _key, patch) => { if (typeof patch === "function") patch({}); },
  });
  assert.deepEqual(Array.from(await select(contexts, { controller: { signal: {} } }), (entry) => entry.key), ["L1"]);
});

test("Shopee tab recovery continues when the owner is between logins", async () => {
  const start = source.indexOf("async function reconnectProviderTab(tab)");
  const end = source.indexOf("\nfunction invalidateProviderSession", start);
  const calls = [];
  const reconnect = runWithPolicy(`(${source.slice(start, end)})`, { preemptAutomaticLogUpload: () => {},
    providerAdapters: { list: () => [{ id: "shopee", supports: capability => capability === "account_detection", matchesUrl: () => true }] },
    crypto, STORAGE: {}, readStorage: async () => ({}), hasLocalConsent: () => true,
    ensureProviderBridge: async () => calls.push("bridge"),
    detectOpenProviderAccount: async () => ({ ok: false, error: "Logged out" }),
    autoStartSellerCentreTab: async () => calls.push("recovery"),
    ensureLiveConnection: async () => calls.push("connection"),
  });
  await reconnect({ id: 42 });
  assert.deepEqual(calls, ["bridge", "recovery", "connection"]);
});

for (const failureAt of ["tab_lookup", "detection", "status"]) {
  test(`LINE candidates remain available when Shopee ${failureAt} throws`, async () => {
    const contexts = [context("shopee", "A"), context("line_oa", "L1"), context("line_oa", "L2")];
    const synced = [];
    const errors = [];
    const failure = new Error("Receiving end does not exist");
    const lookup = async (stage, result) => {
      if (stage === failureAt) throw failure;
      return result;
    };

    const run = runWithPolicy(`(${source.slice(start, end)})`, { preemptAutomaticLogUpload: () => {},
      shopeeAdapter: {}, crypto, STORAGE: {},
      findReadyProviderChatTab: () => lookup("tab_lookup", { id: 42 }),
      detectOpenProviderAccount: () => lookup("detection", { ok: true }),
      providerTabStatus: () => lookup("status", { current_provider_account_id: "A" }),
      readStorage: async () => ({}), configuredAccountContexts: () => contexts,
      recordUnexpected: async (area, error, details) => errors.push({ area, error, details }),
      recordLog: async () => {}, updateScopedState: async (_storage, _key, patch) => { if (typeof patch === "function") patch({}); },
      hasLocalConsent: () => true, throwIfSyncCancelled: () => {},
      lineSessionContexts: async (contexts) => contexts,
      accountSyncs: new Map(),
      sessionEligibility: createSessionEligibility({ setTimer: () => 1, clearTimer: () => {} }),
      runAccountSync: async (_trigger, _control, account) => {
        synced.push(account.key);
        return { sent: 1 };
      },
    });
    const result = await run(contexts, { controller: new AbortController() });
    assert.deepEqual(Array.from(result, item => item.key), ["L1", "L2"]);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].error, failure);
    assert.equal(errors[0].details.provider, "shopee");
  });
}

for (const outcome of ["superseded", "failure", "recorded_failure"]) {
  const superseded = outcome === "superseded";
  const recorded = outcome === "recorded_failure";
  test(`sync outcome preserves failure state and logs ${superseded ? "typed supersession as INFO" : "a genuine failure according to its recorded boundary"}`, async () => {
    const control = { controller: new AbortController() };
    const logs = [];
    const states = [];
    const run = runWithPolicy(source.slice(source.indexOf("async function runAccountSync("), source.indexOf("\nasync function openSessionSyncContexts")) + "\nrunAccountSync", {
      isCurrentSyncControl: candidate => candidate === control,
      crypto, STORAGE: {}, RESUME_SYNC_COOLDOWN_MS: 0,
      exclusive: async () => ({ context: context("shopee", "A") }),
      throwIfSyncCancelled: () => {},
      lineSessionContexts: async (contexts) => contexts,
      accountSyncs: new Map(),
      sessionEligibility: createSessionEligibility({ setTimer: () => 1, clearTimer: () => {} }),
      recordLog: async (level, area, event) => logs.push({ level, area, event }),
      recordUnexpected: async () => logs.push({ level: "error", event: "failed" }),
      updateScopedState: async (_key, _account, value) => states.push(value),
      attemptDelivery: async () => ({ sent: 0, pending: 0 }),
      providerLabel: adapter => adapter.id,
      syncOpenProvider: async () => { throw Object.assign(new Error("Provider recovery ended."), superseded ? { reason_code: "superseded" } : { recovery_diagnostic_recorded: recorded }); },
      readStorage: async () => ({}), readAccountState: (_stored, _key, fallback) => fallback,
    });
    const result = await run("manual", control, context("shopee", "A"));
    assert.ok(result.error);
    assert.equal(states.at(-1).state, "error");
    assert.equal(logs.filter(log => log.level === "error").length, superseded || recorded ? 0 : 1);
    assert.equal(logs.some(log => log.event === "superseded" && log.level === "info"), superseded);
  });
}

function manualShop(statuses, { conflict = false, cancel = false, onPrepare, peerAt = 0, manual = false, safe = true, loadingUntil = 0, sendingUntil = 0 } = {}) {
  let now = 0;
  const controller = new AbortController();
  const logs = [];
  const tabs = statuses.map((_, i) => ({ id: i + 1, url: "https://seller.shopee.co.th/new-webchat/conversations",
    get status() { return now < loadingUntil ? "loading" : "complete"; } }));
  const control = { retryAccess: manual, tabId: 1, controller };
  const epochs = new Map();
  let reloads = 0;
  const shop = context("shopee", "A");
  const scope = vm.createContext({
    Date: { now: () => now },
    setTimeout(callback, ms) { now += ms; if (cancel) controller.abort(); callback(); },
    providerChatTabById: async (_, id) => tabs[id - 1],
    providerChatTabs: async () => now < peerAt ? tabs.slice(0, 1) : tabs,
    prepareProviderTab: async tab => onPrepare(tab), orderProviderTabs: (_, items) => items,
    providerAccountMatchesTab: () => true, providerTabContext: tab => tab.id + ":" + (epochs.get(tab.id) ?? 0),
    accountSyncs: new Map([["A", control]]), providerTabEpochs: epochs,
    lineTabSyncs: new Map(), providerBridgeChecks: new Map(), providerPolicyTabIds: new Map(),
    activeProviderSendAccounts: { has: () => now < sendingUntil }, replyQueue: { runIfIdle: (_, action) => action(() => true) },
    chrome: { tabs: { reload: async id => {
      reloads++;
      scope.invalidateProviderTab(id, "provider_tab_navigated", tabs[id - 1].url);
    } } },
    detectOpenProviderAccount: async () => ({ ok: true, accounts: [shop.account] }),
    providerReadiness: async () => ({ eligible: true, generation: 3, reason_code: conflict ? "wrong_account" : "ready" }),
    exactProviderAccountTab: async (_, id) => tabs[id - 1],
    providerTabCanSend: status => status.current_provider_account_id === "A",
    providerTabStatus: async tab => {
      const state = statuses[tab.id - 1](now, reloads);
      if (state === "loading") return { current_provider_account_id: null };
      return { current_provider_account_id: state === "other" ? "B" : "A",
        surface: state === "closed" ? "seller-centre" : "new-webchat", chat_open: state !== "closed",
        safe_to_reload: safe, list_ready: state !== "list", history_ready: state !== "history",
        capabilities: { message_recovery: state === "ready" } };
    },
    throwIfSyncCancelled: signal => signal.throwIfAborted(),
    recordLog: async (...args) => logs.push(args.at(-1)),
  });
  vm.runInContext(source.slice(source.indexOf("function shopeeSyncError("), source.indexOf("// Display metadata")), scope);
  vm.runInContext(source.slice(source.indexOf("function invalidateProviderTab("), source.indexOf("chrome.tabs.onUpdated.addListener")), scope);
  return { reloads: () => reloads, run: () => scope.manualSyncTab(shop, 1, { signal: controller.signal, control }), elapsed: () => now, logs };
}

test("manual Shopee sync uses current tab first and immediately falls back to a ready same-shop tab", async () => {
  for (const first of ["ready", "list"]) {
    const h = manualShop([() => first, () => "ready"]);
    assert.equal((await h.run()).tab.id, first === "ready" ? 1 : 2);
    assert.equal(h.elapsed(), 0);
  }
});

test("one click resumes as soon as the same shop becomes ready in either tab", async () => {
  const loading = ms => ms >= 1500 ? "ready" : "list";
  for (const states of [[loading], [() => "history", loading]]) {
    const h = manualShop(states);
    assert.equal((await h.run()).tab.id, states.length);
    assert.equal(h.elapsed(), 1500);
  }
});

test("partial tabs never combine their evidence or multiply the timeout", async () => {
  for (const missing of ["list", "history"]) {
    const h = manualShop([() => missing, () => missing === "list" ? "history" : "list"]);
    await assert.rejects(h.run(), { syncReason: missing + "_missing" });
    assert.equal(h.elapsed(), 15000);
    assert.equal(h.logs.length, 0);
  }
});

test("manual sync blocks conflicting shops and respects cancellation while waiting", async () => {
  await assert.rejects(manualShop([() => "ready"], { conflict: true }).run(), { syncReason: "shop_conflict" });
  await assert.rejects(manualShop([() => "list"], { cancel: true }).run(), { name: "AbortError" });
});

test("closed Seller Centre prepares once and resumes without a second click", async () => {
  const opened = [];
  const h = manualShop([ms => opened.length && ms >= 1500 ? "ready" : "closed"], {
    onPrepare: tab => opened.push(tab.id),
  });
  assert.equal((await h.run()).tab.id, 1);
  assert.deepEqual(opened, [1]);
  assert.equal(h.elapsed(), 1500);
});

test("a ready peer avoids opening a closed panel and a newly opened tab joins the wait", async () => {
  const opened = [];
  for (const peerAt of [0, 1500]) {
    const h = manualShop([() => peerAt ? "list" : "closed", () => "ready"], { peerAt, onPrepare: tab => opened.push(tab.id) });
    assert.equal((await h.run()).tab.id, 2);
    assert.equal(h.elapsed(), peerAt);
  }
  assert.deepEqual(opened, []);
});

test("a conflicting shop appearing while preparing blocks selection", async () => {
  const h = manualShop([() => "list", () => "other"], { peerAt: 750 });
  await assert.rejects(h.run(), { syncReason: "shop_conflict" });
});

test("a panel that stays closed returns actionable guidance after one preparation attempt", async () => {
  let attempts = 0;
  const h = manualShop([() => "closed"], { onPrepare: () => attempts++ });
  await assert.rejects(h.run(), { syncReason: "chat_closed" });
  assert.equal(attempts, 1);
  assert.equal(h.elapsed(), 15000);
});

test("manual retry reloads once immediately and verifies the new shop", async () => {
  for (const outcome of ["ready", "list", "other"]) {
    const h = manualShop([(_, reloads) => reloads ? outcome : "list"], { manual: true });
    if (outcome === "ready") assert.equal((await h.run()).tab.id, 1);
    else await assert.rejects(h.run(), { syncReason: outcome === "list" ? "list_missing" : "shop_conflict" });
    assert.equal(h.reloads(), 1);
    assert.equal(h.elapsed(), outcome === "list" ? 15000 : 0);
  }
});

test("manual retry leaves drafts untouched and prefers a ready peer", async () => {
  const blocked = manualShop([() => "list"], { manual: true, safe: false });
  await assert.rejects(blocked.run(), { syncReason: "reload_blocked" });
  assert.equal(blocked.reloads(), 0);
  assert.equal(blocked.elapsed(), 0);
  const peer = manualShop([() => "list", () => "ready"], { manual: true });
  assert.equal((await peer.run()).tab.id, 2);
  assert.equal(peer.reloads(), 0);
});

test("a verified peer takes over while the reloaded source has no identity yet", async () => {
  const h = manualShop([(_, n) => n ? "loading" : "list", (_, n) => n ? "ready" : "list"], { manual: true });
  assert.equal((await h.run()).tab.id, 2);
  assert.equal(h.reloads(), 1);
  assert.equal(h.elapsed(), 0);
});

test("manual retry resumes on the first ready probe after reload", async () => {
  const h = manualShop([(ms, n) => !n ? "list" : ms < 750 ? "loading" : "ready"], { manual: true });
  assert.equal((await h.run()).tab.id, 1);
  assert.equal(h.elapsed(), 750);
  assert.equal(h.reloads(), 1);
});

for (const delay of ["loadingUntil", "sendingUntil"]) {
  test("manual retry rechecks eligibility after " + delay, async () => {
    const h = manualShop([(_, n) => n ? "ready" : "list"], { manual: true, [delay]: 750 });
    assert.equal((await h.run()).tab.id, 1);
    assert.equal(h.reloads(), 1);
    assert.equal(h.elapsed(), 750);
  });
}

test("a delayed reload shares the original deadline and cannot repeat", async () => {
  const h = manualShop([() => "list"], { manual: true, sendingUntil: 3000 });
  await assert.rejects(h.run(), { syncReason: "list_missing" });
  assert.equal(h.reloads(), 1);
  assert.equal(h.elapsed(), 15000);
});
