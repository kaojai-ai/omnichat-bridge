import assert from "node:assert/strict";
import { test } from "node:test";
import { personalMessage } from "../extension/lib/line-personal-message.js";

const own = `u${"1".repeat(32)}`;
const peer = `u${"2".repeat(32)}`;
const group = `c${"3".repeat(32)}`;
const timestamp = Date.parse("2026-11-17T02:00:00Z");
const rawText = (patch = {}) => ({
  id: "native-message", from: peer, to: own, toType: "USER", contentType: "NONE",
  text: "Synthetic incoming text", createdTime: String(timestamp), ...patch,
});

test("Personal direct messages keep account, thread and sender identity separate", async () => {
  const message = await personalMessage({}, rawText({ credential: "must-not-forward" }), own);
  assert.equal(message.provider, "line_personal");
  assert.equal(message.provider_account_id, own);
  assert.equal(message.conversation_id, peer);
  assert.equal(message.conversation_type, "user");
  assert.deepEqual(message.participant, { id: peer });
  assert.equal(message.sender_id, peer);
  assert.equal(message.recipient_id, own);
  assert.equal(message.recipient_account_id, own);
  assert.equal(message.sender_account_id, undefined);
  assert.equal(message.event_timestamp, new Date(timestamp).toISOString());
  assert.equal(message.capture_method, "realtime_socket");
  assert.ok(!JSON.stringify(message).includes("must-not-forward"));
});

test("outgoing Personal echoes target the peer conversation rather than the connected account", async () => {
  const message = await personalMessage({}, rawText({ from: own, to: peer }), own);
  assert.equal(message.conversation_id, peer);
  assert.equal(message.sender_account_id, own);
  assert.equal(message.recipient_account_id, undefined);
  assert.equal(message.sender_id, own);
  assert.equal(message.recipient_id, peer);
});

test("group and room events retain their actual sender and authenticated account membership", async () => {
  for (const toType of ["GROUP", "ROOM", 1, 2]) {
    const message = await personalMessage({}, rawText({ to: group, toType }), own);
    assert.equal(message.conversation_id, group);
    assert.equal(message.conversation_type, "group");
    assert.deepEqual(message.participant, { id: peer });
    assert.equal(message.sender_id, peer);
    assert.equal(message.recipient_id, group);
    assert.equal(message.recipient_account_id, own);
  }
});

test("encrypted text is decrypted before queuing and failures remain visible without raw plaintext", async () => {
  const raw = rawText({ chunks: [new Uint8Array([1])], text: "untrusted raw text" });
  let received;
  const base = { e2ee: { async decryptE2EETextMessage(value) { received = value; return ["Decrypted fixture", {}]; } } };
  const message = await personalMessage(base, raw, own, "history_recovery");
  assert.equal(received, raw);
  assert.equal(message.text, "Decrypted fixture");
  assert.equal(message.capture_method, "history_recovery");
  assert.equal(message.chunks, undefined);
  const failure = new Error("Synthetic key mismatch");
  const unsupported = await personalMessage({ e2ee: { async decryptE2EETextMessage() { throw failure; } } }, raw, own);
  assert.equal(unsupported.type, "unsupported");
  assert.deepEqual(unsupported.provider_content, { reason: "decryption_failed" });
  assert.equal(unsupported.text, undefined);
});

test("foreign direct conversations and malformed identities or timestamps are not forwarded", async () => {
  const mustNotDecrypt = { e2ee: { async decryptE2EETextMessage() { throw new Error("Unexpected decryption"); } } };
  for (const raw of [
    rawText({ to: `u${"4".repeat(32)}`, chunks: [new Uint8Array([1])] }),
    rawText({ id: null }), rawText({ from: null }), rawText({ to: null }),
    rawText({ createdTime: "invalid" }),
    rawText({ createdTime: 0 }), rawText({ createdTime: -1 }),
  ]) assert.equal(await personalMessage(mustNotDecrypt, raw, own), null);
  assert.equal(await personalMessage({}, rawText(), null), null);
});

test("text payload limits preserve native IDs and omit cryptographic metadata", async () => {
  const message = await personalMessage({}, rawText({ id: 123, contentType: 0,
    text: "x".repeat(20_001), contentMetadata: { accessToken: "must-not-forward" } }), own);
  assert.equal(message.id, "123");
  assert.equal(message.text.length, 20_000);
  assert.equal(message.contentMetadata, undefined);
});

test("Personal images carry only the uploaded URL and the native conversation identity", async () => {
  const url = "https://media.example.test/messaging/image.png";
  const raw = rawText({ id: "123", contentType: "IMAGE", to: group, toType: "GROUP",
    chunks: [new Uint8Array([1])], contentMetadata: { OID: "private-object" } });
  const message = await personalMessage({}, raw, own, "history_recovery", async (value) => {
    assert.equal(value, raw);
    return { media_url: url, media_storage_key: "messaging/image.png" };
  });
  assert.equal(message.type, "image");
  assert.equal(message.media_url, url);
  assert.equal(message.media_storage_key, "messaging/image.png");
  assert.equal(message.conversation_id, group);
  assert.equal(message.capture_method, "history_recovery");
  assert.equal(message.text, undefined);
  assert.equal(message.chunks, undefined);
  assert.equal(message.contentMetadata, undefined);
  const unsupported = await personalMessage({}, raw, own, "history_recovery", async () => undefined);
  assert.equal(unsupported.type, "unsupported");
  assert.equal(unsupported.provider_type, "IMAGE");
  assert.equal(unsupported.conversation_id, group);
  assert.deepEqual(unsupported.provider_content, { reason: "media_unavailable" });
});

test("known native types use the inbox contract and malformed types retain safe unsupported metadata", async () => {
  const location = await personalMessage({}, rawText({ contentType: 15,
    location: { latitude: 13.75, longitude: 100.5, title: "Meet", address: "Bangkok" },
  }), own);
  assert.equal(location.type, "location");
  assert.deepEqual(location.provider_content, { latitude: 13.75, longitude: 100.5, title: "Meet", address: "Bangkok" });

  const contents = { type: "bubble", body: { type: "box", layout: "vertical", contents: [{ type: "text", text: "Hello" }] } };
  const flex = await personalMessage({}, rawText({ contentType: 22,
    contentMetadata: { ALT_TEXT: "Card", FLEX_JSON: JSON.stringify(contents) },
  }), own);
  assert.deepEqual(flex.provider_content, { flex: { type: "flex", altText: "Card", contents } });
  assert.equal(flex.type, "flex");
  const invalid = await personalMessage({}, rawText({ from: own, to: peer, contentType: "FLEX",
    contentMetadata: { ALT_TEXT: "Card", FLEX_JSON: JSON.stringify({ ...contents,
      action: { type: "uri", uri: "javascript:bad" },
    }), authToken: "private" },
  }), own);
  assert.equal(invalid.type, "unsupported");
  assert.equal(invalid.provider_type, "FLEX");
  assert.equal(invalid.conversation_id, peer);
  assert.equal(invalid.sender_account_id, own);
  assert.deepEqual(invalid.provider_content, { reason: "invalid_content", preview_text: "Card" });
  assert.equal(JSON.stringify(invalid).includes("javascript"), false);
  assert.equal(JSON.stringify(invalid).includes("authToken"), false);

  const sticker = await personalMessage({}, rawText({ contentType: 7,
    contentMetadata: { STKID: "3", STKPKGID: "8" },
  }), own);
  assert.deepEqual(sticker.sticker, { sticker_id: "3", package_id: "8" });
  assert.match(sticker.media_url, /^https:\/\/stickershop\.line-scdn\.net\//);
});
