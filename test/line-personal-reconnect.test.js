import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../extension/line-personal-client.js", import.meta.url), "utf8");
const recovery = source.slice(source.indexOf("function waitForReconnect("), source.indexOf("async function history("));

test("automatic LINE sync backs off, resets after success, and stops on rejected login", async () => {
  const delays = [];
  const controller = new AbortController();
  const reconnect = Object.assign(new EventTarget(), { hidden: true });
  const countdown = { hidden: true };
  const connect = {};
  const deleted = [];
  const statuses = [];
  let persisted = 0;
  let attempts = 0;
  let permissionRequests = 0;
  const value = {
    controller,
    ready: true,
    bootstrapRequested: true,
    storage: {
      get: async () => undefined,
      set: async () => { persisted++; },
      delete: async (key) => { deleted.push(key); },
    },
    base: { talk: { sync: async () => {
      attempts++;
      if (attempts === 3) return {};
      if (attempts === 5) throw { data: { code: "NOT_AUTHORIZED_DEVICE" } };
      throw new Error("temporary failure");
    } } },
  };
  const context = vm.createContext({
    ui: { reconnect, countdown, connect },
    scope: "configured-account",
    receipts: new Map(),
    active: () => !controller.signal.aborted,
    configured: async () => true,
    heartbeat() {}, changed() {}, chrome: { runtime: { sendMessage: async () => {} } },
    requestLinePersonalAccess: () => { permissionRequests++; return Promise.resolve(true); },
    report: (...args) => statuses.push(args),
    setInterval: () => 0,
    clearInterval() {},
    setTimeout: (finish, delay) => {
      delays.push(delay);
      setImmediate(finish);
      return 0;
    },
    clearTimeout() {},
  });
  vm.runInContext(recovery, context);
  await context.poll(value);
  assert.deepEqual(delays, [2000, 4000, 250, 2000]);
  assert.equal(persisted, 1);
  assert.equal(permissionRequests, 0, "automatic retries do not request access");
  assert.equal(value.ready, false);
  assert.equal(reconnect.hidden, true);
  assert.equal(countdown.hidden, true);
  assert.equal(connect.textContent, "Reconnect LINE");
  assert.deepEqual(deleted, ["authToken"]);
  assert.ok(statuses.some(([, , ready]) => ready));
});

for (const manual of [false, true]) {
  test(`${manual ? "manual" : "automatic"} reconnect starts a fresh client under the same connection lock`, async () => {
    const reconnect = Object.assign(new EventTarget(), { hidden: true });
    const previous = {
      controller: new AbortController(),
      storage: { get: async () => undefined },
      base: { talk: { sync: async () => { throw new Error("temporary failure"); } } },
      forwardStartedAt: 42,
      bootstrapRequested: true,
    };
    const attempts = [];
    const delays = [];
    const diagnostics = [];
    let permissionRequests = 0;
    const context = vm.createContext({
      session: previous, closed: false, AbortController,
      ui: { reconnect, countdown: {}, connect: {}, disconnect: {} },
      active: (value) => context.session === value && !value.controller.signal.aborted,
      configured: async () => true,
      heartbeat() {}, changed() {}, report() {},
      chrome: { runtime: { sendMessage: async (message) => diagnostics.push(message.details.stage) } },
      setInterval: () => 0, clearInterval() {},
      setTimeout: (finish, delay) => {
        delays.push(delay);
        if (!manual) setImmediate(finish);
        return 0;
      }, clearTimeout() {},
      requestLinePersonalAccess: async () => { permissionRequests++; return true; },
      start: async (value) => {
        attempts.push(value);
        if (value !== previous) return;
        try { return await context.poll(value); }
        finally { value.controller.abort(); }
      },
    });
    vm.runInContext(recovery, context);
    vm.runInContext(source.slice(source.indexOf("async function runConnection("), source.indexOf("async function disconnect(")), context);
    const stopped = context.runConnection(previous);
    if (manual) {
      await new Promise(setImmediate);
      assert.equal(reconnect.hidden, false);
      reconnect.dispatchEvent(new Event("click"));
      assert.equal(permissionRequests, 1, "manual reconnect requests access directly from the click");
    }
    await stopped;
    assert.equal(attempts.length, 2);
    assert.equal(permissionRequests, Number(manual));
    assert.deepEqual(delays, manual ? [2000] : [2000, 4000, 8000]);
    assert.deepEqual(diagnostics, manual ? ["provider_poll"] : ["provider_poll", "provider_poll"]);
    assert.equal(attempts[1].retryDelay, manual ? 4000 : 16000);
    assert.equal(previous.controller.signal.aborted, true);
    assert.notEqual(attempts[1].controller, previous.controller);
    assert.equal(attempts[1].storage, previous.storage);
    assert.equal(attempts[1].forwardStartedAt, 42);
    assert.equal(attempts[1].bootstrapRequested, true);
    assert.equal(reconnect.hidden, true);
    assert.equal(context.session, null);
  });
}

test("a failed bulk capture replays the same poll before committing its checkpoint", async () => {
  const controller = new AbortController();
  const revisions = [], pages = [], commits = [];
  const value = {
    controller, bootstrapRequested: true,
    storage: {
      get: async () => ({ revision: 10 }),
      set: async (_, next) => { commits.push(next.revision); controller.abort(); },
    },
    base: { talk: { sync: async ({ revision }) => {
      revisions.push(revision);
      return { operationResponse: { operations: [11, 12].map(id => ({
        type: "RECEIVE_MESSAGE", revision: id, message: { id },
      })) } };
    } } },
  };
  const context = vm.createContext({
    active: () => !controller.signal.aborted, configured: async () => true,
    heartbeat() {}, changed() {}, report() {}, chrome: { runtime: { sendMessage: async () => {} } },
    queue: async (_, page) => {
      pages.push(Array.from(page, m => m.id));
      if (pages.length === 1) throw new Error("incomplete capture");
    },
  });
  vm.runInContext(recovery, context);
  context.waitAfterFailure = async () => false;
  await context.poll(value);
  assert.deepEqual(revisions, [10, 10]);
  assert.deepEqual(pages, [[11, 12], [11, 12]]);
  assert.deepEqual(commits, [12]);
});

test("worker rejects the new diagnostic event, fallback retains sanitized failure context", async () => {
  const emitted = [];
  const context = vm.createContext({
    chrome: { runtime: {
      getManifest: () => ({ version: "1.0.30" }),
      sendMessage: async message => { emitted.push(message); return { ok: emitted.length > 1 }; },
    } },
  });
  vm.runInContext(recovery, context);
  context.logConnectionFailure("poll_batch_persist", new Error("QUEUE_PROTOCOL_MISMATCH"), 3, "trace-1");
  await new Promise(setImmediate);
  assert.deepEqual(emitted.map(m => m.event), ["personal_connection_failure", "recovery_batch_failed"]);
  const { sanitizeLogDetails } = await import("../extension/lib/logs.js");
  const details = sanitizeLogDetails(emitted[1].details);
  assert.equal(details.stage, "poll_batch_persist");
  assert.equal(details.reason_code, "queue_protocol_mismatch");
  assert.equal(details.request_id, "trace-1");
  assert.equal(emitted[1].level, "error");
});

test("quiet polls verify the sender without inventing inbound activity or changing the cursor", async () => {
  let now = 1_000_000, stopped = false, probes = 0;
  const revisions = [], commits = [];
  const value = {
    ready: true, bootstrapRequested: true, lastSuccessfulSyncAt: now - 60_000,
    storage: {
      get: async () => ({ revision: 10 }),
      set: async (_, next) => { commits.push(next.revision); },
    },
    base: { profile: { mid: "owner" }, talk: {
      getProfile: async () => { probes++; return { mid: "owner" }; },
      sync: async ({ revision }) => {
        revisions.push(revision);
        if (revisions.length <= 2) {
          now += 180_000;
          throw new DOMException("deadline", "TimeoutError");
        }
        return { fullSyncResponse: { nextRevision: 11 } };
      },
    } },
  };
  const observations = [];
  const context = vm.createContext({
    session: value, Date: class extends Date { static now() { return now; } },
    active: () => !stopped, configured: async () => true,
    heartbeat() {}, changed() { observations.push(context.status()); }, report() {},
    setTimeout(finish) { stopped = true; finish(); },
  });
  vm.runInContext(recovery + source.slice(source.indexOf("function status("), source.indexOf("async function account(")), context);
  await context.poll(value);
  assert.equal(probes, 2);
  assert.deepEqual(revisions, [10, 10, 10]);
  assert.deepEqual(commits, [11]);
  for (const status of observations.slice(0, 2)) {
    assert.ok(status.send_verified_at);
    assert.equal(status.realtime_connected, false);
    assert.equal(Date.parse(status.last_successful_poll_at_by_account.owner), 940_000);
  }
  assert.equal(observations[2].realtime_connected, true);
});

test("unattended recovery never blocks on Chrome's reload confirmation", () => {
  let beforeUnload;
  const session = { lastSuccessfulSyncAt: Date.now(), unattended: true };
  const context = vm.createContext({
    window: { addEventListener: (_, handler) => { beforeUnload = handler; } },
    session, active: () => true,
  });
  vm.runInContext(source.slice(source.indexOf('window.addEventListener("beforeunload"'), source.indexOf('window.addEventListener("pagehide"')), context);
  beforeUnload({ preventDefault: assert.fail });
  session.unattended = false;
  const event = { preventDefault() {} };
  beforeUnload(event);
  assert.equal(event.returnValue, true);
});

for (const scenario of ["early timeout", "wrong account", "probe failure", "backlog", "stopped"]) {
  test(`idle verification fails closed on ${scenario}`, async () => {
    let now = 1_000_000, probes = 0, stopped = false, retries = 0;
    const value = {
      ready: true, bootstrapRequested: true, capture: { backlog: scenario === "backlog" },
      storage: { get: async () => ({ revision: 10 }), set: assert.fail },
      base: { profile: { mid: "owner" }, talk: {
        sync: async () => {
          now += scenario === "early timeout" ? 400 : 180_000;
          throw new DOMException("deadline", "TimeoutError");
        },
        getProfile: async () => {
          probes++;
          if (scenario === "probe failure") throw new Error("unavailable");
          if (scenario === "stopped") stopped = true;
          return { mid: scenario === "wrong account" ? "other" : "owner" };
        },
      } },
    };
    const context = vm.createContext({
      session: value, Date: class extends Date { static now() { return now; } },
      active: () => !stopped, configured: async () => true,
      heartbeat() {}, changed() {}, report() {}, chrome: { runtime: { sendMessage: async () => {} } },
    });
    vm.runInContext(recovery, context);
    context.waitAfterFailure = async () => { retries++; return true; };
    await context.poll(value);
    assert.equal(probes, ["early timeout", "backlog"].includes(scenario) ? 0 : 1);
    assert.equal(retries, scenario === "stopped" ? 0 : 1);
    assert.ok(!value.idleVerified);
    assert.ok(!value.senderVerifiedAt);
  });
}
