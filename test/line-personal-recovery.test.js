import assert from "node:assert/strict";
import test from "node:test";
import { monitorPersonal, recoveryDecision } from "../extension/lib/line-personal-recovery.js";

const account = { provider_account_id: "u" + "1".repeat(32) };
const saved = { signedIn: true, paused: false };
const page = { tabId: 9, documentId: "doc", documentUrl: "chrome-extension://test/line-personal.html" };

test("distinguishes quiet polls, active catchup, silent clients and interactive sign-in", () => {
  const now = 500_000;
  const decide = beat => recoveryDecision({ saved, pages: [page], beat: { tab: 9, at: now, started: 0, ...beat }, now });
  assert.equal(decide({ poll: now }), "healthy");
  assert.equal(decide({ poll: now - 198_000, at: now - 18_000 }), "healthy");
  assert.equal(decide({ poll: now - 218_000, at: now - 18_000 }), "stale");
  assert.equal(decide({ poll: 1, progress: now }), "stale");
  assert.equal(decide({ poll: 1, progress: now, preparingSince: now - 210_000 }), "working");
  assert.equal(recoveryDecision({ saved, pages: [page], now: 900_000, beat: { tab: 9, at: 900_000, started: 1, preparingSince: 2, progress: 899_999 } }), "stale");
  assert.equal(decide({ poll: now, progress: now, stalledSince: 1 }), "stale");
  assert.equal(decide({ poll: 1 }), "stale");
  assert.equal(decide({ at: 1 }), "silent");
  assert.equal(decide({ blocked: true }), "attention");
});

test("missing setup tab recovers once, respects pause, and correlates the successful poll", async t => {
  const data = {}, events = [], created = [], reloaded = [];
  let pages = [];
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  globalThis.chrome = {
    runtime: { getURL: () => page.documentUrl, getContexts: async () => pages },
    storage: { session: { get: async () => data, set: async patch => Object.assign(data, patch) } },
    tabs: { create: async opts => created.push(opts), reload: async id => reloaded.push(id) },
  };
  const log = async (level, area, event, message, details) => events.push({ event, details });
  const tick = (state = saved, allow = true) => monitorPersonal([account], log, async () => allow,
    async scope => scope === "setup" ? state : {}, async () => Boolean(state.paused));
  await tick({ ...saved, paused: true });
  await tick({}, true);
  await tick(saved, false);
  assert.equal(created.length, 0);
  await tick();
  await tick();
  assert.deepEqual(created, [{ url: page.documentUrl, active: false }]);
  pages = [page];
  data["personalBeat:setup"] = { at: Date.now(), tab: 9, poll: Date.now() };
  await tick();
  assert.equal(events.at(-1).event, "personal_healthy");
  assert.equal(events.at(-1).details.request_id, events.find(e => e.event === "personal_opened").details.request_id);
  data["personalBeat:setup"].poll = 1;
  await tick();
  await tick();
  assert.deepEqual(reloaded, [9]);
  await tick({ ...saved, paused: true });
  pages = [];
  await tick({ ...saved, paused: true });
  assert.equal(created.length, 1);
});

test("a signed-in scoped session uses its own URL and a paused peer stays closed", async t => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  const opened = [];
  globalThis.chrome = {
    runtime: { getURL: () => page.documentUrl, getContexts: async () => [] },
    storage: { session: { get: async () => ({}), set: async () => {} } },
    tabs: { create: async opts => opened.push(opts.url) },
  };
  const peer = { provider_account_id: "u" + "2".repeat(32) };
  await monitorPersonal([account, peer], async () => {}, async () => true, async scope =>
    scope === peer.provider_account_id ? { ...saved, paused: true } : saved, async id => id === peer.provider_account_id);
  assert.deepEqual(opened, [page.documentUrl + "?account=" + account.provider_account_id]);
});

test("a paused setup owner suppresses a signed-in account tab, including pause during repair", async t => {
  const priorChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = priorChrome; });
  globalThis.chrome = {
    runtime: { getURL: () => page.documentUrl, getContexts: async () => [] },
    storage: { session: { get: async () => ({}), set: async () => {} } },
    tabs: { create: assert.fail, reload: assert.fail },
  };
  const read = async scope => scope === "setup" ? { ...saved, owner: account.provider_account_id, paused: true } : saved;
  const events = [];
  for (const initial of [true, false]) {
    let paused = initial;
    await monitorPersonal([account], async (_, area, event) => events.push(event),
      async () => { paused = true; return true; }, read, async () => paused);
  }
  assert.deepEqual(events, ["personal_paused", "personal_missing"]);
});

test("a verified idle session and first retry get bounded grace without reporting a completed poll", () => {
  const now = 1_000_000;
  const decide = extra => recoveryDecision({ saved, pages: [page], now,
    beat: { tab: 9, started: 1, at: now - 19000, poll: now - 262424, ...extra } });
  assert.equal(decide({ stalledSince: now - 81773 }), "working");
  assert.equal(decide({ stalledSince: now - 220000 }), "stale");
  assert.equal(decide({ senderVerifiedAt: now - 10000 }), "working");
  assert.equal(decide({ senderVerifiedAt: now - 10000, idleVerified: true }), "idle");
  assert.equal(decide({ senderVerifiedAt: now - 220000 }), "stale");
  assert.equal(decide({ senderVerifiedAt: now, capture: { backlog: true } }), "stale");
  assert.equal(decide({ senderVerifiedAt: now, stalledSince: now - 230000 }), "stale");
});

test("a poll completing during the repair checks cancels a stale reload", async t => {
  const previous = globalThis.chrome;
  t.after(() => { globalThis.chrome = previous; });
  const beat = { at: Date.now(), started: 1, tab: 9, poll: 1 };
  globalThis.chrome = {
    runtime: { getURL: () => page.documentUrl, getContexts: async () => [page] },
    storage: { session: { get: async () => ({ "personalBeat:setup": { ...beat } }), set: async () => {} } },
    tabs: { reload: assert.fail },
  };
  let checked = false;
  await monitorPersonal([account], async () => {}, async () => {
    checked = true;
    beat.at = beat.poll = Date.now();
    return true;
  }, async scope => scope === "setup" ? saved : {}, async () => false);
  assert.equal(checked, true);
});
