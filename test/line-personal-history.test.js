import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../extension/line-personal-client.js", import.meta.url), "utf8");

test("history reports progress before crossing the idle deadline in a busy conversation", async () => {
  const historySource = source.slice(source.indexOf("async function history("), source.indexOf("async function handle("));
  let clock = 0;
  let lastProgress = 0;
  const progress = [];
  const history = runInNewContext(`${historySource}\nhistory`, {
    active: () => true, configured: async () => ({}),
    personalCommandClient: () => ({ talk: {
      getMessageBoxes: async () => [{ id: "synthetic group", lastMessages: [1, 2, 3, 4] }],
    } }),
    queue: async (_value, page, method, signal, progress) => {
      assert.equal(method, "history_recovery");
      for (const item of page) {
        clock += 17_000;
        assert.ok(clock - lastProgress < 60_000, "history idle timer expired despite completed work");
        progress();
      }
      return page.length;
    },
    port: { postMessage() { progress.push(clock); lastProgress = clock; } },
  });
  const result = await history({ historyRequest: {} }, new AbortController().signal);
  assert.equal(result.recovered, 4);
  assert.deepEqual(progress, [0, 17_000, 34_000, 51_000, 68_000]);
});

test("the capture account lookup excludes disabled accounts", async () => {
  const lookup = source.slice(source.indexOf("async function configured("), source.indexOf("function status("));
  const disabled = { provider: "line_personal", provider_account_id: "own", enabled: false };
  const configured = runInNewContext(`${lookup}\nconfigured`, {
    readStorage: async () => ({ config: { accounts: [disabled] }, consent: true }),
    STORAGE: { config: "config", consent: "consent" }, hasLocalConsent: Boolean,
  });
  assert.equal(await configured({ base: { profile: { mid: "own" } } }), undefined);
});
