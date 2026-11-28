import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { MAX_PERSONAL_IMAGE_BYTES, uploadPersonalImage } from "../extension/lib/line-personal-image.js";
import { createBrowserFetch } from "../extension/lib/line-personal-fetch.js";

const config = {
  events_url: "https://collector.example.test/omnichat/events/line_personal/tenant/account",
  provider_account_id: "account",
  hmac_secret: "synthetic secret",
};
const signal = new AbortController().signal;

test("uploads sealed and unsealed images using a fresh signature and no LINE metadata", async () => {
  const bytes = new Uint8Array(24_577);
  bytes.set([0xff, 0xd8, 0xff]);
  for (const encrypted of [true, false]) {
    const raw = { id: "123", ...(encrypted ? { chunks: [1], contentMetadata: { OID: "private" } } : {}) };
    const obs = {
      async downloadMediaByE2EE(value) {
        assert.equal(encrypted, true);
        assert.equal(value, raw);
        return new Blob([bytes]);
      },
      async downloadMessageData(value) {
        assert.equal(encrypted, false);
        assert.deepEqual(value, { messageId: "123" });
        return new Blob([bytes]);
      },
    };
    const url = await uploadPersonalImage({ obs }, raw, config, signal, async (target, init) => {
      assert.equal(target.pathname, "/omnichat/events/line_personal/tenant/account/media");
      assert.equal(init.redirect, "error");
      const payload = JSON.parse(init.body);
      assert.deepEqual(Object.keys(payload).sort(), ["content_type", "data_base64", "message_id", "provider"]);
      assert.equal(payload.content_type, "image/jpeg");
      assert.deepEqual(Buffer.from(payload.data_base64, "base64"), Buffer.from(bytes));
      const digest = createHash("sha256").update(init.body).digest("hex");
      const signed = ["POST", target.pathname, init.headers["x-omnichat-timestamp"], init.headers["x-omnichat-nonce"], digest].join("\n");
      assert.equal(init.headers["x-omnichat-signature"], createHmac("sha256", config.hmac_secret).update(signed).digest("hex"));
      return Response.json({ media_url: "https://media.example.test/tenant/123.jpg" });
    });
    assert.equal(url, "https://media.example.test/tenant/123.jpg");
  }
});

test("unsupported and oversized images never reach the collector", async () => {
  for (const blob of [new Blob(["<svg>"]), new Blob([new Uint8Array(MAX_PERSONAL_IMAGE_BYTES + 1)])]) {
    const obs = { async downloadMessageData() { return blob; } };
    assert.equal(await uploadPersonalImage({ obs }, { id: "123" }, config, signal, () => {
      assert.fail("Unexpected image upload");
    }), undefined);
  }
});

test("OBS image download bounds the response even without a Content-Length header", async () => {
  const fetch = createBrowserFetch(signal, { maxObsBytes: 2, fetch: async (_request, options) => {
    assert.equal(options.redirect, "error");
    return new Response(new Uint8Array([1, 2, 3]));
  } });
  const response = await fetch("https://obs.line-apps.com/image");
  await assert.rejects(response.blob(), /LINE_PERSONAL_IMAGE_TOO_LARGE/);
});
