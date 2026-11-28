import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { OMNICHAT_MEDIA_LIMITS, uploadOmnichatMedia } from "../extension/lib/omnichat-media-upload.js";
import { createBrowserFetch } from "../extension/lib/line-personal-fetch.js";
import { uploadPersonalMedia } from "../extension/lib/line-personal-media.js";

const config = { api_url: "https://bridge.example.test/api/line_personal/tenant/account",
  provider_account_id: "account", hmac_secret: "synthetic secret" };
const signal = new AbortController().signal;
const blob = new Blob(["synthetic file"]);
const input = { messageId: "42", mediaType: "file", fileName: "fixture.bin",
  contentType: "application/octet-stream", blob };

test("upload grants sign both account requests and send the bytes only to storage", async () => {
  const actions = [];
  const nonces = new Set();
  const url = await uploadOmnichatMedia(config, input, signal, { fetcher: async (target, init) => {
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    if (target.hostname === "test-bucket.s3.us-east-1.amazonaws.com") {
      actions.push("upload");
      assert.equal(init.headers, undefined);
      assert.deepEqual([...init.body.keys()], ["key", "file"]);
      assert.equal(await init.body.get("file").text(), await blob.text());
      return new Response(null, { status: 204 });
    }
    assert.equal(init.headers["x-omnichat-provider-account-id"], "account");
    const payload = JSON.parse(init.body);
    const digest = createHash("sha256").update(init.body).digest("hex");
    const nonce = init.headers["x-omnichat-nonce"];
    assert.equal(nonces.has(nonce), false);
    nonces.add(nonce);
    const signed = ["POST", target.pathname, init.headers["x-omnichat-timestamp"], nonce, digest].join("\n");
    assert.equal(init.headers["x-omnichat-signature"], createHmac("sha256", config.hmac_secret).update(signed).digest("hex"));
    if (target.pathname.endsWith("/grant")) {
      actions.push("grant");
      assert.deepEqual(payload, { message_id: "42", media_type: "file", file_name: "fixture.bin",
        content_type: "application/octet-stream", size_bytes: blob.size,
        sha256: createHash("sha256").update(await blob.text()).digest("hex") });
      if (actions.length === 1) return new Response(null, { status: 503 });
      return Response.json({ upload_url: "https://test-bucket.s3.us-east-1.amazonaws.com/",
        upload_fields: { key: "staging/42" }, grant_token: "test-token" });
    }
    actions.push("complete");
    assert.deepEqual(payload, { grant_token: "test-token" });
    return Response.json({ media_url: "https://media.example.test/messaging/tenant/fixture.bin",
      media_storage_key: "messaging/tenant/fixture.bin" });
  } });
  assert.deepEqual(actions, ["grant", "grant", "upload", "complete"]);
  assert.deepEqual(url, { media_url: "https://media.example.test/messaging/tenant/fixture.bin",
    media_storage_key: "messaging/tenant/fixture.bin" });
});

test("oversized and invalid native images do not request an upload grant", async () => {
  const obs = { async downloadMediaByE2EE() { return new Blob(["<svg>"]); } };
  assert.equal(await uploadPersonalMedia({ obs }, { id: "123", chunks: [1] }, "image", config, signal), undefined);
  assert.equal(await uploadPersonalMedia({ obs: {} }, { id: "123", contentMetadata: {
    FILE_SIZE: OMNICHAT_MEDIA_LIMITS.file + 1,
  } }, "file", config, signal), undefined);
});

test("OBS image download bounds the response even without a Content-Length header", async () => {
  const fetch = createBrowserFetch(signal, { maxObsBytes: 2, fetch: async (_request, options) => {
    assert.equal(options.redirect, "error");
    return new Response(new Uint8Array([1, 2, 3]));
  } });
  const response = await fetch("https://obs.line-apps.com/image");
  await assert.rejects(response.blob(), /LINE_PERSONAL_IMAGE_TOO_LARGE/);
});

test("scope changes after staging prevent completion", async () => {
  const actions = [];
  let enabled = true;
  await assert.rejects(uploadOmnichatMedia(config, input, signal, {
    assertUploadScope() {
      if (!enabled) throw new Error("account disabled");
    },
    async fetcher(target) {
      if (target.pathname.endsWith("/grant")) {
        actions.push("grant");
        return Response.json({ upload_url: "https://test-bucket.s3.us-east-1.amazonaws.com/",
          upload_fields: { key: "staging/42" }, grant_token: "test-token" });
      }
      if (target.hostname === "test-bucket.s3.us-east-1.amazonaws.com") {
        actions.push("upload");
        enabled = false;
        return new Response(null, { status: 204 });
      }
      assert.fail("completion must not run once the account is disabled");
    },
  }), /account disabled/);
  assert.deepEqual(actions, ["grant", "upload"]);
});
