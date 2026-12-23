import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const cacheSource = await readFile(new URL("../extension/lib/message-id-cache.js", import.meta.url), "utf8");
const source = cacheSource + "\n" + await readFile(new URL("../extension/content.js", import.meta.url), "utf8");
const urlSource = await readFile(new URL("../extension/lib/shopee-url.js", import.meta.url), "utf8");
const adaptersSource = await readFile(new URL("../extension/lib/provider-adapters.js", import.meta.url), "utf8");
const shopeeAdapterSource = await readFile(new URL("../extension/lib/shopee-adapter.js", import.meta.url), "utf8");
const lineOaSource = await readFile(new URL("../extension/lib/line-oa.js", import.meta.url), "utf8");
const shopeeParserSource = await readFile(new URL("../extension/lib/shopee.js", import.meta.url), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));

function contentBridge(pathname = "/new-webchat/conversations", { localConsent = false, storage = {}, provider = "shopee", runtimeHandler = null, realShopeeParser = false, shopeeOrigin = "https://seller.shopee.co.th" } = {}) {
  const runtimeListeners = [];
  const windowListeners = new Map();
  const documentListeners = new Map();
  const runtimeMessages = [];
  const syncCompletions = new Map();
  const storageWrites = [];
  let context;
  const window = {
    location: {
      origin: provider === "line_oa" ? "https://chat.line.biz" : shopeeOrigin,
      pathname,
    },
    addEventListener(type, listener) {
      windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener]);
    },
    removeEventListener(type, listener) {
      windowListeners.set(type, (windowListeners.get(type) ?? []).filter((item) => item !== listener));
    },
    postMessage(message) {
      runtimeMessages.push(message);
    },
  };
  context = vm.createContext({ performance,
    window,
    document: {
      hidden: false,
      addEventListener(type, listener) {
        documentListeners.set(type, [...(documentListeners.get(type) ?? []), listener]);
      },
      removeEventListener(type, listener) {
        documentListeners.set(type, (documentListeners.get(type) ?? []).filter(item => item !== listener));
      },
    },
    URL,
    chrome: {
      runtime: {
        id: "test-extension",
        onMessage: {
          addListener(listener) {
            runtimeListeners.push(listener);
          },
          removeListener(listener) {
            const index = runtimeListeners.indexOf(listener);
            if (index >= 0) runtimeListeners.splice(index, 1);
          },
        },
        async sendMessage(message) {
          runtimeMessages.push(message);
          if (message.type === "sync_complete") {
            const resolve = syncCompletions.get(message.request_id);
            if (resolve) { syncCompletions.delete(message.request_id); resolve(message.result); }
          }
          return runtimeHandler ? runtimeHandler(message) : { ok: true };
        },
      },
      storage: {
        local: {
          async get() {
            return {
              ...(localConsent ? { local_consent: { accepted_at: "2026-09-01T00:00:00.000Z" } } : {}),
              ...storage,
            };
          },
          async set(value) {
            storageWrites.push(value);
          },
        },
      },
    },
    OmnichatShopee: {
      parseShopeeMessages(body) {
        return body.messages;
      },
    },
    setTimeout,
    clearTimeout,
    crypto,
    Uint8Array,
    atob,
  });
  window.window = window;
  vm.runInContext(urlSource, context);
  vm.runInContext(adaptersSource, context);
  if (realShopeeParser) vm.runInContext(shopeeParserSource, context);
  vm.runInContext(shopeeAdapterSource, context);
  vm.runInContext(lineOaSource, context);
  vm.runInContext(source, context);

  const sendCommand = (message) => new Promise((resolve) => {
    if (message.type === "sync_now_v3") {
      syncCompletions.set(message.request_id, resolve);
      assert.equal(runtimeListeners[0](message, {}, acknowledgement => {
        assert.deepEqual(plain(acknowledgement), { ok: true, started: true, request_id: message.request_id });
      }), false, "manual sync closes the original message channel immediately");
    } else {
      assert.equal(runtimeListeners[0](message, {}, resolve), true);
    }
  });
  const providerEvent = async (data) => {
    for (const listener of windowListeners.get("message") ?? []) {
      listener({
        source: window,
        origin: window.location.origin,
        data: { source: "omnichat-realtime-bridge-v4", ...data },
      });
    }
    await new Promise((resolve) => setImmediate(resolve));
  };

  const triggerWindowEvent = async (type) => {
    for (const listener of windowListeners.get(type) ?? []) listener({});
    await new Promise((resolve) => setImmediate(resolve));
  };

  return {
    document: context.document,
    invalidateRuntime({ retainChannel = false } = {}) {
      if (retainChannel) {
        context.chrome.runtime.id = undefined;
        context.chrome.runtime.sendMessage = () => { throw new Error("Extension context invalidated."); };
      } else context.chrome.runtime = undefined;
    },
    providerEvent,
    runtimeMessages,
    storageWrites,
    sendCommand,
    requestMessage: message => new Promise(resolve => runtimeListeners[0](message, {}, resolve)),
    triggerWindowEvent,
    async triggerDocumentEvent(type) {
      for (const listener of documentListeners.get(type) ?? []) listener({});
      await new Promise(resolve => setImmediate(resolve));
    },
    reattach() {
      vm.runInContext(source, context);
    },
    get runtimeListenerCount() { return runtimeListeners.length; },
    get pageMessageListenerCount() { return (windowListeners.get("message") ?? []).length; },
  };
}

const command = {
  type: "send_api_v3",
  request_id: "request-1",
  conversation_id: "conversation-1",
  client_message_id: "client-1",
  command_type: "send_text",
  text: "Hello",
};

for (const command_type of ["send_video", "send_file"]) {
  test(`passes ${command_type} decoded bytes to the LINE page and retains filename and deadline`, async () => {
    const bridge = contentBridge("/bot-1/chat/chat-1", { provider: "line_oa", localConsent: true });
    const deadline = Date.now() + 30_000;
    const result = bridge.sendCommand({ ...command, command_type, media_base64: "AQID", media_type: "application/pdf",
      file_name: "report.pdf", deadline_at_ms: deadline });
    const submitted = bridge.runtimeMessages.find(message => message.type === "send_api_v3");
    assert.deepEqual(Array.from(new Uint8Array(submitted.media_bytes)), [1, 2, 3]);
    assert.equal(submitted.file_name, "report.pdf");
    assert.equal(submitted.deadline_at_ms, deadline);
    assert.equal(submitted.media_base64, undefined);
    await bridge.providerEvent({ type: "api_send_result", request_id: "request-1", ok: true, provider_message_id: "provider-1", confirmed: true });
    assert.deepEqual(plain(await result), { ok: true, provider_message_id: "provider-1" });
  });
}

test("actual Shopee parser keeps session ownership across realtime and historical recovery", async () => {
  const bridge = contentBridge("/new-webchat/conversations", { localConsent: true, realShopeeParser: true });
  await bridge.providerEvent({ type: "accounts_detected", accounts: [{ provider: "shopee", provider_account_id: "active-shop" }] });
  const raw = { id: "realtime-owned", conversation_id: "fixture-chat", from_id: "seller-user", to_id: "987654321123456789",
    from_shop_id: "active-shop", to_shop_id: "buyer-shop", type: "text", content: { text: "Fixture reply" } };
  await bridge.providerEvent({ type: "realtime_event", body: { messages: [raw] } });
  await bridge.providerEvent({ type: "recovery_batch", request_id: "history:fixture", provider_account_id: "active-shop",
    body: { messages: [{ ...raw, id: "history-owned" }, { ...raw, id: "history-foreign", from_shop_id: "foreign-shop" }] } });
  const messages = bridge.runtimeMessages.filter((message) => message.type === "queue_messages").flatMap((message) => message.messages);
  assert.deepEqual(messages.map((message) => message.id), ["realtime-owned", "history-owned"]);
  for (const message of messages) {
    assert.equal(message.provider_account_id, "active-shop");
    assert.equal(message.sender_account_id, "active-shop");
    assert.equal(message.recipient_account_id, "buyer-shop");
    assert.equal(message.omnichat.routing.fields.to_id, "987654321123456789");
  }
});

test("Taiwan page bridge queues realtime and recovery messages and correlates a sent reply", async () => {
  const bridge = contentBridge("/new-webchat/conversations", {
    localConsent: true, realShopeeParser: true, shopeeOrigin: "https://seller.shopee.tw",
  });
  await bridge.providerEvent({ type: "accounts_detected", accounts: [{ provider: "shopee", provider_account_id: "tw-shop" }] });
  const inbound = { id: "tw-inbound", conversation_id: "tw-chat", from_id: "buyer-user", to_id: "seller-user",
    from_shop_id: "buyer-shop", to_shop_id: "tw-shop", type: "text", content: { text: "你好" } };
  await bridge.providerEvent({ type: "realtime_event", body: { messages: [inbound] } });
  await bridge.providerEvent({ type: "recovery_batch", request_id: "history:tw", provider_account_id: "tw-shop",
    body: { messages: [{ ...inbound, id: "tw-history" }] } });
  const queued = bridge.runtimeMessages.filter(message => message.type === "queue_messages").flatMap(message => message.messages);
  assert.deepEqual(queued.map(message => message.id), ["tw-inbound", "tw-history"]);
  assert.deepEqual(queued.map(message => message.provider_account_id), ["tw-shop", "tw-shop"]);

  const sending = bridge.sendCommand({ ...command, request_id: "tw-send", conversation_id: "tw-chat",
    client_message_id: "tw-client", text: "Reply" });
  assert.equal(bridge.runtimeMessages.find(message => message.type === "send_api_v3" && message.request_id === "tw-send")?.conversation_id, "tw-chat");
  await bridge.providerEvent({ type: "api_send_result", request_id: "tw-send", ok: true,
    provider_message_id: "tw-sent", confirmed: true });
  assert.deepEqual(plain(await sending), { ok: true, provider_message_id: "tw-sent" });
  const imageSending = bridge.sendCommand({ ...command, request_id: "tw-image", conversation_id: "tw-chat",
    client_message_id: "tw-image-client", command_type: "send_image", image_base64: "AQID", image_type: "image/png" });
  const imageRequest = bridge.runtimeMessages.find(message => message.type === "send_api_v3" && message.request_id === "tw-image");
  assert.equal(imageRequest?.command_type, "send_image");
  assert.deepEqual(Array.from(new Uint8Array(imageRequest.image_bytes)), [1, 2, 3]);
  assert.equal(imageRequest.image_type, "image/png");
  await bridge.providerEvent({ type: "api_send_result", request_id: "tw-image", ok: true,
    provider_message_id: "tw-image-sent", confirmed: true });
  assert.deepEqual(plain(await imageSending), { ok: true, provider_message_id: "tw-image-sent" });
});

test("actual Shopee parser rejects unrelated and ambiguous shops before recovery owner fallback", async () => {
  const bridge = contentBridge("/new-webchat/conversations", { localConsent: true, realShopeeParser: true });
  await bridge.providerEvent({ type: "accounts_detected", accounts: ["shop-a", "shop-b"].map((id) => ({ provider: "shopee", provider_account_id: id })) });
  const raw = { id: "ambiguous", conversation_id: "fixture-chat", from_id: "seller-user", to_id: "buyer-user",
    from_shop_id: "shop-a", to_shop_id: "shop-b", type: "text", content: { text: "Fixture" } };
  await bridge.providerEvent({ type: "realtime_event", body: { messages: [raw, { ...raw, id: "foreign", from_shop_id: "foreign-a", to_shop_id: "foreign-b" }] } });
  await bridge.providerEvent({ type: "recovery_batch", request_id: "history:unowned", provider_account_id: "shop-a", body: { messages: [raw] } });
  const messages = bridge.runtimeMessages.filter((message) => message.type === "queue_messages").flatMap((message) => message.messages);
  assert.equal(messages.length, 0);
});

test("routes detected accounts through the background merger", async () => {
  const bridge = contentBridge("/new-webchat/conversations", { localConsent: true });

  await bridge.providerEvent({
    type: "accounts_detected",
    accounts: [{ provider: "shopee", provider_account_id: "shop-1" }],
  });

  const detection = bridge.runtimeMessages.find((message) => message.type === "accounts_detected");
  assert.equal(detection?.provider, "shopee");
  assert.deepEqual(
    plain(detection?.accounts.map(({ detected_at: _detectedAt, ...account }) => account)),
    [{ provider: "shopee", provider_account_id: "shop-1" }],
  );
  assert.deepEqual(bridge.storageWrites, []);
});

const echo = {
  provider: "shopee",
  conversation_id: "conversation-1",
  id: "provider-1",
  client_message_id: "client-1",
  text: "Hello",
};

test("queues an API echo that completes a pending send", async () => {
  const bridge = contentBridge();
  const result = bridge.sendCommand(command);

  await bridge.providerEvent({ type: "realtime_event", body: { messages: [echo] } });

  assert.deepEqual(plain(await result), { ok: true, provider_message_id: "provider-1" });
  assert.deepEqual(
    plain(bridge.runtimeMessages.find((message) => message.type === "queue_messages")?.messages),
    [echo],
  );
});

test("queues an API echo after the provider result completes the send", async () => {
  const bridge = contentBridge();
  const result = bridge.sendCommand(command);

  await bridge.providerEvent({
    type: "api_send_result",
    request_id: "request-1",
    ok: true,
    provider_message_id: "provider-1",
  });
  assert.deepEqual(plain(await result), { ok: true, provider_message_id: "provider-1" });

  await bridge.providerEvent({ type: "realtime_event", body: { messages: [echo] } });

  assert.deepEqual(
    plain(bridge.runtimeMessages.find((message) => message.type === "queue_messages")?.messages),
    [echo],
  );
});

const shopeeCommand = { ...command, client_message_id: "omc_fixture", provider_account_id: "100000001" };
const shopeeSocketEcho = {
  id: echo.id,
  conversation_id: echo.conversation_id,
  from_id: "shop-user-1",
  from_shop_id: 100000001,
  to_id: "buyer-1",
  type: "text",
  created_timestamp: 1_753_225_200,
  content: { text: "Hello" },
};
const shopeeReceipt = {
  type: "api_send_result",
  request_id: shopeeCommand.request_id,
  ok: true,
  provider_message_id: shopeeSocketEcho.id,
};
const queuedMessages = bridge => bridge.runtimeMessages
  .filter(message => message.type === "queue_messages").flatMap(message => message.messages);
const captureShopeeMessages = (bridge, ...messages) => bridge.providerEvent({
  type: "realtime_event",
  body: { messages },
});

test("holds only the early Shopee echo and tags it once after the exact receipt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bridge = contentBridge(undefined, { realShopeeParser: true });
  const sending = bridge.sendCommand(shopeeCommand);
  const incoming = { ...shopeeSocketEcho, id: "incoming", from_id: "buyer-1", from_shop_id: 0,
    to_id: "shop-user-1", to_shop_id: 100000001 };
  await captureShopeeMessages(bridge, shopeeSocketEcho, incoming);
  await captureShopeeMessages(bridge, shopeeSocketEcho);
  assert.deepEqual(queuedMessages(bridge).map(message => message.id), ["incoming"]);

  await bridge.providerEvent(shopeeReceipt);
  assert.equal((await sending).provider_message_id, shopeeSocketEcho.id);
  assert.deepEqual(queuedMessages(bridge).map(message => [message.id, message.client_message_id]),
    [["incoming", undefined], [shopeeSocketEcho.id, "omc_fixture"]]);
});

test("keeps the tag from a Shopee duplicate that arrived while the first echo was held", async () => {
  const bridge = contentBridge(undefined, { realShopeeParser: true });
  const sending = bridge.sendCommand(shopeeCommand);
  await captureShopeeMessages(bridge, shopeeSocketEcho);
  assert.equal(queuedMessages(bridge).length, 0);

  await captureShopeeMessages(bridge, {
    ...shopeeSocketEcho, content: { ...shopeeSocketEcho.content, uid: "omc_fixture" },
  });
  assert.equal((await sending).provider_message_id, shopeeSocketEcho.id);
  assert.deepEqual(queuedMessages(bridge).map(message => [message.id, message.client_message_id]),
    [[shopeeSocketEcho.id, "omc_fixture"]]);
});

test("uses a prior receipt only for the exact Shopee shop, conversation, and native message ID", async () => {
  const bridge = contentBridge(undefined, { realShopeeParser: true });
  const sending = bridge.sendCommand(shopeeCommand);
  await bridge.providerEvent(shopeeReceipt);
  assert.equal((await sending).provider_message_id, shopeeSocketEcho.id);

  await captureShopeeMessages(bridge, { ...shopeeSocketEcho, from_shop_id: 100000002 });
  await captureShopeeMessages(bridge, { ...shopeeSocketEcho, conversation_id: "other-chat" });
  await captureShopeeMessages(bridge, { ...shopeeSocketEcho, id: "manual-same-text" });
  await captureShopeeMessages(bridge, shopeeSocketEcho);
  assert.deepEqual(queuedMessages(bridge).map(message => [message.id, message.client_message_id]),
    [[shopeeSocketEcho.id, undefined], [shopeeSocketEcho.id, undefined], ["manual-same-text", undefined],
      [shopeeSocketEcho.id, "omc_fixture"]]);
});

test("releases an unrelated Shopee echo unchanged after an accepted different native ID", async () => {
  const bridge = contentBridge(undefined, { realShopeeParser: true });
  const sending = bridge.sendCommand(shopeeCommand);
  const manual = { ...shopeeSocketEcho, content: { text: "Hello", uid: "manual-client-id" } };
  await captureShopeeMessages(bridge, manual);
  assert.equal(queuedMessages(bridge).length, 0);

  await bridge.providerEvent({ ...shopeeReceipt, provider_message_id: "different-id" });
  assert.equal((await sending).provider_message_id, "different-id");
  assert.deepEqual(queuedMessages(bridge).map(message => message.client_message_id), ["manual-client-id"]);
});

test("releases an untagged Shopee echo after a bounded wait for the receipt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bridge = contentBridge(undefined, { realShopeeParser: true });
  const sending = bridge.sendCommand(shopeeCommand);
  await captureShopeeMessages(bridge, shopeeSocketEcho);
  assert.equal(queuedMessages(bridge).length, 0);

  t.mock.timers.tick(1_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(queuedMessages(bridge).map(message => [message.id, message.client_message_id]),
    [[shopeeSocketEcho.id, undefined]]);

  await bridge.providerEvent({ ...shopeeReceipt, ok: false, provider_message_id: undefined });
  assert.equal((await sending).ok, false);
});

test("retries a tagged Shopee echo when its first queue request fails", async () => {
  let attempts = 0;
  const bridge = contentBridge(undefined, { realShopeeParser: true, runtimeHandler: message => {
    if (message.type === "queue_messages") return { ok: ++attempts > 1 };
    return { ok: true };
  } });
  const sending = bridge.sendCommand(shopeeCommand);
  await captureShopeeMessages(bridge, shopeeSocketEcho);
  await bridge.providerEvent(shopeeReceipt);
  await sending;
  await captureShopeeMessages(bridge, shopeeSocketEcho);
  await captureShopeeMessages(bridge, shopeeSocketEcho);
  assert.deepEqual(queuedMessages(bridge).map(message => message.client_message_id), ["omc_fixture", "omc_fixture"]);
});

test("disposing the Shopee bridge releases its waiting capture and send state", async () => {
  const bridge = contentBridge(undefined, { realShopeeParser: true });
  const sending = bridge.sendCommand(shopeeCommand);
  await captureShopeeMessages(bridge, shopeeSocketEcho);
  bridge.reattach();
  assert.equal((await sending).uncertain, true);
  await bridge.providerEvent(shopeeReceipt);
  assert.deepEqual(queuedMessages(bridge).map(message => [message.id, message.client_message_id]),
    [[shopeeSocketEcho.id, undefined]]);

  await captureShopeeMessages(bridge, { ...shopeeSocketEcho, id: "after-reattach" });
  assert.deepEqual(queuedMessages(bridge).map(message => [message.id, message.client_message_id]),
    [[shopeeSocketEcho.id, undefined], ["after-reattach", undefined]]);
});

test("waits for the recovered native ID after an acknowledged API send", async () => {
  const bridge = contentBridge();
  const result = bridge.sendCommand(command);

  await bridge.providerEvent({
    type: "api_send_result",
    request_id: "request-1",
    ok: true,
  });
  await bridge.providerEvent({ type: "realtime_event", body: { messages: [echo] } });

  assert.deepEqual(plain(await result), { ok: true, provider_message_id: "provider-1" });
});

test("flushes pending messages when the recurring LINE-style poll completes", async () => {
  const bridge = contentBridge();

  await bridge.providerEvent({
    type: "recovery_complete",
    request_id: "poll:poll-1",
    provider_account_id: "shop-1",
    ok: true,
    recovered: 0,
    queued: 0,
  });

  const flush = bridge.runtimeMessages.find((message) => message.type === "flush_pending");
  assert.deepEqual(plain(flush), {
    type: "flush_pending",
    provider: "shopee",
    provider_account_id: "shop-1",
  });
});

test("keeps historical recovery batches deferred until recovery completes", async () => {
  const bridge = contentBridge();

  await bridge.providerEvent({
    type: "recovery_batch",
    request_id: "sync-1:chat-1:0",
    provider_account_id: "shop-1",
    body: { messages: [echo] },
  });

  const queue = bridge.runtimeMessages.find((message) => message.type === "queue_messages");
  assert.equal(queue?.flush, false);
});

test("flushes each recurring poll recovery batch immediately", async () => {
  const bridge = contentBridge();

  await bridge.providerEvent({
    type: "recovery_batch",
    request_id: "poll:poll-1:chat-1:0",
    provider_account_id: "shop-1",
    body: { messages: [echo] },
  });

  const queue = bridge.runtimeMessages.find((message) => message.type === "queue_messages");
  assert.equal(queue?.flush, true);
});

test("keeps message-level buyer profile data when the conversation list profile is missing", async () => {
  const bridge = contentBridge("/portal/chat-management");

  await bridge.providerEvent({
    type: "realtime_event",
    body: {
      messages: [{
        ...echo,
        participant: {
          id: "buyer-1",
          display_name: "Buyer from history",
          avatar_url: "https://cdn.example.com/buyer.jpg",
        },
      }],
    },
  });

  assert.deepEqual(
    plain(bridge.runtimeMessages.find((message) => message.type === "queue_messages")?.messages[0].participant),
    {
      id: "buyer-1",
      display_name: "Buyer from history",
      avatar_url: "https://cdn.example.com/buyer.jpg",
    },
  );
});

test("prepares Seller Centre before an outbound command is selected", async () => {
  const bridge = contentBridge("/portal/chat-management");
  const result = bridge.sendCommand({
    type: "prepare_provider_v3",
    provider: "shopee",
    request_id: "prepare-1",
  });

  assert.deepEqual(
    plain(bridge.runtimeMessages.find((message) => message.type === "prepare_provider_v3")),
    { source: "omnichat-realtime-bridge-v4", type: "prepare_provider_v3", provider: "shopee", request_id: "prepare-1" },
  );
  await bridge.providerEvent({
    type: "prepare_provider_result",
    request_id: "prepare-1",
    ok: true,
    surface: "seller-centre",
    surface_ready: true,
  });

  assert.equal((await result).surface, "seller-centre");
  assert.equal((await result).surface_ready, true);
});

test("keeps Seller Centre chat-open state available to the popup status", async () => {
  const bridge = contentBridge("/portal/chat-management");

  await bridge.providerEvent({
    type: "provider_status",
    surface: "seller-centre",
    surface_ready: false,
    chat_open: false,
  });

  const pending = bridge.sendCommand({ type: "get_provider_status_v3" });
  const request = bridge.runtimeMessages.findLast(message => message.type === "check_provider_status_v3");
  await bridge.providerEvent({ type: "provider_status", request_id: request.request_id,
    surface: "seller-centre", surface_ready: false, chat_open: false });
  const result = await pending;
  assert.equal(result.chat_open, false);
  assert.equal(result.surface_ready, false);
});

test("replaces the prior content bridge listener on reattachment", () => {
  const bridge = contentBridge();

  assert.equal(bridge.runtimeListenerCount, 1);
  assert.equal(bridge.pageMessageListenerCount, 1);
  bridge.reattach();

  assert.equal(bridge.runtimeListenerCount, 1);
  assert.equal(bridge.pageMessageListenerCount, 1);
});

test("starts the existing automatic sync path after a manual Seller Centre chat open", async () => {
  const bridge = contentBridge("/portal/chat-management");

  await bridge.providerEvent({ type: "seller_centre_chat_opened" });
  await new Promise((resolve) => setTimeout(resolve, 550));

  assert.equal(
    bridge.runtimeMessages.filter((message) => message.type === "resume_sync").length,
    1,
  );
});

test("Seller Centre only requests poll catch-up for its active shop", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bridge = contentBridge("/portal/chat-management");
  const status = { type: "provider_status", surface: "seller-centre", current_provider_account_id: "shop-a" };
  const poll = { type: "seller_centre_poll_resumed", provider_account_id: "shop-a" };
  await bridge.providerEvent(status);
  t.mock.timers.tick(550);
  bridge.runtimeMessages.length = 0;
  await bridge.providerEvent({ ...poll, provider_account_id: "shop-b" });
  t.mock.timers.tick(550);
  await bridge.providerEvent(poll);
  t.mock.timers.tick(550);
  await bridge.providerEvent({ ...status, surface: "new-webchat" });
  await bridge.providerEvent(poll);
  t.mock.timers.tick(550);
  const resumes = bridge.runtimeMessages.filter(message => message.type === "resume_sync");
  assert.deepEqual(resumes.map(message => message.reason), ["poll_resumed"]);
});

test("Seller Centre coalesces healthy polls while preserving freshness transitions and probe timestamps", async () => {
  const bridge = contentBridge("/portal/chat-management");
  const status = { type: "provider_status", surface: "seller-centre", current_provider_account_id: "shop-a",
    surface_ready: true, realtime_connected: true, chat_open: true, provider_check_outcome: "passed" };
  const poll = age => ({ ...status, last_successful_poll_at_by_account: { "shop-a": new Date(Date.now() - age).toISOString() } });
  const notifications = () => bridge.runtimeMessages.filter(message => message.type === "send_readiness_changed").length;
  await bridge.providerEvent(poll(65_000));
  bridge.runtimeMessages.length = 0;
  await bridge.providerEvent(poll(4_000));
  assert.equal(notifications(), 1);
  const refreshed = poll(1_000);
  await bridge.providerEvent(refreshed);
  assert.equal(notifications(), 1);
  const pending = bridge.sendCommand({ type: "get_provider_status_v3" });
  const request = bridge.runtimeMessages.findLast(message => message.type === "check_provider_status_v3");
  await bridge.providerEvent({ ...refreshed, request_id: request.request_id });
  assert.deepEqual(plain((await pending).last_successful_poll_at_by_account), refreshed.last_successful_poll_at_by_account);
  await bridge.providerEvent({ ...refreshed, chat_open: false });
  assert.equal(notifications(), 2);
  await bridge.providerEvent({ ...refreshed, chat_open: false, last_successful_poll_at_by_account: {} });
  assert.equal(notifications(), 3);
});

test("resumes sync when Seller Centre is already open and becomes ready", async () => {
  const bridge = contentBridge("/portal/chat-management");

  await bridge.providerEvent({
    type: "provider_status",
    surface: "seller-centre",
    surface_ready: true,
    chat_open: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 550));

  assert.equal(
    bridge.runtimeMessages.filter((message) => message.type === "resume_sync").length,
    1,
  );
});

test("does not reopen Seller Centre from lifecycle events after Chat is closed", async () => {
  const bridge = contentBridge("/portal/chat-management");

  await bridge.providerEvent({
    type: "provider_status",
    surface: "seller-centre",
    surface_ready: true,
    chat_open: false,
  });
  await bridge.triggerWindowEvent("focus");
  await new Promise((resolve) => setTimeout(resolve, 550));

  assert.equal(
    bridge.runtimeMessages.filter((message) => message.type === "resume_sync").length,
    0,
  );
});

for (const provider of ["shopee", "line_oa"]) {
  test(`${provider} initialization and reconnect are scoped; focus and visibility do not scan`, async () => {
    const bridge = contentBridge(provider === "shopee" ? "/new-webchat/conversations" : "/bot-1/chats", { provider });
    await new Promise(resolve => setTimeout(resolve, 550));
    const resumes = () => plain(bridge.runtimeMessages.filter(message => message.type === "resume_sync"));
    assert.deepEqual(resumes(), [{ type: "resume_sync", provider, reason: "page_initialization" }]);
    await bridge.triggerWindowEvent("focus");
    await bridge.triggerDocumentEvent("visibilitychange");
    await new Promise(resolve => setTimeout(resolve, 550));
    assert.equal(resumes().length, 1);
    await bridge.providerEvent({ type: "socket_connected", provider_account_id: "untrusted-page-id" });
    await new Promise(resolve => setTimeout(resolve, 550));
    assert.deepEqual(resumes().at(-1), { type: "resume_sync", provider, reason: "provider_reconnected" });
    await bridge.triggerWindowEvent("pageshow");
    await new Promise(resolve => setTimeout(resolve, 550));
    assert.deepEqual(resumes().at(-1), { type: "resume_sync", provider, reason: "page_initialization" });
  });
}

test("Shopee first verification preserves recovery; established shop changes invalidate it", async () => {
  const bridge = contentBridge("/new-webchat/conversations");
  await bridge.providerEvent({ type: "provider_status", current_provider_account_id: "shop-a" });
  await new Promise(resolve => setTimeout(resolve, 550));
  const resumes = () => plain(bridge.runtimeMessages.filter(message => message.type === "resume_sync"));
  assert.deepEqual(resumes(), [{ type: "resume_sync", provider: "shopee", reason: "provider_ready" }]);
  await bridge.providerEvent({ type: "provider_status", current_provider_account_id: "shop-a" });
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.equal(resumes().length, 1);
  await bridge.providerEvent({ type: "provider_status", current_provider_account_id: "shop-b" });
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.deepEqual(resumes().at(-1), { type: "resume_sync", provider: "shopee", reason: "session_changed" });
  assert.equal(resumes().length, 2);
});

test("LINE first access discovery preserves recovery; established access changes invalidate it", async () => {
  const bridge = contentBridge("/bot-1/chats", { provider: "line_oa" });
  await bridge.providerEvent({ type: "provider_status", account_access_verified: true, accessible_account_ids: ["@one", "@two"] });
  await new Promise(resolve => setTimeout(resolve, 550));
  const resumes = () => plain(bridge.runtimeMessages.filter(message => message.type === "resume_sync"));
  assert.deepEqual(resumes(), [{ type: "resume_sync", provider: "line_oa", reason: "provider_ready" }]);
  await bridge.providerEvent({ type: "provider_status", account_access_verified: true, accessible_account_ids: ["@two", "@one"] });
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.equal(resumes().length, 1);
  await bridge.providerEvent({ type: "provider_status", account_access_verified: true, accessible_account_ids: [] });
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.equal(resumes().length, 2);
  assert.deepEqual(resumes().at(-1), { type: "resume_sync", provider: "line_oa", reason: "session_changed" });
});

for (const provider of ["shopee", "line_oa"]) {
  test(`${provider} confirmed access loss wakes recovery but unknown probes do not`, async () => {
    const bridge = contentBridge(provider === "shopee" ? "/new-webchat/conversations" : "/bot-1/chats", { provider });
    const known = provider === "shopee" ? { current_provider_account_id: "shop-a" }
      : { account_access_verified: true, accessible_account_ids: ["@one"] };
    await bridge.providerEvent({ type: "provider_status", ...known, provider_check_outcome: "passed" });
    await new Promise(resolve => setTimeout(resolve, 550));
    const resumes = () => plain(bridge.runtimeMessages.filter(message => message.type === "resume_sync"));
    const lost = provider === "shopee" ? { current_provider_account_id: null }
      : { account_access_verified: false, accessible_account_ids: [] };
    await bridge.providerEvent({ type: "provider_status", ...lost, provider_check_outcome: "unknown" });
    await new Promise(resolve => setTimeout(resolve, 550));
    assert.equal(resumes().length, 1);
    await bridge.providerEvent({ type: "provider_status", ...lost, provider_check_outcome: "failed" });
    await new Promise(resolve => setTimeout(resolve, 550));
    assert.equal(resumes().length, 2);
    assert.deepEqual(resumes().at(-1), { type: "resume_sync", provider, reason: "session_changed" });
  });
}

test("waits for the Seller Centre page bridge before unattended recovery opens mini chat", async () => {
  const bridge = contentBridge("/portal/sale/order", {
    localConsent: true,
    storage: {
      unattended_recovery: true,
      config: {
        version: 2,
        accounts: [{ provider: "shopee", provider_account_id: "shop-1" }],
      },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    bridge.runtimeMessages.filter((message) => message.type === "prepare_provider_v3").length,
    0,
  );
  await bridge.providerEvent({
    type: "provider_status",
    surface: "seller-centre",
    surface_ready: false,
    chat_open: false,
  });

  const preparation = bridge.runtimeMessages.find((message) => message.type === "prepare_provider_v3");
  assert.match(preparation?.request_id, /^auto-open:/);
  await bridge.providerEvent({
    type: "provider_status",
    surface: "seller-centre",
    surface_ready: true,
    chat_open: true,
  });
  await bridge.providerEvent({
    type: "prepare_provider_result",
    request_id: preparation.request_id,
    ok: true,
    surface: "seller-centre",
    surface_ready: true,
  });

  const detection = bridge.runtimeMessages.find((message) => message.type === "detect_account_v3");
  assert.ok(detection?.request_id);
  await bridge.providerEvent({
    type: "accounts_detected",
    request_id: detection.request_id,
    accounts: [{ provider: "shopee", provider_account_id: "shop-1" }],
  });
  await new Promise((resolve) => setTimeout(resolve, 550));

  assert.equal(
    bridge.runtimeMessages.filter((message) => message.type === "auto_sync_now").length,
    1,
  );
  assert.equal(
    bridge.runtimeMessages.filter((message) => message.type === "resume_sync").length,
    0,
  );

  await bridge.providerEvent({
    type: "provider_status",
    surface: "seller-centre",
    surface_ready: true,
    chat_open: false,
  });
  await bridge.sendCommand({ type: "auto_open_chat_and_sync_v3" });
  await new Promise((resolve) => setImmediate(resolve));

  const preparations = bridge.runtimeMessages.filter((message) => message.type === "prepare_provider_v3");
  assert.equal(preparations.length, 2);
  await bridge.providerEvent({
    type: "prepare_provider_result",
    request_id: preparations[1].request_id,
    ok: false,
    error: "Test recovery stopped.",
  });
});

test("does not deliver the same provider message twice across realtime surfaces", async () => {
  const bridge = contentBridge("/portal/chat-management");
  await bridge.providerEvent({ type: "realtime_event", capture_method: "realtime_socket", body: { messages: [echo] } });
  await bridge.providerEvent({ type: "realtime_event", capture_method: "realtime_polling", body: { messages: [echo] } });

  const queued = bridge.runtimeMessages.filter((message) => message.type === "queue_messages");
  assert.equal(queued.length, 1);
  assert.deepEqual(plain(queued[0].messages), [echo]);
});

test("ignores best-effort messages after the extension context is invalidated", async () => {
  const bridge = contentBridge();
  bridge.invalidateRuntime();

  await bridge.providerEvent({ type: "socket_connected" });
  await bridge.triggerWindowEvent("pageshow");
  await new Promise((resolve) => setTimeout(resolve, 550));

  assert.equal(
    bridge.runtimeMessages.filter((message) => ["record_log", "resume_sync"].includes(message.type)).length,
    1,
  );
});

for (const pathname of [
  "/new-webchat/conversations",
  "/webchat/conversations",
]) {
  test(`requests automatic sync when ${pathname} loads`, async () => {
    const bridge = contentBridge(pathname);

    await new Promise((resolve) => setTimeout(resolve, 550));

    assert.equal(
      bridge.runtimeMessages.filter((message) => message.type === "resume_sync").length,
      1,
    );
  });
}

for (const pathname of [
  "/",
  "/404",
  "/portal",
  "/portal/",
  "/portal/chat-management",
  "/portal/sale/order",
]) {
  test(`does not open Seller Centre automatically when unattended recovery is disabled on ${pathname}`, async () => {
    const bridge = contentBridge(pathname);

    await new Promise((resolve) => setTimeout(resolve, 550));

    assert.equal(
      bridge.runtimeMessages.filter((message) => ["resume_sync", "prepare_provider_v3"].includes(message.type)).length,
      0,
    );
  });
}

test("preserves provider uncertainty instead of reporting a definite rejection", async () => {
  const bridge = contentBridge("/new-webchat/conversations", { localConsent: true });
  const result = bridge.sendCommand(command);
  await bridge.providerEvent({ type: "api_send_result", request_id: command.request_id, ok: false, uncertain: true, error: "native response lost" });
  assert.equal((await result).uncertain, true);
});

test("reuses cached buyer names without automatic replacement", async () => {
  const bridge = contentBridge("/portal/chat-management");
  for (const [id, participant] of [
    ["profile-1", { id: "buyer-1", display_name: "First name" }],
    ["profile-2", undefined],
    ["profile-3", { id: "buyer-1", display_name: "Updated name" }],
    ["profile-4", undefined],
  ]) {
    await bridge.providerEvent({ type: "realtime_event", body: { messages: [{ ...echo, id, participant }] } });
  }
  const names = bridge.runtimeMessages.filter((message) => message.type === "queue_messages")
    .map((message) => message.messages[0].participant?.display_name);
  assert.deepEqual(names, ["First name", "First name", "First name", "First name"]);
});

test("uses observed conversation mapping and preserves names through incomplete profile updates", async () => {
  const bridge = contentBridge("/portal/chat-management");
  for (const [id, name] of [["mapped-1", "List name"], ["mapped-2", undefined], ["mapped-3", "New list name"]]) {
    await bridge.providerEvent({
      type: "profiles_detected",
      profiles: [{ conversation_id: echo.conversation_id, id: "buyer-1", ...(name ? { display_name: name } : {}) }],
    });
    await bridge.providerEvent({ type: "realtime_event", body: { messages: [{ ...echo, id }] } });
  }
  const names = bridge.runtimeMessages.filter((message) => message.type === "queue_messages")
    .map((message) => message.messages[0].participant?.display_name);
  assert.deepEqual(names, ["List name", "List name", "List name"]);
});


test("cancel during checkpoint loading prevents a stale recovery from starting", async () => {
  let finishCheckpoint;
  const account = { provider: "shopee", provider_account_id: "shop-1" };
  const bridge = contentBridge("/new-webchat/conversations", {
    localConsent: true, storage: { config: { accounts: [account] }, detected_accounts: [account] },
    runtimeHandler: message => message.type === "get_sync_state"
      ? new Promise(resolve => { finishCheckpoint = resolve; }) : { ok: true },
  });
  const old = bridge.sendCommand({ type: "sync_now_v3", provider_account_id: "shop-1", request_id: "old" });
  await new Promise(resolve => setImmediate(resolve));
  await bridge.requestMessage({ type: "cancel_sync_v3" });
  finishCheckpoint({ ok: true, checkpoint: {} });
  assert.equal((await old).ok, false);
  assert.equal(bridge.runtimeMessages.some(message => message.type === "sync_v3"), false);
});

test("content forwards attempt-scoped recovery activity and cancellation", async () => {
  const account = { provider: "shopee", provider_account_id: "shop-1" };
  const bridge = contentBridge("/new-webchat/conversations", {
    localConsent: true, storage: { config: { accounts: [account] }, detected_accounts: [account] },
  });
  const running = bridge.sendCommand({ type: "sync_now_v3", provider_account_id: "shop-1", request_id: "current" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bridge.runtimeMessages.find(message => message.type === "sync_v3").request_id, "current");
  assert.equal(bridge.runtimeMessages.find(message => message.type === "sync_activity").request_id, "current");
  await bridge.requestMessage({ type: "cancel_sync_v3", request_id: "old" });
  assert.equal(bridge.runtimeMessages.some(message => message.type === "cancel_sync_v3"), false);
  await bridge.requestMessage({ type: "cancel_sync_v3", request_id: "current" });
  assert.equal((await running).ok, false);
});


test("preserves missing-conversation codes across the content bridge", async () => {
  const bridge = contentBridge();
  const pending = bridge.sendCommand({ ...command, request_id: "missing-1" });
  await bridge.providerEvent({ type: "api_send_result", request_id: "missing-1", ok: false,
    error_code: "SHOPEE_CONVERSATION_MISSING", error: "Shopee conversation is missing." });
  assert.equal((await pending).error_code, "SHOPEE_CONVERSATION_MISSING");
});

for (const provider of ["shopee", "line_oa"]) {
  test(`${provider}: preserves confirmed pre-send and uncertain dispatch results`, async () => {
    const bridge = contentBridge(provider === "shopee" ? "/new-webchat/conversations" : "/account/bot/chat", { provider });
    for (const fields of [
      { execution_stage: "preparation", dispatch_started: false, retryable: true, error_code: "OMNICHAT_BRIDGE_NOT_READY" },
      { execution_stage: "provider_dispatch", dispatch_started: true, retryable: false, uncertain: true },
    ]) {
      const pending = bridge.sendCommand({ ...command, provider });
      await bridge.providerEvent({ type: "api_send_result", request_id: command.request_id, ok: false, error: "Send failed.", ...fields });
      const result = await pending;
      for (const [key, value] of Object.entries(fields)) assert.equal(result[key], value, key);
    }
  });
}

test("does not coerce malformed page execution metadata into retry permission", async () => {
  const bridge = contentBridge();
  const pending = bridge.sendCommand(command);
  await bridge.providerEvent({ type: "api_send_result", request_id: command.request_id, ok: false,
    error: "Send failed.", execution_stage: "arbitrary", dispatch_started: "false", retryable: "true" });
  const result = await pending;
  for (const key of ["execution_stage", "dispatch_started", "retryable"]) assert.equal(result[key], undefined);
});

const routingEnvelope = (fields, observed_at = "2026-10-21T03:00:00Z") => ({ routing: { version: 1, fields, observed_at } });

test("Shopee retries failed or skipped routes and suppresses only unchanged submissions", async () => {
  const replies = [{ ok: false }, { ok: true, routes_cached: false }];
  const bridge = contentBridge(undefined, { runtimeHandler: message =>
    message.type === "cache_profiles" ? replies.shift() ?? { ok: true } : { ok: true } });
  const status = { type: "provider_status", current_provider_account_id: "shop-a" };
  await bridge.providerEvent(status);
  const observe = (fields = { to_id: "123" }, time, extra = {}) => bridge.providerEvent({
    type: "profiles_detected", profiles: [{ conversation_id: echo.conversation_id,
      id: "123", provider_account_id: "shop-a", omnichat: routingEnvelope(fields, time), ...extra }],
  });
  const cached = () => bridge.runtimeMessages.filter(message => message.type === "cache_profiles");
  for (let i = 0; i < 4; i++) await observe();
  assert.equal(cached().length, 3);
  await observe(undefined, undefined, { display_name: "First" });
  assert.equal(cached().at(-1).profiles[0].display_name, "First");
  assert.equal(cached().at(-1).profiles[0].omnichat, undefined);
  await observe({ to_id: "123", biz_id: "3" });
  await observe({ to_id: "123", biz_id: "3" }, "2026-10-21T03:01:00Z");
  await observe();
  assert.equal(cached().length, 6);
  await bridge.providerEvent({ ...status, current_provider_account_id: "shop-b" });
  await bridge.providerEvent(status);
  await observe({ to_id: "123", biz_id: "3" }, "2026-10-21T03:01:00Z");
  assert.equal(cached().length, 7);
});

test("evicting a submission marker keeps full Shopee routing on a later inbound message", async () => {
  const bridge = contentBridge(undefined, { realShopeeParser: true });
  await bridge.providerEvent({ type: "accounts_detected", accounts: [{ provider: "shopee", provider_account_id: "100" }] });
  await bridge.providerEvent({ type: "provider_status", current_provider_account_id: "100" });
  const fields = { to_id: "123", to_shop_id: "456", biz_id: "33" };
  const profiles = Array.from({ length: 1001 }, (_, i) => ({
    conversation_id: "chat-" + i, provider_account_id: "100", id: "123", omnichat: routingEnvelope(fields),
  }));
  await bridge.providerEvent({ type: "profiles_detected", profiles });
  bridge.runtimeMessages.length = 0;
  await bridge.providerEvent({ type: "realtime_event", body: { messages: [{
    id: "first", conversation_id: "chat-0", from_id: "123", to_id: "222",
    to_shop_id: "100", type: "text", content: { text: "hello" },
  }] } });
  assert.deepEqual(plain(queuedMessages(bridge)[0].omnichat.routing.fields), fields);
  await bridge.providerEvent({ type: "profiles_detected", profiles: [profiles[0]] });
  assert.equal(bridge.runtimeMessages.filter(message => message.type === "cache_profiles").length, 1);
});

test("forwards observed routing with messages and keeps it isolated by shop", async () => {
  const bridge = contentBridge();
  for (const [shop, buyer] of [["shop-1", "123"], ["shop-2", "456"]]) {
    await bridge.providerEvent({ type: "profiles_detected", profiles: [{
      conversation_id: echo.conversation_id, id: buyer, provider_account_id: shop,
      omnichat: routingEnvelope({ to_id: buyer, to_shop_id: "0", biz_id: "0", cookie: "secret" }),
    }] });
  }
  for (const shop of ["shop-1", "shop-2"]) {
    await bridge.providerEvent({ type: "realtime_event", body: { messages: [{ ...echo, id: `route-${shop}`, provider_account_id: shop }] } });
  }
  const messages = bridge.runtimeMessages.filter(message => message.type === "queue_messages").map(message => message.messages[0]);
  assert.equal(messages[0].provider_account_id, "shop-1");
  assert.equal(messages[1].provider_account_id, "shop-2");
  assert.equal(messages[0].omnichat.routing.fields.to_id, "123");
  assert.equal(messages[1].omnichat.routing.fields.to_id, "456");
  assert.equal(messages[0].omnichat.routing.fields.to_shop_id, "0");
  assert.equal(messages[0].omnichat.routing.fields.cookie, undefined);
});

test("partial and stale profile observations do not erase complete observed routing", async () => {
  const bridge = contentBridge();
  for (const [fields, time] of [
    [{ to_id: "123", to_shop_id: "456", biz_id: "3" }, "2026-10-21T03:00:00Z"],
    [{ biz_id: "0" }, "2026-10-21T03:01:00Z"],
    [{ to_id: "999", to_shop_id: "999" }, "2026-10-21T02:59:00Z"],
  ]) {
    await bridge.providerEvent({ type: "profiles_detected", profiles: [{ conversation_id: echo.conversation_id,
      id: "123", provider_account_id: "shop-1", omnichat: routingEnvelope(fields, time) }] });
  }
  await bridge.providerEvent({ type: "realtime_event", body: { messages: [{ ...echo, id: "partial-route", provider_account_id: "shop-1" }] } });
  const message = bridge.runtimeMessages.find(message => message.type === "queue_messages").messages[0];
  assert.deepEqual(plain(message.omnichat.routing.fields), { to_id: "123", to_shop_id: "456", biz_id: "0" });
  assert.equal(message.omnichat.routing.observed_at, "2026-10-21T03:01:00Z");
});


test("LINE rejection diagnostics survive the content response without changing uncertainty", async () => {
  const bridge = contentBridge("/account/bot/chat", { provider: "line_oa" });
  const pending = bridge.sendCommand({ ...command, request_id: "line-diagnostic", provider: "line_oa" });
  const diagnostics = { diagnostic_version: 1, provider: "line_oa", operation: "send",
    http_status: 400, native_error_code: "INVALID_REQUEST", native_attempted: true,
    delivery_uncertain: false, validation_fields: ["clientMessageId"] };
  await bridge.providerEvent({ type: "api_send_result", request_id: "line-diagnostic", ok: false,
    error: "LINE OA send failed (400).", diagnostics });
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, undefined);
  assert.deepEqual(plain(result.diagnostics), diagnostics);
});


test("LINE recovery and account failure logs retain structured evidence without page error descriptions", async () => {
  const bridge = contentBridge("/account/bot/chat", { provider: "line_oa" });
  const diagnostics = { diagnostic_version: 1, provider: "line_oa", operation: "recovery", http_status: 403,
    failure_kind: "provider_rejection", native_error_code: "FORBIDDEN",
    body: "private response", error_message: "private response", stack: "private stack" };
  await bridge.providerEvent({ type: "recovery_complete", request_id: "recover-error", ok: false,
    error: "private response", diagnostics });
  const detection = bridge.sendCommand({ type: "detect_account_v3", provider: "line_oa" });
  await new Promise(resolve => setImmediate(resolve));
  const request = bridge.runtimeMessages.findLast(message => message.type === "detect_account_v3");
  assert.ok(request);
  await bridge.providerEvent({ type: "account_detection_failed", request_id: request.request_id,
    error: "private response", diagnostics: { ...diagnostics, operation: "initialize" } });
  await detection;
  for (const event of ["recovery_failed", "account_detection_failed"]) {
    const log = bridge.runtimeMessages.find(message => message.type === "record_log" && message.event === event);
    assert.ok(log);
    assert.equal(log.details.http_status, 403);
    assert.equal(log.details.native_error_code, "FORBIDDEN");
    assert.equal(log.details.operation, event === "recovery_failed" ? "recovery" : "initialize");
    assert.doesNotMatch(JSON.stringify(log), /private response|private stack|error_message/);
  }
});


test("typed recovery supersession is informational while an untyped abort remains failure", async () => {
  const bridge = contentBridge();
  await bridge.providerEvent({ type: "recovery_complete", request_id: "replaced", ok: false,
    reason_code: "superseded", error: "private provider response" });
  await bridge.providerEvent({ type: "recovery_complete", request_id: "failed", ok: false,
    error: "Recovery was superseded by a bridge reconnect.",
    diagnostics: { diagnostic_version: 1, operation: "recovery", error_name: "AbortError" } });
  const logs = bridge.runtimeMessages.filter(message => message.type === "record_log");
  const superseded = logs.find(log => log.event === "recovery_superseded");
  assert.equal(superseded.level, "info");
  assert.equal(superseded.details.reason_code, "superseded");
  assert.equal(logs.find(log => log.event === "recovery_failed").level, "error");
  assert.doesNotMatch(JSON.stringify(logs), /private provider response/);
});

for (const persisted of [true, false]) {
  test(`manual recovery suppresses fallback ERROR only after logging acknowledgement ${persisted}`, async () => {
    const account = { provider: "shopee", provider_account_id: "shop-1" };
    const bridge = contentBridge("/new-webchat/conversations", {
      localConsent: true, storage: { config: { accounts: [account] }, detected_accounts: [account] },
      runtimeHandler: message => ({ ok: message.type === "record_log" ? persisted : true }),
    });
    const running = bridge.sendCommand({ type: "sync_now_v3", provider_account_id: "shop-1", request_id: "failed" });
    await new Promise(resolve => setImmediate(resolve));
    await bridge.providerEvent({ type: "recovery_complete", request_id: "failed", ok: false, error: "Failed." });
    const result = await running;
    assert.equal(result.ok, false);
    assert.equal(result.recovery_diagnostic_recorded, persisted);
  });
}

test("LINE account reset during checkpoint loading leaves other OA recovery running", async () => {
  const accounts = ["oa-a", "oa-b"].map(id => ({ provider: "line_oa", provider_account_id: id, bot_id: `bot-${id}` }));
  const checkpoints = new Map();
  const bridge = contentBridge("/bot-oa-a/chats", {
    provider: "line_oa", localConsent: true,
    storage: { config: { accounts }, detected_accounts: accounts },
    runtimeHandler: message => message.type === "get_sync_state"
      ? new Promise(resolve => checkpoints.set(message.provider_account_id, resolve)) : { ok: true },
  });
  const a = bridge.sendCommand({ type: "sync_now_v3", provider_account_id: "oa-a", bot_id: "bot-oa-a", request_id: "a" });
  const b = bridge.sendCommand({ type: "sync_now_v3", provider_account_id: "oa-b", bot_id: "bot-oa-b", request_id: "b" });
  await new Promise(resolve => setImmediate(resolve));
  await bridge.requestMessage({ type: "cancel_sync_v3", provider_account_id: "oa-a" });
  for (const resolve of checkpoints.values()) resolve({ ok: true, checkpoint: {} });
  assert.equal((await a).ok, false);
  await new Promise(resolve => setImmediate(resolve));
  const requests = bridge.runtimeMessages.filter(message => message.type === "sync_v3");
  assert.deepEqual(requests.map(message => message.provider_account_id), ["oa-b"]);
  await bridge.providerEvent({ type: "recovery_complete", request_id: "b", provider_account_id: "oa-b", ok: true, recovered: 0 });
  assert.equal((await b).ok, true);
});

test("LINE reset after recovery completes forwards its account and retains per-account polling status", async () => {
  const bridge = contentBridge("/bot-1/chats", { provider: "line_oa" });
  await bridge.providerEvent({ type: "provider_status", provider_polling_active: true,
    provider_polling_account_ids: ["oa-b"], provider_polling_request_id: "poll:oa-b:1",
    provider_polling_account_id: "oa-b", surface_ready: true, realtime_connected: true });
  const status = await bridge.requestMessage({ type: "get_provider_status_v3" });
  assert.deepEqual(plain(status.provider_polling_account_ids), ["oa-b"]);
  assert.equal(status.provider_polling_request_id, "poll:oa-b:1");
  assert.equal(status.provider_polling_account_id, "oa-b");
  await bridge.providerEvent({ type: "provider_status", provider_polling_active: false });
  const idle = await bridge.requestMessage({ type: "get_provider_status_v3" });
  assert.equal(idle.provider_polling_request_id, null);
  assert.equal(idle.provider_polling_account_id, null);
  await bridge.requestMessage({ type: "cancel_sync_v3", provider_account_id: "oa-a" });
  const cancellation = bridge.runtimeMessages.find(message => message.type === "cancel_sync_v3");
  assert.equal(cancellation.provider_account_id, "oa-a");
  assert.equal(cancellation.request_id, undefined);
});


test("replacing a content bridge preserves uncertainty for an outstanding send", async () => {
  const bridge = contentBridge("/new-webchat/conversations", { localConsent: true });
  const result = bridge.sendCommand(command);
  await new Promise(resolve => setImmediate(resolve));
  bridge.reattach();
  const outcome = await result;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.uncertain, true);
  assert.equal(bridge.runtimeListenerCount, 1);
});

test("LINE verified empty detection settles and clears access without persisting empty accounts", async () => {
  const bridge = contentBridge("/bot-1/chats", { provider: "line_oa", localConsent: true });
  await bridge.providerEvent({ type: "provider_status", account_access_verified: true,
    accessible_account_ids: ["@one"], surface_ready: true });
  const detection = bridge.requestMessage({ type: "detect_account_v3", provider: "line_oa" });
  await new Promise(resolve => setImmediate(resolve));
  const request = bridge.runtimeMessages.findLast(message => message.type === "detect_account_v3");
  await bridge.providerEvent({ type: "provider_status", account_access_verified: true,
    accessible_account_ids: [], surface_ready: true });
  await bridge.providerEvent({ type: "accounts_detected", request_id: request.request_id, accounts: [] });
  assert.deepEqual(plain(await detection), { ok: true, accounts: [] });
  const status = await bridge.requestMessage({ type: "get_provider_status_v3" });
  assert.equal(status.account_access_verified, true);
  assert.deepEqual(plain(status.accessible_account_ids), []);
  assert.deepEqual(plain(status.provider_account_ids), []);
  assert.equal(bridge.runtimeMessages.some(message => message.type === "accounts_detected"), false);
});


test("Shopee status checks coalesce and wait for a matching fresh page response", async () => {
  const bridge = contentBridge();
  await bridge.providerEvent({ type: "provider_status", surface_ready: true, realtime_connected: true });
  const first = bridge.sendCommand({ type: "get_provider_status_v3" });
  const second = bridge.sendCommand({ type: "get_provider_status_v3" });
  let settled = false;
  void first.then(() => { settled = true; });
  const requests = bridge.runtimeMessages.filter(message => message.type === "check_provider_status_v3");
  assert.equal(requests.length, 1);
  await bridge.providerEvent({ type: "provider_status", request_id: "wrong-request", surface_ready: true });
  await bridge.providerEvent({ type: "provider_status", surface_ready: true });
  assert.equal(settled, false);
  await bridge.providerEvent({ type: "provider_status", request_id: requests[0].request_id,
    surface_ready: false, realtime_connected: false, current_provider_account_id: "new-account" });
  const results = await Promise.all([first, second]);
  for (const result of results) {
    assert.equal(result.ok, true);
    assert.equal(result.surface_ready, false);
    assert.equal(result.realtime_connected, false);
    assert.equal(result.current_provider_account_id, "new-account");
  }
});

test("Shopee missing fresh status fails instead of returning cached readiness", async () => {
  const bridge = contentBridge();
  await bridge.providerEvent({ type: "provider_status", surface_ready: true, realtime_connected: true });
  const result = await bridge.sendCommand({ type: "get_provider_status_v3" });
  assert.equal(result.ok, false);
  assert.match(result.error, /timed out/);
  assert.equal(result.provider_check_outcome, "unknown");
  assert.equal(result.surface_ready, undefined);
  const next = bridge.sendCommand({ type: "get_provider_status_v3" });
  const requests = bridge.runtimeMessages.filter(message => message.type === "check_provider_status_v3");
  assert.equal(requests.length, 2);
  let settled = false;
  void next.then(() => { settled = true; });
  await bridge.providerEvent({ type: "provider_status", request_id: requests[0].request_id, surface_ready: true });
  assert.equal(settled, false);
  await bridge.providerEvent({ type: "provider_status", request_id: requests[1].request_id, surface_ready: false });
  assert.equal((await next).surface_ready, false);
});

test("replacing the content bridge cancels a pending Shopee status probe", async () => {
  const bridge = contentBridge();
  const result = bridge.sendCommand({ type: "get_provider_status_v3" });
  bridge.reattach();
  assert.equal((await result).ok, false);
  assert.match((await result).error, /reattached/);
});


for (const outcome of ["unknown", "failed"]) {
  test(`LINE ${outcome} provider evidence survives both status and account detection`, async () => {
    const bridge = contentBridge("/account/bot/chat", { provider: "line_oa" });
    await bridge.providerEvent({ type: "provider_status", provider_check_outcome: outcome,
      account_access_verified: false, accessible_account_ids: [] });
    const status = await bridge.sendCommand({ type: "get_provider_status_v3" });
    assert.equal(status.provider_check_outcome, outcome);
    const pending = bridge.sendCommand({ type: "detect_account_v3", provider: "line_oa" });
    await new Promise(resolve => setImmediate(resolve));
    const request = bridge.runtimeMessages.findLast(message => message.type === "detect_account_v3");
    await bridge.providerEvent({ type: "account_detection_failed", request_id: request.request_id,
      provider_check_outcome: outcome, error: "Provider check failed." });
    assert.equal((await pending).provider_check_outcome, outcome);
  });
}

for (const provider of ["shopee", "line_oa"]) {
  test(`${provider} manual sync acknowledges immediately and completes once through a correlated event`, async () => {
    let finishCheckpoint;
    const providerAccountId = provider === "shopee" ? "shop-ack" : "@oa-ack";
    const account = { provider, provider_account_id: providerAccountId,
      ...(provider === "line_oa" ? { bot_id: "bot-ack" } : {}) };
    const bridge = contentBridge(provider === "shopee" ? "/new-webchat/conversations" : "/bot-ack/chats", {
      provider, localConsent: true, storage: { config: { accounts: [account] }, detected_accounts: [account] },
      runtimeHandler: message => message.type === "get_sync_state"
        ? new Promise(resolve => { finishCheckpoint = resolve; }) : { ok: true },
    });
    const requestId = `${provider}:immediate-ack`;
    const acknowledgement = await bridge.requestMessage({ type: "sync_now_v3", provider,
      provider_account_id: providerAccountId, bot_id: account.bot_id, request_id: requestId });
    assert.deepEqual(plain(acknowledgement), { ok: true, started: true, request_id: requestId });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof finishCheckpoint, "function");
    assert.equal(bridge.runtimeMessages.some(message => message.type === "sync_v3"), false,
      "acknowledgement does not wait for checkpoint loading or provider recovery");
    assert.equal(bridge.runtimeMessages.some(message => message.type === "sync_complete"), false);
    finishCheckpoint({ ok: true, checkpoint: {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(bridge.runtimeMessages.find(message => message.type === "sync_v3").request_id, requestId);
    assert.equal(bridge.runtimeMessages.some(message => message.type === "sync_complete"), false);
    await bridge.providerEvent({ type: "recovery_complete", provider_account_id: providerAccountId,
      request_id: requestId, ok: true, recovered: 3, queued: 3 });
    await bridge.providerEvent({ type: "recovery_complete", provider_account_id: providerAccountId,
      request_id: requestId, ok: true, recovered: 3, queued: 3 });
    const completions = bridge.runtimeMessages.filter(message => message.type === "sync_complete");
    assert.equal(completions.length, 1, "a repeated page completion cannot notify the background twice");
    assert.equal(completions[0].provider, provider);
    assert.equal(completions[0].provider_account_id, providerAccountId);
    assert.equal(completions[0].request_id, requestId);
    assert.deepEqual(plain(completions[0].result), { ok: true, recovered: 3, queued: 3, watermark: null });
  });
}

test("cancelled LINE account emits only its own completion while another account continues", async () => {
  const accounts = ["@oa-a", "@oa-b"].map((provider_account_id, index) => ({ provider: "line_oa",
    provider_account_id, bot_id: `bot-${index}` }));
  const bridge = contentBridge("/bot-0/chats", { provider: "line_oa", localConsent: true,
    storage: { config: { accounts }, detected_accounts: accounts } });
  for (const [index, account] of accounts.entries()) {
    const acknowledgement = await bridge.requestMessage({ type: "sync_now_v3", provider: "line_oa",
      provider_account_id: account.provider_account_id, bot_id: account.bot_id, request_id: `request-${index}` });
    assert.deepEqual(plain(acknowledgement), { ok: true, started: true, request_id: `request-${index}` });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bridge.runtimeMessages.filter(message => message.type === "sync_v3").length, 2);
  await bridge.requestMessage({ type: "cancel_sync_v3", provider: "line_oa", provider_account_id: "@oa-a" });
  await new Promise(resolve => setImmediate(resolve));
  const afterCancel = bridge.runtimeMessages.filter(message => message.type === "sync_complete");
  assert.equal(afterCancel.length, 1);
  assert.equal(afterCancel[0].request_id, "request-0");
  assert.equal(afterCancel[0].provider_account_id, "@oa-a");
  assert.equal(afterCancel[0].result.ok, false);
  await bridge.providerEvent({ type: "recovery_complete", provider_account_id: "@oa-b", request_id: "request-1", ok: true });
  const completions = bridge.runtimeMessages.filter(message => message.type === "sync_complete");
  assert.equal(completions.length, 2);
  assert.equal(completions[1].request_id, "request-1");
  assert.equal(completions[1].provider_account_id, "@oa-b");
  assert.equal(completions[1].result.ok, true);
});

for (const [eventType, requestType] of [
  ["history_window", "record_history_window"], ["history_backfill", "record_history_backfill"],
  ["recovery_cursor", "advance_scan_cursor"], ["recovery_bootstrap", "save_bootstrap"],
  ["recovery_scan_complete", "complete_scan"],
]) {
  test(`${eventType} keeps recovery attempt correlation for background fencing`, async () => {
    const bridge = contentBridge("/new-webchat/conversations");
    await bridge.providerEvent({ type: eventType, request_id: "attempt-a", provider_account_id: "shop-a",
      conversation_id: "chat-a", conversations: [], cursor: { message_id: "cursor-a" } });
    const request = bridge.runtimeMessages.find(message => message.type === requestType);
    assert.equal(request.request_id, "attempt-a");
    assert.equal(request.provider, "shopee");
    assert.equal(request.provider_account_id, "shop-a");
  });
}

test("retries a realtime message after durable queuing fails", async () => {
  let attempts = 0;
  const bridge = contentBridge("/portal/chat-management", { runtimeHandler: message => {
    if (message.type === "queue_messages") return { ok: ++attempts > 1 };
    return { ok: true };
  } });
  for (let attempt = 0; attempt < 3; attempt++) {
    await bridge.providerEvent({ type: "realtime_event", body: { messages: [echo] } });
  }
  assert.equal(attempts, 2);
});

for (const succeeds of [true, false]) {
  test(`Shopee polling checkpoint bridge forwards ${succeeds ? "durable state" : "read failure"}`, async () => {
    const checkpoint = { conversations: { "chat-a": { message_id: "last", event_timestamp: "2026-11-01T00:00:00Z" } } };
    const bridge = contentBridge("/portal/chat-management", { runtimeHandler: message =>
      message.type === "get_sync_state" ? { ok: succeeds, checkpoint, error: "storage unavailable" } : { ok: true } });
    await bridge.providerEvent({ type: "recovery_checkpoint", request_id: "poll:current:checkpoint", provider_account_id: "shop-a" });
    const request = bridge.runtimeMessages.find(message => message.type === "get_sync_state");
    assert.equal(request.provider, "shopee");
    assert.equal(request.provider_account_id, "shop-a");
    const ack = bridge.runtimeMessages.find(message => message.type === "recovery_ack_v3");
    assert.equal(ack.request_id, "poll:current:checkpoint");
    assert.equal(ack.ok, succeeds);
    if (succeeds) assert.deepEqual(plain(ack.checkpoint), checkpoint);
    else assert.equal(ack.error, "storage unavailable");
  });
}

 test("recovery completeness failures retain their reason and page evidence for server logs", async () => {
  const bridge = contentBridge();
  await bridge.providerEvent({ type: "recovery_complete", request_id: "history-attempt", ok: false,
    provider_account_id: "1545238334", reason_code: "invalid_message_history",
    error: "private response", diagnostics: { diagnostic_version: 1, provider: "shopee", operation: "recovery",
      stage: "history_completeness", conversation_id: "4702143640317214721",
      expected_latest_message_id: "2442444048573022577", page_offset: "0", page_count: 0, page_index: 0,
      body: "private response", token: "secret" } });
  const entry = bridge.runtimeMessages.find(entry => entry.type === "record_log" && entry.event === "recovery_failed");
  assert.equal(entry.details.reason_code, "invalid_message_history");
  assert.equal(entry.details.expected_latest_message_id, "2442444048573022577");
  assert.equal(entry.details.stage, "history_completeness");
  assert.equal(entry.details.body, undefined);
  assert.equal(entry.details.token, undefined);
});

for (const succeeds of [true, false]) {
  test(`scan completion acknowledges ${succeeds ? "durable checkpoint" : "persistence failure"}`, async () => {
    const bridge = contentBridge("/portal/chat-management", { runtimeHandler: message =>
      message.type === "complete_scan" ? { ok: succeeds, error: "storage unavailable" } : { ok: true } });
    await bridge.providerEvent({ type: "recovery_scan_complete", request_id: "poll:current:complete",
      provider_account_id: "shop-a", watermark: "2026-11-01T00:00:00Z" });
    const request = bridge.runtimeMessages.find(message => message.type === "complete_scan");
    assert.equal(request.watermark, "2026-11-01T00:00:00Z");
    const ack = bridge.runtimeMessages.find(message => message.type === "recovery_ack_v3");
    assert.equal(ack.ok, succeeds);
    assert.equal(ack.request_id, "poll:current:complete");
    if (!succeeds) assert.equal(ack.error, "storage unavailable");
  });
}

test("LINE poll success refreshes readiness without an account or send capability change", async () => {
  const bridge = contentBridge("/bot", { provider: "line_oa" });
  const status = { type: "provider_status", account_access_verified: true,
    accessible_account_ids: ["@one", "@two"], surface_ready: true,
    send_verified_at: new Date().toISOString(), realtime_connected: true };
  await bridge.providerEvent(status);
  bridge.runtimeMessages.length = 0;
  const polls = { "@one": new Date().toISOString() };
  await bridge.providerEvent({ ...status, last_successful_poll_at_by_account: polls });
  assert.equal(bridge.runtimeMessages.filter(message => message.type === "send_readiness_changed").length, 1);
  bridge.runtimeMessages.length = 0;
  await bridge.providerEvent({ ...status, last_successful_poll_at_by_account: polls });
  assert.equal(bridge.runtimeMessages.filter(message => message.type === "send_readiness_changed").length, 0);
});


for (const provider of ["line_oa", "shopee"]) {
  for (const retainChannel of [false, true]) {
    test(`${provider}: an invalidated content script cannot reject the upgraded bridge (API retained: ${retainChannel})`, async () => {
      const old = contentBridge(undefined, { provider });
      old.runtimeMessages.length = 0;
      old.invalidateRuntime({ retainChannel });
      const request = { type: "recovery_checkpoint", request_id: "upgrade:checkpoint", provider_account_id: "account" };
      await old.providerEvent(request);
      assert.deepEqual(old.runtimeMessages, [], "orphaned listeners must be silent, including negative acknowledgements");

      const active = contentBridge(undefined, { provider, runtimeHandler: message =>
        message.type === "get_sync_state" ? { ok: true, checkpoint: { watermark: "saved" } } : { ok: true } });
      await active.providerEvent(request);
      const ack = active.runtimeMessages.find(message => message.type === "recovery_ack_v3");
      assert.equal(ack.ok, true);
      assert.equal(ack.checkpoint.watermark, "saved");
    });
  }
}


test("LINE account denial updates scoped readiness without replacing the shared session", async () => {
  const bridge = contentBridge("/bot", { provider: "line_oa" });
  const status = { type: "provider_status", provider_check_outcome: "passed", account_access_verified: true,
    accessible_account_ids: ["@one", "@two"], surface_ready: true,
    send_verified_at: new Date().toISOString(), realtime_connected: true };
  await bridge.providerEvent(status);
  await new Promise(resolve => setTimeout(resolve, 550));
  bridge.runtimeMessages.length = 0;
  await bridge.providerEvent({ ...status, access_denied_account_ids: ["@one"] });
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.ok(bridge.runtimeMessages.some(message => message.type === "account_access_denied"
    && message.provider_account_id === "@one" && message.denied === true));
  assert.ok(bridge.runtimeMessages.some(message => message.type === "send_readiness_changed"));
  assert.equal(bridge.runtimeMessages.some(message => message.reason === "session_changed"), false);
});

test("Shopee missing-list probe reports draft safety without exposing draft text", async () => {
  const bridge = contentBridge();
  const field = { contains: element => element === field, querySelector: () => null, closest: () => null };
  bridge.document.querySelectorAll = selector => selector.includes("textarea") ? [field] : [];
  for (const mode of ["empty", "typing", "draft", "attachment", "search"]) {
    bridge.document.activeElement = mode === "typing" ? field : null;
    field.type = mode === "search" ? "search" : "text";
    field.value = ["draft", "search"].includes(mode) ? "private draft" : "";
    field.files = mode === "attachment" ? [{}] : [];
    const pending = bridge.sendCommand({ type: "get_provider_status_v3" });
    const request = bridge.runtimeMessages.findLast(message => message.type === "check_provider_status_v3");
    await bridge.providerEvent({ type: "provider_status", request_id: request.request_id, list_ready: false });
    const status = await pending;
    assert.equal(status.safe_to_reload, mode === "empty" || mode === "search");
    assert.ok(!JSON.stringify(status).includes("private draft"));
  }
});

test("Shopee reports draft safety when realtime disconnects with both templates ready", async () => {
  const bridge = contentBridge();
  bridge.document.querySelectorAll = () => [];
  const pending = bridge.sendCommand({ type: "get_provider_status_v3" });
  const request = bridge.runtimeMessages.findLast(message => message.type === "check_provider_status_v3");
  await bridge.providerEvent({ type: "provider_status", request_id: request.request_id,
    list_ready: true, history_ready: true, realtime_connected: false, capabilities: { message_recovery: true } });
  assert.equal((await pending).safe_to_reload, true);
});
