import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { participantForBatch } from "../extension/lib/message-batch.js";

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
    attachShopeePage({ fetch, poster, socket }) {
      Object.assign(context, { AbortController, ArrayBuffer, Blob, Headers, Request, structuredClone,
        setInterval: () => 0, clearInterval });
      Object.assign(window, {
        fetch,
        __chat_anti_fraud__: { poster },
        __CHAT_GLOBAL__: { socket },
        postMessage(message) {
          runtimeMessages.push(message);
          queueMicrotask(() => {
            for (const listener of windowListeners.get("message") ?? []) {
              listener({ source: window, origin: window.location.origin, data: message });
            }
          });
        },
      });
      window.location.href = `${window.location.origin}${pathname}`;
      return {
        run: (pageSource) => vm.runInContext(pageSource, context),
        fetch: (...args) => window.fetch(...args),
      };
    },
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
  const raw = { id: "realtime-owned", conversation_id: "fixture-chat", from_id: "seller-user", to_id: "buyer-user",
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

test("keeps Shopee replies routable after reopening when the list returns an empty array", { timeout: 2_000 }, async (t) => {
  const [pageSource, backgroundSource] = await Promise.all([
    readFile(new URL("../extension/shopee-realtime.js", import.meta.url), "utf8"),
    readFile(new URL("../extension/background.js", import.meta.url), "utf8"),
  ]);
  const accountId = "111";
  const buyerId = "222";
  const conversationId = "333";
  const sellerUserId = "444";
  const listUrl = "https://seller.shopee.co.th/webchat/api/v1.2/conversations";
  const historyUrl = `${listUrl}/${conversationId}/messages`;
  const listBody = {
    next_timestamp_nano: "1796480412542930063", direction: "latest", biz_id: 0, on_message_received: true, _s: 12,
  };
  const batches = [];
  const listRequests = [];
  const sent = [];
  const observations = [];
  let savedRouting;

  const batchStart = backgroundSource.indexOf("function batchFor(");
  const batchEnd = backgroundSource.indexOf("\nfunction selectBatchMessages(", batchStart);
  const adapter = vm.runInNewContext([
    urlSource, adaptersSource, shopeeAdapterSource, 'OmnichatProviderAdapters.get("shopee")',
  ].join("\n"), { URL });
  const batchFor = vm.runInNewContext(`${backgroundSource.slice(batchStart, batchEnd)}\nbatchFor`, {
    crypto,
    participantForBatch,
    chrome: { runtime: { getManifest: () => ({ version: "0.0.0" }) } },
    messageProvider: (message) => message.provider,
    providerAdapterForId: (provider) => provider === adapter.id ? adapter : null,
  });
  const persistStart = backgroundSource.indexOf("async function persistShopeeRouting(");
  const persistEnd = backgroundSource.indexOf("\nasync function signedRequest(", persistStart);
  const persistRouting = vm.runInNewContext(`${backgroundSource.slice(persistStart, persistEnd)}\npersistShopeeRouting`, {
    URL, crypto, shopeeAdapter: adapter, STORAGE: {}, metadataErasing: false,
    readStorage: async () => ({}), hasLocalConsent: () => true,
    providerTabStatus: async () => ({ current_provider_account_id: accountId }),
    providerAccountMatchesTab: () => true,
    accountContextFor: (_stored, shopId) => shopId === accountId ? { config: {
      tenant_id: "test-tenant", events_url: `https://collector.example/omnichat/events/shopee/test-tenant/${accountId}`,
    } } : null,
    async signedRequest(_config, shopId, payload) {
      assert.equal(shopId, accountId);
      observations.push(plain(payload));
      savedRouting = payload.routes.find((route) => route.conversation_id === conversationId)?.routing;
      return { schema: "omnichat.routing_observations_ack", version: 1, conversation_ids: [conversationId] };
    },
  });

  async function openDocument(listResponse) {
    const listeners = new Map();
    const bridge = contentBridge("/new-webchat/conversations", {
      localConsent: true,
      realShopeeParser: true,
      runtimeHandler(message) {
        if (message.type === "persist_shopee_routing") {
          return persistRouting(message.observations, { url: "https://seller.shopee.co.th/new-webchat/conversations" });
        }
        if (message.type === "queue_messages") {
          // Local Collector stand-in. The request body is built by the real background batch serializer.
          const batch = plain(batchFor(message.messages, "test-installation"));
          batches.push(batch);
          savedRouting = batch.conversations.find((item) => item.id === conversationId)?.omnichat?.routing ?? savedRouting;
        }
        return { ok: true };
      },
    });
    const page = bridge.attachShopeePage({
      async fetch(input, init) {
        const request = input instanceof Request ? input : new Request(input, init);
        const { pathname } = new URL(request.url);
        if (pathname === "/api/v2/login/") return Response.json({ shop_id: accountId });
        if (pathname === new URL(listUrl).pathname) {
          listRequests.push(await request.json());
          return Response.json(listResponse);
        }
        assert.equal(pathname, new URL(historyUrl).pathname);
        return Response.json({ messages: [] });
      },
      async poster(_url, payload) {
        sent.push(plain(payload));
        return Response.json({ id: "555", message_option: 0 });
      },
      socket: { connected: true, on: (event, callback) => listeners.set(event, callback) },
    });
    page.run(pageSource);
    await new Promise((resolve) => setImmediate(resolve));
    await page.fetch(listUrl, { method: "POST", body: JSON.stringify(listBody) });
    await page.fetch(historyUrl);
    await new Promise((resolve) => setImmediate(resolve));
    return { bridge, socketMessage: listeners.get("message") };
  }

  const beforeClose = await openDocument([{ id: conversationId, shop_id: accountId, to_id: buyerId, biz_id: 0 }]);
  const observedRouting = beforeClose.bridge.runtimeMessages.find((message) => message.type === "profiles_detected")
    ?.profiles.find((profile) => profile.conversation_id === conversationId)?.omnichat?.routing;
  assert.equal(observedRouting?.fields.to_id, buyerId, "Shopee's positive list response reached the page bridge before closing");
  assert.equal(observations.length, 1, "routing was published before any message batch existed");
  assert.equal(observations[0].schema, "omnichat.routing_observations");
  assert.equal(savedRouting.fields.to_id, buyerId, "the existing conversation retains the route before the next message");
  assert.equal(batches.length, 0);

  const reopened = await openDocument([]);
  const inbound = { id: "666", conversation_id: conversationId, from_id: buyerId, to_id: sellerUserId,
    from_shop_id: "777", to_shop_id: accountId, type: "text", created_timestamp: 1796480572,
    content: { text: "Customer after reopening" } };
  reopened.socketMessage({ message_type: "message", message_content: { messages: [inbound] } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(batches.length, 1, "the live inbound message reaches the Collector boundary once");
  const [conversation] = batches[0].conversations;
  assert.equal(conversation.id, conversationId);
  assert.equal(conversation.messages.length, 1);
  assert.equal(conversation.messages[0].id, inbound.id);
  assert.equal(conversation.messages[0].text, inbound.content.text);
  assert.equal(conversation.messages[0].recipient_id, sellerUserId);
  assert.equal(conversation.omnichat?.routing, undefined, "the cold page can deliver inbound messages without routing");

  const reply = { ...command, provider_account_id: accountId, conversation_id: conversationId };
  const result = await reopened.bridge.sendCommand({ ...reply, ...(savedRouting ? { omnichat: { routing: savedRouting } } : {}) });
  if (!result.ok) {
    const resolution = reopened.bridge.runtimeMessages.find((message) => message.event === "send_route_resolution");
    const fallback = reopened.bridge.runtimeMessages.find((message) => message.event === "send_route_fallback");
    assert.equal(conversation.omnichat?.routing, undefined);
    assert.equal(fallback?.details.missing_fields, "to_id");
    assert.equal(resolution?.details.cache_reason, "absent");
    assert.equal(resolution.details.route_source, "lookup");
    assert.equal(resolution.details.lookup_scope, "captured_filters");
    assert.equal(resolution.details.stop_reason, "scoped_end");
    assert.equal(resolution.details.pages, 1);
    assert.equal(resolution.details.route_resolved, false);
    assert.deepEqual(listRequests.at(-1), { ...listBody, next_timestamp_nano: "0" });
    assert.equal(result.error_code, "SHOPEE_CONVERSATION_MISSING");
    assert.equal(result.dispatch_started, false);
    assert.equal(sent.length, 0, "the unresolved reply never reached Shopee");
    t.diagnostic("Collector stand-in received one inbound message without routing. Reply: cache_reason=absent, route_source=lookup, stop_reason=scoped_end, dispatch_started=false.");
  }
  assert.equal(result.ok, true, `Expected the verified route to survive reopening: ${result.error_code ?? result.error}`);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to_id, Number(buyerId));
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

test("a deferred routing write leaves new inbound chats deliverable and retries a later observation", async () => {
  let attempts = 0;
  const bridge = contentBridge("/new-webchat/conversations", {
    runtimeHandler(message) {
      if (message.type === "persist_shopee_routing") {
        attempts++;
        return { ok: true, provider_account_id: "shop-1", conversation_ids: attempts === 1 ? [] : [echo.conversation_id] };
      }
      return { ok: true };
    },
  });
  const profile = { conversation_id: echo.conversation_id, id: "123", provider_account_id: "shop-1",
    omnichat: routingEnvelope({ to_id: "123" }) };
  await bridge.providerEvent({ type: "profiles_detected", profiles: [profile] });
  await bridge.providerEvent({ type: "realtime_event", body: { messages: [{ ...echo,
    id: "first-customer-message", sender_id: "123", provider_account_id: "shop-1" }] } });
  const queued = bridge.runtimeMessages.find((message) => message.type === "queue_messages");
  assert.equal(queued.messages[0].id, "first-customer-message");
  assert.equal(queued.messages[0].omnichat.routing.fields.to_id, "123");
  await bridge.providerEvent({ type: "profiles_detected", profiles: [profile] });
  await bridge.providerEvent({ type: "profiles_detected", profiles: [profile] });
  assert.equal(attempts, 2, "the same route is only suppressed after Collector confirms it was saved");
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
