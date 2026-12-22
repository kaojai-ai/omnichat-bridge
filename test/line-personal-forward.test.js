import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { forwardMessages } from "../extension/lib/line-personal-forward.js";

test("100 events become one ordered durable capture with bounded preparation", async () => {
  const items = Array.from({ length: 100 }, (_, id) => ({ id }));
  let busy = 0, peak = 0, calls = 0;
  const count = await forwardMessages(items, {
    signal: new AbortController().signal,
    prepare: async item => {
      peak = Math.max(peak, ++busy);
      await delay(item.id % 2 ? 1 : 3);
      busy--;
      return item;
    },
    enqueue: async messages => {
      calls++;
      assert.deepEqual(messages, items);
      return { ok: true, accepted: 100, queued: 75 }; // 25 already durable
    },
  });
  assert.deepEqual({ count, peak, calls }, { count: 100, peak: 4, calls: 1 });
});

test("a partial capture or cancellation cannot acknowledge the poll", async () => {
  const controller = new AbortController();
  const options = {
    signal: controller.signal,
    prepare: async item => item,
    enqueue: async () => ({ ok: true, accepted: 1 }),
  };
  await assert.rejects(forwardMessages([1, 2], options), /QUEUE_UNAVAILABLE/);
  await assert.rejects(forwardMessages([1], {
    ...options,
    prepare: async item => { controller.abort(); return item; },
    enqueue: assert.fail,
  }), { name: "AbortError" });
});

test("a missing normalized message fails the entire page before any queue write", async () => {
  for (const raw of [[1, null], [null], [1, 2, 3, 4, undefined]]) {
    await assert.rejects(forwardMessages(raw, {
      signal: new AbortController().signal,
      prepare: async item => item,
      enqueue: assert.fail,
    }), /MESSAGE_NORMALIZATION_FAILED/);
  }
});
