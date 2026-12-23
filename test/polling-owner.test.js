import test from "node:test";
import assert from "node:assert/strict";
import { createPollingOwner } from "../extension/lib/polling-owner.js";

function fixture() {
  const stored = new Map();
  const events = [];
  let candidates = [{ id: 1 }, { id: 2 }];
  const options = {
    load: async context => stored.get(context.key),
    save: async (context, owner) => { events.push(`save:${owner.tab_id}`); stored.set(context.key, owner); },
    tabs: async () => [...candidates],
    verify: async () => ({ ready: true }),
    contextOf: (_context, tab) => `epoch:${tab.id}`,
    beforeHandover: async (_context, previous) => { events.push(`stop:${previous.tab_id}`); },
  };
  return { options, stored, events, setTabs: tabs => { candidates = tabs; } };
}

test("concurrent polling starts and worker restarts retain one owner per account", async () => {
  const { options, stored } = fixture();
  const owner = createPollingOwner(options);
  const context = { key: "account" };
  const first = owner.select(context, { id: 1 });
  const second = owner.select(context, { id: 2 });
  assert.equal(first, second);
  assert.equal((await first).tab.id, 1);
  assert.equal((await createPollingOwner(options).select(context, { id: 2 })).tab.id, 1);
  assert.equal((await owner.select({ key: "other" }, { id: 2 })).tab.id, 2);
  assert.equal(stored.size, 2);
});

test("handover stops the old owner before granting its verified replacement", async () => {
  const { options, events, setTabs } = fixture();
  let verified = 1;
  options.verify = async (_context, tab) => tab.id === verified ? {} : null;
  const owner = createPollingOwner(options);
  const context = { key: "account" };
  await owner.select(context);
  verified = 2;
  await owner.select(context);
  assert.deepEqual(events, ["save:1", "stop:1", "save:2"]);
  assert.equal(owner.isCurrent(context.key, 1, "epoch:1"), false);
  assert.equal(owner.isCurrent(context.key, 2, "epoch:2"), true);
  setTabs([]);
  await assert.rejects(owner.select(context), /No verified/);
});

test("failed handover never grants a competing polling owner", async () => {
  const { options, stored } = fixture();
  const context = { key: "account" };
  stored.set(context.key, { tab_id: 1 });
  options.verify = async (_context, tab) => tab.id === 2 ? {} : null;
  options.beforeHandover = async () => { throw new Error("Sync still running"); };
  await assert.rejects(createPollingOwner(options).select(context), /Sync still running/);
  assert.equal(stored.get(context.key).tab_id, 1);
});

test("navigation during verification cannot grant stale ownership", async () => {
  const { options } = fixture();
  let epoch = 1;
  options.contextOf = () => epoch;
  options.verify = async () => { epoch++; return {}; };
  await assert.rejects(createPollingOwner(options).select({ key: "account" }), /No verified/);
});

test("Shopee keeps a healthy owner, then rechecks a simultaneous routine poll on failover", async () => {
  const { options, events, stored } = fixture();
  let connected = true;
  options.verify = async (_context, tab) => ({ healthy: tab.id === 2 || connected });
  const owner = createPollingOwner(options);
  const context = { key: "shop", adapter: { id: "shopee" } };
  const watchdog = () => owner.select(context, { id: 2 }, status => status.healthy);
  await owner.select(context, { id: 1 });
  assert.equal((await watchdog()).tab.id, 1);
  assert.equal(stored.get("shop").catch_up_at, undefined);
  connected = false;
  const routine = owner.select(context, { id: 1 });
  const recovery = watchdog();
  assert.equal((await routine).tab.id, 1);
  const replacement = await recovery;
  assert.equal(replacement.tab.id, 2);
  assert.ok(replacement.catchUpAt > 0);
  const restarted = await createPollingOwner(options).select(context, { id: 1 });
  assert.equal(restarted.tab.id, 2);
  assert.equal(restarted.catchUpAt, replacement.catchUpAt);
  assert.deepEqual(events, ["save:1", "stop:1", "save:2"]);
});

test("both routine polling and watchdog defer a handover when a reply arrives", async () => {
  const { options, events, stored, setTabs } = fixture();
  let idle = true;
  const owner = createPollingOwner({ ...options, canSwitch: () => idle, beforeHandover: async () => { idle = false; } });
  const context = { key: "shop" };
  await owner.select(context, { id: 1 });
  setTabs([{ id: 2 }]);
  assert.equal(await owner.select(context, { id: 2 }), false);
  assert.equal(await owner.select(context, { id: 2 }, () => true), false);
  assert.equal(stored.get("shop").tab_id, 1);
  assert.deepEqual(events, ["save:1"]);
});
