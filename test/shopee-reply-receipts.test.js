import assert from "node:assert/strict";
import test from "node:test";
import { createShopeeReplyReceipts } from "../extension/lib/shopee-reply-receipts.js";

function storage() {
  let entries;
  return {
    read: async () => structuredClone(entries),
    write: async (value) => { entries = structuredClone(value); },
  };
}

test("replaying a Shopee command after restart returns the original message without sending again", async () => {
  const disk = storage();
  const sent = { ok: true, provider_message_id: "provider-reply" };
  assert.deepEqual(await createShopeeReplyReceipts(disk)("command-1", async () => sent), sent);
  assert.deepEqual(await createShopeeReplyReceipts(disk)("command-1", () => assert.fail("dispatched twice")), sent);
});

test("an interrupted Shopee command remains uncertain after restart and cannot dispatch again", async () => {
  const disk = storage();
  const interrupted = await createShopeeReplyReceipts(disk)("command-1", async () => { throw new Error("interrupted"); });
  assert.equal(interrupted.uncertain, true);
  const result = await createShopeeReplyReceipts(disk)("command-1", () => assert.fail("dispatched twice"));
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, true);
  assert.equal(result.retryable, false);
});
