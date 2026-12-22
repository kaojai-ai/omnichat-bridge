import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import "../extension/lib/provider-adapters.js";
import { LINE_PERSONAL_ORIGINS } from "../extension/lib/line-personal.js";
import { permissionPatterns } from "../extension/lib/permission-patterns.js";
import { accountOrigins } from "../extension/lib/config.js";

const popup = await readFile(new URL("../extension/popup.js", import.meta.url), "utf8");
const personal = await readFile(new URL("../extension/line-personal-client.js", import.meta.url), "utf8");

const permissionHelpers = popup.slice(popup.indexOf("function requestTargetPermission("), popup.indexOf("function setStatusAppearance("));

test("Sync checks grants without requesting permission after asynchronous work", async () => {
  let granted = true;
  const scope = vm.createContext({ permissionPatterns, t: key => key, chrome: { permissions: {
    contains: async ({ origins }) => { assert.deepEqual(Array.from(origins), ["https://server.example/*"]); return granted; },
    request: () => assert.fail("Permission checks must never prompt"),
  } } });
  vm.runInContext(permissionHelpers, scope);
  await scope.checkTargetPermission(["wss://server.example/live", "https://server.example/events"]);
  granted = false;
  await assert.rejects(scope.checkTargetPermission(["https://server.example/events"]), /serverAccessNeeded/);
});

for (const outcome of ["declined", "granted", "rejected", "thrown"]) {
  test(`Save configuration persists independently of permission: ${outcome}`, async () => {
    const changes = [];
    let finishPermission;
    let status;
    let click;
    const button = { addEventListener: (_event, handler) => { click = handler; } };
    const config = { accounts: [
      { provider: "shopee", country: "MY", events_url: "https://shop.example/events", commands_url: "wss://shop.example/live", image_server_url: "https://images.example" },
      { provider: "shopee", country: "PH", enabled: false, events_url: "https://disabled.example" },
    ] };
    const scope = vm.createContext({
      permissionPatterns, accountOrigins, storedConfig: { accounts: [] }, STORAGE: { config: "config" },
      document: { querySelector: () => button }, configInput: { value: JSON.stringify(config) }, deviceNameInput: { value: "Device" },
      t: key => key, validateConfigFile: value => value, normalizeDeviceName: value => value,
      renderProviderSelector() {}, renderDeviceNameBadge() {}, logPopup() {}, renderConfigEditor() {}, setConfigStatus: (...args) => { status = args; },
      writeStorage: async values => { changes.push("save"); assert.deepEqual(JSON.parse(JSON.stringify(values.config)), config); },
      autoStartSync: async () => { changes.push("sync"); return true; },
      chrome: { permissions: { request: ({ origins }) => {
        changes.push("request");
        assert.deepEqual(Array.from(origins), ["https://shop.example/*", "https://images.example/*"]);
        if (outcome === "thrown") throw new Error("Permission API unavailable");
        return new Promise((resolve, reject) => {
          finishPermission = () => outcome === "rejected"
            ? reject(new Error("Permission API unavailable"))
            : resolve(outcome === "granted");
        });
      } } },
    });
    const handler = popup.slice(popup.indexOf('document.querySelector("#save-config").addEventListener'), popup.indexOf('document.querySelector("#import-config").addEventListener'));
    vm.runInContext(permissionHelpers + handler, scope);
    const task = click({ currentTarget: button });
    assert.deepEqual(changes, ["request", "save"], "save starts without waiting for the permission result");
    finishPermission?.();
    await task;
    assert.deepEqual(changes, outcome === "granted" ? ["request", "save", "sync"] : ["request", "save"]);
    if (outcome === "rejected" || outcome === "thrown") {
      assert.deepEqual(status, ["Configuration saved. Permission API unavailable", true]);
    }
    assert.equal(button.disabled, false);
  });
}

for (const granted of [false, true]) {
  test(`LINE Connect requests access before awaiting consent; grant=${granted}`, async () => {
    let requested = false, starts = 0;
    const scope = vm.createContext({ session: null, AbortController, Date, scope: "setup", closed: false, stopping: false,
      LINE_PERSONAL_ORIGINS, permissionPatterns,
      ui: { connect: {}, disconnect: {}, "delete-account": {} },
      chrome: { permissions: { request: ({ origins }) => {
        requested = true;
        assert.deepEqual(Array.from(origins), ["https://legy.line-apps.com/*", "https://obs.line-apps.com/*"]);
        return Promise.resolve(granted);
      } } },
      requireConsent: async () => { assert.equal(requested, true); return true; }, report() {}, changed() {},
      navigator: { locks: { request: async (_key, _options, callback) => callback({}) } },
      personalSessionStorage: async () => ({ get: async () => undefined }),
      runConnection: async () => { starts++; },
    });
    vm.runInContext(personal.slice(personal.indexOf("function requestLinePersonalAccess"), personal.indexOf("function waitForReconnect")), scope);
    vm.runInContext(personal.slice(personal.indexOf("async function connect({"), personal.indexOf('ui.connect.addEventListener("click"')), scope);
    const task = scope.connect();
    assert.equal(requested, true);
    await task;
    assert.equal(starts, granted ? 1 : 0);
    assert.equal(Boolean(scope.session), granted);
  });
}


for (const [consent, permission, token, paused] of [
  [true, true, "saved-fixture"],
  [true, true, undefined],
  [false, true, "saved-fixture"],
  [true, false, "saved-fixture"],
  [true, true, "saved-fixture", true],
]) {
  test(`LINE startup only resumes with consent, permission and a saved token (${consent}/${permission}/${Boolean(token)}/${Boolean(paused)})`, async () => {
    const storage = { get: async (key) => ({ authToken: token, paused })[key] };
    let started;
    const context = vm.createContext({
      session: null, closed: false, stopping: false, scope: "setup", AbortController,
      LINE_PERSONAL_ORIGINS, permissionPatterns,
      chrome: { permissions: { contains: async () => permission } },
      requireConsent: async () => consent,
      personalSessionStorage: async () => storage,
      navigator: { locks: { request: async (_key, _options, callback) => callback({}) } },
      ui: { connect: {}, disconnect: {}, "delete-account": {} },
      report() {},
      runConnection: async (value) => { started = value; },
    });
    vm.runInContext(personal.slice(personal.indexOf("async function connect({"), personal.indexOf('ui.connect.addEventListener("click"')), context);
    await context.connect({ resume: true });
    assert.equal(Boolean(started), Boolean(consent && permission && token && !paused));
    if (started) {
      assert.equal(started.storage, storage);
      assert.equal(started.recovering, true);
    }
  });
}

test("LINE Personal server permission scope excludes LINE transport hosts", () => {
  const origins = accountOrigins({ accounts: [{ provider: "line_personal", events_url: "https://bridge.example/events" }] });
  assert.deepEqual(origins, ["https://bridge.example/events"]);
});

test("Disconnect preserves the LINE checkpoint and deletion clears the current account", async () => {
  const storageByScope = new Map([
    ["current", { authToken: "saved-fixture", syncRevisions: { revision: 42 } }],
    ["other", { syncRevisions: { revision: 7 } }],
  ]);
  const controller = new AbortController();
  const ui = { account: {}, authorization: {}, pin: {}, connect: {}, disconnect: {}, "delete-account": {} };
  const context = vm.createContext({
    session: { controller }, stopping: false, scope: "current", ui,
    setAccountPaused: async (id, paused) => { assert.equal(id, "current"); assert.equal(paused, true); },
    pauseChannel: { postMessage: id => assert.equal(id, "current") },
    changed() {}, report() {}, receipts: new Map(),
    navigator: { locks: { request: async (_key, callback) => callback() } },
    personalSessionStorage: async (scope) => ({
      set: async (key, value) => { storageByScope.get(scope)[key] = value; },
      clear: async () => { storageByScope.set(scope, {}); },
    }),
  });
  vm.runInContext(personal.slice(personal.indexOf("async function disconnect("), personal.indexOf("function reportStorageFailure(")), context);

  await context.disconnect();
  assert.equal(controller.signal.aborted, true);
  assert.deepEqual(storageByScope.get("current"), {
    authToken: "saved-fixture", syncRevisions: { revision: 42 }, paused: true,
  });
  assert.equal(ui["delete-account"].hidden, false);

  await context.disconnect({ erase: true });
  assert.deepEqual(storageByScope.get("current"), {});
  assert.deepEqual(storageByScope.get("other"), { syncRevisions: { revision: 7 } });
  assert.equal(ui["delete-account"].hidden, true);
});
