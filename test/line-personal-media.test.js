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

test("unsealed image downloads authenticate OBS candidates and need no metadata lookup", async () => {
  const { downloadPersonalMedia } = await import("../extension/lib/line-personal-media.js");
  const calls = [];
  const client = {
    authToken: "fixture-access",
    request: { systemType: "fixture-client" },
    fetch: async (url, { headers }) => {
      assert.equal(url.origin, "https://obs.line-apps.com");
      assert.equal(headers["x-line-access"], "fixture-access");
      assert.equal(headers["x-line-application"], "fixture-client");
      calls.push(url.pathname);
      if (url.pathname === "/r/talk/m/42" || url.pathname.endsWith("/original")) {
        throw Object.assign(new Error("not found"), { httpStatus: 404 });
      }
      return new Response("synthetic image");
    },
    obs: {
      getMessageDataUrl(messageId, preview) {
        return `https://obs.line-apps.com/r/talk/m/${messageId}${preview ? "/preview" : ""}`;
      },
    },
  };
  const source = { DOWNLOAD_URL: "https://obs.line-apps.com/r/talk/m/original",
    PREVIEW_URL: "https://obs.line-apps.com/r/talk/m/preview" };
  assert.equal(await (await downloadPersonalMedia(client, { contentMetadata: source }, "image", "42")).text(), "synthetic image");
  assert.deepEqual(calls.splice(0), ["/r/talk/m/original", "/r/talk/m/42", "/r/talk/m/preview"]);
  const alternate = { DOWNLOAD_URL: "https://invalid.example/r/talk/m/123", SID: "image", OID: "object-1" };
  assert.equal(await (await downloadPersonalMedia(client, { contentMetadata: alternate }, "image", "42")).text(), "synthetic image");
  assert.deepEqual(calls.splice(0), ["/r/talk/m/42", "/r/talk/image/object-1"]);
  assert.equal(await (await downloadPersonalMedia(client, {}, "image", "42")).text(), "synthetic image");
  assert.deepEqual(calls, ["/r/talk/m/42", "/r/talk/m/42/preview"]);
});

test("sealed attachments never try the plaintext download references", async () => {
  const { downloadPersonalMedia } = await import("../extension/lib/line-personal-media.js");
  const raw = { chunks: [1], contentMetadata: { DOWNLOAD_URL: "https://obs.line-apps.com/r/talk/m/42" } };
  const client = { obs: { async downloadMediaByE2EE(message) {
    assert.equal(message, raw);
    return new Blob(["decrypted image"]);
  } } };
  assert.equal(await (await downloadPersonalMedia(client, raw, "image", "42")).text(), "decrypted image");
});

test("OA image CDN references use only the configured origin and never send LINE credentials", async () => {
  const origin = "https://msg-storage.example.test";
  const calls = [];
  const client = {
    authToken: "fixture-line-token",
    fetch: createBrowserFetch(signal, {
      imageServerUrl: origin, maxImageBytes: 8,
      fetch: async (request, options) => {
        calls.push(request.url);
        assert.equal(request.credentials, "omit");
        assert.equal(options.redirect, "error");
        assert.equal(request.headers.has("x-line-access"), false);
        return new Response(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
      },
    }),
  };
  const raw = { id: "42", contentMetadata: {
    DOWNLOAD_URL: "https://untrusted.example/photo.png",
    PREVIEW_URL: origin + "/messaging/photo.png",
  } };
  assert.deepEqual(await uploadPersonalMedia(client, raw, "image", { ...config, image_server_url: origin }, signal),
    { media_url: raw.contentMetadata.PREVIEW_URL });
  assert.deepEqual(calls, [raw.contentMetadata.PREVIEW_URL]);
});
