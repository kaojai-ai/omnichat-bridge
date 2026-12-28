import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(new URL("../extension/line-oa-realtime.js", import.meta.url), "utf8");
const plain = (value) => JSON.parse(JSON.stringify(value));

test("LINE OA recovery paginates chat and message history", () => {
  assert.match(source, /const INITIAL_SYNC_MAX_CONVERSATIONS = 10/);
  assert.match(source, /const INITIAL_SYNC_MAX_MESSAGES_PER_CONVERSATION = 25/);
  assert.match(source, /const INITIAL_SYNC_LOOKBACK_MS = 24 \* 60 \* 60 \* 1_000/);
  assert.match(source, /url\.searchParams\.set\("next", next\)/);
  assert.match(source, /url\.searchParams\.set\("backward", backward\)/);
  assert.match(source, /const nextCursor = cursor\(body\?\.next\)/);
  assert.match(source, /const nextBackward = cursor\(body\?\.backward\)/);
  assert.match(source, /const bootstrap = checkpointMs <= 0/);
  assert.match(source, /const lowerBoundMs = historyWindow/);
  assert.match(source, /bootstrapStartedAt - INITIAL_SYNC_LOOKBACK_MS/);
  assert.doesNotMatch(source, /\.slice\(0, 100\)/);
});

test("LINE OA uses caller client_message_id as sendId and confirms it from message history", () => {
  assert.match(source, /const confirmationSendId = requestedSendId \|\| sendId\(conversationId\)/);
  assert.match(source, /payload\.sendId = confirmationSendId/);
  assert.match(source, /waitForSentMessage\(\{[\s\S]*sendId: confirmationSendId/);
  assert.match(source, /messageConversationId\(message\) === conversationId/);
  assert.match(source, /messageSendId\(message\) === sendId/);
  assert.match(source, /messagesUrl\(botId, conversationId, null, PAGE_LIMIT\)/);
  assert.match(source, /send_id: confirmationSendId/);
});

test("LINE OA recovery waits for local persistence before completing", () => {
  assert.match(source, /await waitForAcknowledgement\(batchRequestId\)/);
  assert.match(source, /event\.data\.type === "recovery_ack_v3"/);
  assert.match(source, /post\(\{ type: "recovery_complete"/);
});

test("LINE OA uses one polling timer across repeated syncs", async () => {
  const bridge = createBridge({ chatCount: 0 });
  try {
    await bridge.sync();
    await bridge.sync({ requestId: "second" });
    assert.equal(bridge.intervalCount, 1);
  } finally { bridge.dispose(); }
});

test("LINE OA pauses on 401 until account verification succeeds", async () => {
  const expired = Object.assign(new Error("expired"), { providerDiagnostics: { http_status: 401 } });
  let fail = true;
  const bridge = createBridge({ chatCount: 0, beforeChatRequest() { if (fail) throw expired; } });
  try {
    assert.equal((await bridge.sync()).ok, false);
    assert.equal(bridge.intervalCount, 0);
    bridge.setAccountError(expired);
    await bridge.detect();
    assert.equal(bridge.intervalCount, 0);
    fail = false;
    bridge.setAccountError(null);
    await bridge.detect();
    assert.equal(bridge.intervalCount, 1);
    bridge.tick();
    await settleBridge();
    assert.equal(bridge.posts.findLast(p => p.type === "recovery_complete").ok, true);
  } finally { bridge.dispose(); }
});

test("LINE OA caps retry delays and successful manual Sync resets failures", async () => {
  const bridge = createBridge({ checkpointError: "unavailable", chatCount: 0 });
  const results = () => bridge.posts.filter(p => p.type === "recovery_complete");
  try {
    await bridge.sync();
    bridge.setClock(5000);
    for (const delay of [10000, 30000, 60000, 120000, 300000, 300000]) {
      const count = results().length;
      assert.equal(results().at(-1).diagnostics.retry_after_ms, delay);
      assert.equal(results().at(-1).diagnostics.consecutive_failures, count);
      bridge.advanceClock(delay - 1);
      bridge.tick();
      await settleBridge();
      assert.equal(results().length, count);
      bridge.advanceClock(1);
      bridge.tick();
      await settleBridge();
      assert.equal(results().length, count + 1);
    }
    assert.equal(bridge.requests.length, 0);
    bridge.setCheckpointError(null);
    assert.equal((await bridge.sync({ requestId: "manual" })).ok, true);
    bridge.setCheckpointError("unavailable");
    bridge.tick();
    await settleBridge();
    assert.equal(results().at(-1).diagnostics.consecutive_failures, 1);
  } finally { bridge.dispose(); }
});

function createBridge({ sendResponseBody, sendStatus = 200, sendNonJson = false, sendError = null, accountError = null, chatError = null, confirmError = null, uploadStatus = 200, uploadDelayMs = 0, uploadBody = { contentMessageToken: "upload-token" }, basicId = "@exampleoa", availableAccounts = null, chatCount = 2, chat1MessageCount = 2, chatLatestEventTimestamps = {}, beforeChatRequest = null, beforeMessageRequest = null, messagePages = null, chatPages = null, beforeAccountRequest = null, chatProfiles = {}, durableCheckpoints = new Map(), checkpointError = null, completionError = null, legacyCheckpointReply = false } = {}) {
  const origin = "https://chat.line.biz";
  let fixtureNow = null;
  let fixtureMonotonic = 0;
  class FixtureDate extends Date {
    static now() { return fixtureNow ?? Date.now(); }
  }
  const listeners = [];
  const posts = [];
  const requests = [];
  const sentPayloads = [];
  const uploads = [];
  const intervals = new Map();
  let nextIntervalId = 1;
  const chatIds = Array.from({ length: chatCount }, (_value, index) => `chat-${index + 1}`);
  const window = {
    location: { origin, pathname: "/bot-1/chats" },
    fetch: async (input, init = {}) => {
      const url = new URL(String(input));
      requests.push(url);
      if (url.pathname === "/api/v1/bots/bot-1/messages/chat-1/uploadFile") {
        uploads.push(init);
        if (uploadDelayMs) await new Promise(resolve => setTimeout(resolve, uploadDelayMs));
        return { ok: uploadStatus === 200, status: uploadStatus, json: async () => uploadBody };
      }
      if (["/api/v1/bots/bot-1/chats/chat-1/messages/send", "/api/v1/bots/bot-1/chats/chat-1/messages/bulkSendFiles"].includes(url.pathname)) {
        sentPayloads.push({ headers: init.headers, body: init.body });
        if (sendError) throw sendError;
        return { ok: sendStatus === 200, status: sendStatus, json: async () => { if (sendNonJson) throw new SyntaxError("secret provider HTML"); return sendResponseBody === undefined ? ({ id: `sent-${sentPayloads.length}` }) : sendResponseBody; } };
      }
      if (url.pathname === "/api/v1/bots") {
        if (beforeAccountRequest) {
          const response = await beforeAccountRequest(init);
          if (response) return response;
        }
        if (accountError) throw accountError;
        return {
          ok: true,
          json: async () => ({
            list: availableAccounts ?? (basicId ? [{ botId: "bot-1", basicSearchId: basicId, name: "Example Store" }] : []),
          }),
        };
      }
      if (/^\/api\/v2\/bots\/[^/]+\/chats$/.test(url.pathname)) {
        if (beforeChatRequest) {
          const response = await beforeChatRequest(url);
          if (response) return response;
        }
        if (chatError) throw chatError;
        if (chatPages) return { ok: true, json: async () => chatPages[url.searchParams.get("next") ?? "first"] ?? { list: [] } };
        const next = url.searchParams.get("next");
        const pageIndex = next ? Number(String(next).replace("chat-page-", "")) - 1 : 0;
        const chatId = chatIds[pageIndex];
        return {
          ok: true,
          json: async () => ({
            list: chatId ? [{
              chatId,
              ...(chatProfiles[chatId] ? { profile: chatProfiles[chatId] } : {}),
              ...(chatLatestEventTimestamps[chatId] !== undefined
                ? { latestEvent: { type: "message", timestamp: chatLatestEventTimestamps[chatId] } }
                : {}),
            }] : [],
            ...(pageIndex + 1 < chatIds.length ? { next: `chat-page-${pageIndex + 2}` } : {}),
          }),
        };
      }
      if (url.pathname.startsWith("/api/v3/bots/bot-1/chats/") && url.pathname.endsWith("/messages")) {
        if (beforeMessageRequest) {
          const response = await beforeMessageRequest(url, init);
          if (response) return response;
        }
      }
      if (url.pathname === "/api/v3/bots/bot-1/chats/chat-1/messages") {
        if (messagePages) return { ok: true, json: async () => messagePages[url.searchParams.get("backward") ?? "first"] ?? { list: [] } };
        if (sentPayloads.length && confirmError) throw confirmError;
        if (sentPayloads.length && sendResponseBody === undefined) {
          const body = JSON.parse(sentPayloads.at(-1).body);
          return { ok: true, json: async () => ({ list: [{ source: { chatId: "chat-1" },
            message: { id: `sent-${sentPayloads.length}`, sendId: body.sendId ?? body.items?.[0]?.sendId } }] }) };
        }
        if (chat1MessageCount > 2) {
          return {
            ok: true,
            json: async () => ({
              list: Array.from({ length: chat1MessageCount }, (_value, index) => ({
                id: `message-${index + 1}`,
                timestamp: 1000 + index,
              })),
            }),
          };
        }
        return {
          ok: true,
          json: async () => url.searchParams.get("backward") === "message-page-2"
            ? { list: [{ id: "message-2", timestamp: 1100 }] }
            : { list: [{ id: "message-1", timestamp: 1000 }], backward: "message-page-2" },
        };
      }
      if (url.pathname === "/api/v3/bots/bot-1/chats/chat-2/messages") {
        return {
          ok: true,
          json: async () => ({
            list: [{ id: "message-3", timestamp: chatLatestEventTimestamps["chat-2"] ?? 1200 }],
          }),
        };
      }
      if (url.pathname.startsWith("/api/v3/bots/bot-1/chats/") && url.pathname.endsWith("/messages")) {
        const chatId = url.pathname.split("/").at(-2);
        const chatNumber = Number(String(chatId).replace("chat-", ""));
        return {
          ok: true,
          json: async () => ({ list: [{ id: `message-${chatNumber}`, timestamp: 2000 + chatNumber }] }),
        };
      }
      throw new Error(`Unexpected LINE OA URL: ${url}`);
    },
    addEventListener(type, listener) {
      if (type === "message") listeners.push(listener);
    },
    removeEventListener(type, listener) {
      if (type !== "message") return;
      const index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    },
    postMessage(message) {
      posts.push(message);
      if (!["recovery_batch", "recovery_cursor", "history_backfill", "history_window", "recovery_checkpoint", "recovery_bootstrap", "recovery_scan_complete"].includes(message.type)) return;
      queueMicrotask(() => {
        if (legacyCheckpointReply && message.type === "recovery_checkpoint") {
          for (const listener of listeners) listener({ source: window, origin, data: {
            source: "omnichat-realtime-bridge-v3", type: "recovery_ack_v3",
            request_id: message.request_id, ok: false, error: "Extension context invalidated.",
          } });
        }
        const response = {
          source: "omnichat-realtime-bridge-v4",
          type: "recovery_ack_v3",
          request_id: message.request_id,
          ok: true,
        };
        const checkpoint = durableCheckpoints.get(message.provider_account_id) ?? {};
        if (message.type === "recovery_checkpoint") {
          response.ok = !checkpointError;
          response.checkpoint = plain(checkpoint);
          if (checkpointError) response.error = checkpointError;
        } else if (message.type === "recovery_bootstrap") {
          if (!checkpoint.bootstrap?.started_at) checkpoint.bootstrap = {
            conversations: plain(message.conversations), started_at: message.started_at,
          };
          durableCheckpoints.set(message.provider_account_id, checkpoint);
        } else if (message.type === "recovery_cursor") {
          checkpoint.conversations = { ...checkpoint.conversations, [message.conversation_id]: plain(message.cursor) };
          durableCheckpoints.set(message.provider_account_id, checkpoint);
        } else if (message.type === "recovery_scan_complete") {
          response.ok = !completionError;
          if (completionError) response.error = completionError;
          else {
            checkpoint.watermark = Date.parse(checkpoint.watermark) > Date.parse(message.watermark) ? checkpoint.watermark : message.watermark;
            checkpoint.bootstrap = null;
            durableCheckpoints.set(message.provider_account_id, checkpoint);
          }
        } else if (message.type === "history_window") {
          checkpoint.history_window_days = message.history_days;
          durableCheckpoints.set(message.provider_account_id, checkpoint);
        } else if (message.type === "history_backfill") {
          checkpoint.history_backfill = { ...checkpoint.history_backfill, [message.conversation_id]: message.history_days };
          durableCheckpoints.set(message.provider_account_id, checkpoint);
        }
        if (message.type === "recovery_batch") {
          const messages = message.body.conversations[0].messages;
          const latest = [...messages].sort((left, right) => Number(right.timestamp) - Number(left.timestamp))[0];
          response.parsed = messages.length;
          response.queued = 1;
          response.latest_cursor = latest
            ? {
              event_timestamp: new Date(Number(latest.timestamp)).toISOString(),
              message_id: String(latest.id),
            }
            : null;
        }
        for (const listener of listeners) {
          listener({
            source: window,
            origin,
            data: response,
          });
        }
      });
    },
  };
  const context = vm.createContext({
    window,
    fetch: window.fetch,
    URL, Date: FixtureDate, performance: { now: () => fixtureMonotonic },
    Headers,
    Request,
    FormData, Blob, ArrayBuffer, AbortSignal,
    document: { documentElement: { outerHTML: basicId ? `<a href="https://manager.line.biz/account/${basicId}">LINE Official Account</a>` : "" } },
    OmnichatLineOA: {
      chatItems: (body) => body?.list ?? [],
      basicIdFromHtml: () => basicId,
    },
    crypto: { randomUUID: () => "poll-id" },
    setInterval(callback) { const id = nextIntervalId++; intervals.set(id, callback); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout,
    clearTimeout,
    queueMicrotask,
    AbortController,
  });
  vm.runInContext(source.replace("const SEND_CONFIRM_TIMEOUT_MS = 10_000", "const SEND_CONFIRM_TIMEOUT_MS = 10").replace("const SEND_CONFIRM_POLL_MS = 1_000", "const SEND_CONFIRM_POLL_MS = 1"), context);

  return {
    posts,
    durableCheckpoints,
    setCheckpointError(error) { checkpointError = error; },
    setCompletionError(error) { completionError = error; },
    setClock(ms) { fixtureNow = ms; },
    advanceClock(ms) { fixtureNow = (fixtureNow ?? Date.now()) + ms; },
    advanceMonotonic(ms) { fixtureMonotonic += ms; },
    navigate(pathname) { window.location.pathname = pathname; },
    setAccounts(accounts) { availableAccounts = accounts; },
    setAccountError(error) { accountError = error; },
    requests,
    sentPayloads,
    uploads,
    dispatch(data) {
      if (data.type === "sync_v3" && data.checkpoint !== undefined) durableCheckpoints.set(data.provider_account_id, plain(data.checkpoint ?? {}));
      for (const listener of listeners) listener({ source: window, origin, data: { source: "omnichat-realtime-bridge-v4", ...data } });
    },
    tick() { for (const callback of [...intervals.values()]) callback(); },
    get intervalCount() { return intervals.size; },
    async captureManualSend(payload) {
      await context.window.fetch(`${origin}/api/v1/bots/bot-1/chats/chat-1/messages/send`, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-oa-chat-client-version": "observed-version",
          cookie: "must-not-be-copied",
        },
        body: JSON.stringify(payload),
      });
      await new Promise((resolve) => setImmediate(resolve));
    },
    async sendCommand(command) {
      // Model the extension's initialization before handing it a warm command.
      if (!requests.some(url => url.pathname === "/api/v1/bots") && command.initialize !== false) await this.detect();
      const before = posts.length;
      for (const listener of listeners) {
        listener({
          source: window,
          origin,
          data: {
            source: "omnichat-realtime-bridge-v4",
            type: "send_api_v3",
            request_id: "send-1",
            conversation_id: "chat-1",
            browser_provider_account_id: basicId,
            ...command,
          },
        });
      }
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const result = posts.slice(before).find((post) => post.type === "api_send_result" && post.request_id === "send-1");
        if (result) return result;
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      throw new Error("LINE OA send command did not complete.");
    },
    async detect(accountHints) {
      const before = posts.length;
      for (const listener of listeners) {
        listener({
          source: window,
          origin,
          data: {
            source: "omnichat-realtime-bridge-v4",
            type: "detect_account_v3",
            request_id: "detect-1",
            account_hints: accountHints,
          },
        });
      }
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const detected = posts.slice(before).find((post) => post.request_id === "detect-1");
        if (detected) return detected;
        await new Promise((resolve) => setImmediate(resolve));
      }
      throw new Error("LINE OA account detection did not complete.");
    },
    async sync({
      requestId = "sync-1",
      providerAccountId = "@exampleoa",
      botId = "bot-1",
      checkpoint = undefined,
      history_days = null,
      history_since_ms = null,
      history_conversation_ids = null,
      now = 5_000,
      refresh_metadata = false,
      retry_access = false,
    } = {}) {
      // History fixtures use epoch-millisecond timestamps. Keep bootstrap lookback in that same clock.
      fixtureNow = now;
      if (checkpoint !== undefined) durableCheckpoints.set(providerAccountId, plain(checkpoint ?? {}));
      for (const listener of listeners) {
        listener({
          source: window,
          origin,
          data: {
            source: "omnichat-realtime-bridge-v4",
            type: "sync_v3",
            request_id: requestId,
            checkpoint,
            refresh_metadata,
            retry_access,
            provider_account_id: providerAccountId,
            ...(botId ? { bot_id: botId } : {}),
            ...(history_days != null ? {
              history_days,
              history_since_ms,
              history_conversation_ids,
            } : {}),
          },
        });
      }
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const complete = posts.findLast((post) => post.type === "recovery_complete" && post.request_id === requestId);
        if (complete) { fixtureNow = null; return complete; }
        await new Promise((resolve) => setImmediate(resolve));
      }
      fixtureNow = null;
      throw new Error("LINE OA recovery did not complete.");
    },
    resetRecovery(reason) { return context.window.__omnichatLineOABridgeControl.resetRecovery(reason); },
    dispose() {
      context.window.__omnichatLineOABridgeControl.dispose();
    },
  };
}

test("LINE OA discovers and persists the page Basic ID with its bot ID", async () => {
  const bridge = createBridge();

  assert.deepEqual(plain(await bridge.detect([{ provider_account_id: "@exampleoa" }])), {
    source: "omnichat-realtime-bridge-v4",
    type: "accounts_detected",
    request_id: "detect-1",
    accounts: [{ provider: "line_oa", provider_account_id: "@exampleoa", bot_id: "bot-1", display_name: "Example Store" }],
  });
});

test("LINE OA reports verified empty access without trusting the page or configuration", async () => {
  const bridge = createBridge({ availableAccounts: [] });

  assert.deepEqual(plain(await bridge.detect([{ provider_account_id: "@exampleoa" }])), {
    source: "omnichat-realtime-bridge-v4",
    type: "accounts_detected",
    request_id: "detect-1",
    accounts: [],
  });
});

test("LINE OA replays an observed text request without copying cookies", async () => {
  const bridge = createBridge();

  await bridge.captureManualSend({ type: "text", text: "manual message", sendId: "manual-send" });
  const result = await bridge.sendCommand({ command_type: "send_text", text: "bridge message", client_message_id: "caller-send-id" });

  const { diagnostics, ...reply } = plain(result);
  assert.equal(diagnostics.confirmation_source, "history");
  assert.equal(diagnostics.history_request_count, 1);
  assert.deepEqual(reply, {
    source: "omnichat-realtime-bridge-v4",
    type: "api_send_result",
    request_id: "send-1",
    ok: true,
    send_id: "caller-send-id",
    confirmed: true,
    provider_message_id: "sent-2",
  });
  assert.equal(bridge.sentPayloads.length, 2);
  const sentBody = JSON.parse(bridge.sentPayloads[1].body);
  assert.equal(sentBody.type, "text");
  assert.equal(sentBody.text, "bridge message");
  assert.equal(sentBody.sendId, "caller-send-id");
  assert.deepEqual(plain(bridge.sentPayloads[1].headers), {
    accept: "application/json",
    "content-type": "application/json",
    "x-oa-chat-client-version": "observed-version",
  });
});

test("LINE OA replays observed image and sticker request shapes", async () => {
  const bridge = createBridge();

  await bridge.captureManualSend({
    type: "image",
    imageUrl: "https://old-image.example/manual.png",
    sendId: "manual-image",
  });
  const imageResult = await bridge.sendCommand({
    command_type: "send_image",
    image_url: "https://cdn.example.com/reply.png",
    image_bytes: new Uint8Array([1, 2, 3]).buffer, image_type: "image/png",
  });
  assert.equal(imageResult.ok, true);
  const imageBody = JSON.parse(bridge.sentPayloads[1].body);
  assert.equal(imageBody.items[0].contentMessageToken, "upload-token");
  assert.equal(bridge.uploads[0].body.get("file").size, 3);

  await bridge.captureManualSend({
    type: "sticker",
    packageId: "manual-package",
    stickerId: "manual-sticker",
    sendId: "manual-sticker-send",
  });
  const stickerResult = await bridge.sendCommand({
    command_type: "send_sticker",
    package_id: "bridge-package",
    sticker_id: "bridge-sticker",
  });
  assert.equal(stickerResult.ok, true);
  const stickerBody = JSON.parse(bridge.sentPayloads[3].body);
  assert.equal(stickerBody.type, "sticker");
  assert.equal(stickerBody.packageId, "bridge-package");
  assert.equal(stickerBody.stickerId, "bridge-sticker");
});

test("LINE OA discovers a closed account bot ID before polling it", async () => {
  const bridge = createBridge({
    availableAccounts: [{ botId: "bot-1", basicSearchId: "@other" }],
  });

  const complete = await bridge.sync({ providerAccountId: "@other", botId: "" });

  assert.equal(complete.ok, true);
  assert.ok(bridge.requests.some((url) => url.pathname === "/api/v1/bots"));
});

test("LINE OA recovers every chat and message page only after each page is acknowledged", async () => {
  const bridge = createBridge();

  const complete = await bridge.sync();

  const { watermark, ...completeWithoutWatermark } = complete;
  assert.deepEqual(completeWithoutWatermark, {
    source: "omnichat-realtime-bridge-v4",
    type: "recovery_complete",
    request_id: "sync-1",
    provider_account_id: "@exampleoa",
    ok: true,
    recovered: 3,
    queued: 3,
  });
  assert.match(watermark, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(bridge.posts.filter((post) => post.type === "recovery_batch").length, 3);
  const progress = bridge.posts.filter((post) => post.type === "recovery_progress");
  assert.equal(progress.length, 3);
  assert.deepEqual(plain(progress[0]), {
    source: "omnichat-realtime-bridge-v4",
    type: "recovery_progress",
    request_id: "sync-1",
    provider_account_id: "@exampleoa",
    completed_conversations: 0,
    total_conversations: 0,
  });
  assert.deepEqual(
    bridge.requests.map((url) => `${url.pathname}?${url.searchParams}`).sort(),
    [
      "/api/v1/bots?noFilter=true&limit=1000",
      "/api/v2/bots/bot-1/chats?folderType=ALL&tagIds=&autoTagIds=&limit=25&prioritizePinnedChat=false",
      "/api/v2/bots/bot-1/chats?folderType=ALL&tagIds=&autoTagIds=&limit=25&prioritizePinnedChat=false&next=chat-page-2",
      "/api/v3/bots/bot-1/chats/chat-1/messages?limit=25",
      "/api/v3/bots/bot-1/chats/chat-1/messages?limit=24&backward=message-page-2",
      "/api/v3/bots/bot-1/chats/chat-2/messages?limit=25",
    ].sort(),
  );
});

test("LINE OA saves a per-conversation cursor only after all its pages persist", async () => {
  const bridge = createBridge();

  await bridge.sync();

  const cursors = bridge.posts.filter((post) => post.type === "recovery_cursor");
  assert.equal(cursors.length, 2);
  assert.deepEqual(
    cursors.map((post) => post.conversation_id),
    ["chat-1", "chat-2"],
  );
  assert.ok(cursors.every((post) => post.cursor?.event_timestamp && post.cursor?.message_id));
});

test("LINE OA first setup stops after ten conversations", async () => {
  const bridge = createBridge({ chatCount: 11 });

  const complete = await bridge.sync();

  assert.equal(complete.ok, true);
  assert.equal(complete.recovered, 11);
  assert.equal(bridge.posts.filter((post) => post.type === "recovery_batch").length, 11);
  const chatRequests = bridge.requests.filter((url) => url.pathname === "/api/v2/bots/bot-1/chats");
  assert.equal(chatRequests.length, 10);
  assert.equal(chatRequests.some((url) => url.searchParams.get("next") === "chat-page-11"), false);
});

test("LINE OA first setup caps messages per conversation", async () => {
  const bridge = createBridge({ chat1MessageCount: 30 });

  const complete = await bridge.sync();

  assert.equal(complete.ok, true);
  assert.equal(complete.recovered, 26);
  const chat1Batches = bridge.posts.filter(
    (post) => post.type === "recovery_batch" && post.request_id.startsWith("sync-1:chat-1:"),
  );
  assert.equal(chat1Batches.length, 1);
  assert.equal(chat1Batches[0].body.conversations[0].messages.length, 25);
  assert.equal(
    bridge.requests.filter((url) => url.pathname === "/api/v3/bots/bot-1/chats/chat-1/messages").length,
    1,
  );
});

test("LINE OA history_days reloads a configured conversation behind the checkpoint", async () => {
  const bridge = createBridge({
    chatLatestEventTimestamps: { "chat-1": 1_000, "chat-2": 1_000 },
  });

  const complete = await bridge.sync({
    checkpoint: { watermark: "1970-01-01T00:00:02.000Z" },
    history_days: 35,
    history_since_ms: 900,
    history_conversation_ids: ["chat-1"],
  });

  assert.equal(complete.ok, true);
  assert.equal(complete.recovered, 2);
  const messagePaths = bridge.requests
    .filter((url) => url.pathname.includes("/messages"))
    .map((url) => url.pathname);
  assert.ok(messagePaths.includes("/api/v3/bots/bot-1/chats/chat-1/messages"));
  assert.equal(messagePaths.includes("/api/v3/bots/bot-1/chats/chat-2/messages"), false);
  assert.equal(
    bridge.posts.some((post) => post.type === "history_backfill"
      && post.conversation_id === "chat-1"
      && post.history_days === 35),
    true,
  );
});

test("LINE OA history_days requests a conversation that is not on the first chat page", async () => {
  const conversationId = "580433e9-90f9-49cb-a68d-e9f16f7e0a88";
  const bridge = createBridge({
    chatLatestEventTimestamps: { "chat-1": 1_000, "chat-2": 1_000 },
  });

  const complete = await bridge.sync({
    checkpoint: { watermark: "1970-01-01T00:00:02.000Z" },
    history_days: 35,
    history_since_ms: 900,
    history_conversation_ids: [conversationId],
  });

  assert.equal(complete.ok, true);
  assert.equal(
    bridge.requests.some((url) => url.pathname === `/api/v3/bots/bot-1/chats/${conversationId}/messages`),
    true,
  );
});

test("LINE OA history_days without conversation ids uses that day as the lower bound", async () => {
  const bridge = createBridge({
    chatCount: 12,
    chat1MessageCount: 30,
    chatLatestEventTimestamps: {
      "chat-11": 2_000,
      "chat-12": 500,
    },
  });

  const complete = await bridge.sync({
    checkpoint: { watermark: "1970-01-01T00:00:03.000Z" },
    history_days: 35,
    history_since_ms: 1_001,
  });

  assert.equal(complete.ok, true);
  const messagePaths = bridge.requests
    .filter((url) => url.pathname.includes("/messages"))
    .map((url) => url.pathname);
  assert.equal(messagePaths.includes("/api/v3/bots/bot-1/chats/chat-11/messages"), true);
  assert.equal(messagePaths.includes("/api/v3/bots/bot-1/chats/chat-12/messages"), false);
  const chat1Batch = bridge.posts.find(
    (post) => post.type === "recovery_batch" && post.request_id.startsWith("sync-1:chat-1:"),
  );
  assert.equal(chat1Batch.body.conversations[0].messages.length, 29);
  assert.ok(chat1Batch.body.conversations[0].messages.every((message) => message.timestamp >= 1_001));
  assert.equal(
    bridge.posts.some((post) => post.type === "history_window" && post.history_days === 35),
    true,
  );
});

test("LINE OA does not repeat a history window already saved", async () => {
  const bridge = createBridge({
    chatLatestEventTimestamps: { "chat-1": 1_000, "chat-2": 1_000 },
  });

  const complete = await bridge.sync({
    checkpoint: {
      watermark: "1970-01-01T00:00:03.000Z",
      history_window_days: 35,
    },
    history_days: 35,
    history_since_ms: 900,
  });

  assert.equal(complete.ok, true);
  assert.equal(
    bridge.requests.some((url) => url.pathname.includes("/messages")),
    false,
  );
  assert.equal(bridge.posts.some((post) => post.type === "history_window"), false);
});

test("LINE OA does not repeat a configured history backfill already saved", async () => {
  const bridge = createBridge({
    chatLatestEventTimestamps: { "chat-1": 1_000, "chat-2": 1_000 },
  });

  const complete = await bridge.sync({
    checkpoint: {
      watermark: "1970-01-01T00:00:02.000Z",
      history_backfill: { "chat-1": 35 },
    },
    history_days: 35,
    history_since_ms: 900,
    history_conversation_ids: ["chat-1"],
  });

  assert.equal(complete.ok, true);
  assert.equal(complete.recovered, 0);
  assert.equal(bridge.requests.some((url) => url.pathname.includes("/messages")), false);
});

test("LINE OA incremental recovery stops at the saved watermark", async () => {
  const bridge = createBridge();

  const complete = await bridge.sync({
    checkpoint: { watermark: "1970-01-01T00:00:02.000Z" },
  });

  assert.equal(complete.ok, true);
  assert.equal(complete.recovered, 0);
  assert.equal(bridge.posts.filter((post) => post.type === "recovery_batch").length, 0);
  assert.deepEqual(
    bridge.requests
      .filter((url) => url.pathname.includes("/messages"))
      .map((url) => `${url.pathname}?${url.searchParams}`)
      .sort(),
    [
      "/api/v3/bots/bot-1/chats/chat-1/messages?limit=100",
      "/api/v3/bots/bot-1/chats/chat-2/messages?limit=100",
    ].sort(),
  );
});

test("LINE OA skips unchanged chats using latestEvent timestamp", async () => {
  const bridge = createBridge({
    chatLatestEventTimestamps: { "chat-1": 1000, "chat-2": 3000 },
  });

  const complete = await bridge.sync({
    checkpoint: { watermark: "1970-01-01T00:00:02.000Z" },
  });

  assert.equal(complete.ok, true);
  assert.equal(complete.recovered, 1);
  assert.deepEqual(
    bridge.requests
      .filter((url) => url.pathname.includes("/messages"))
      .map((url) => `${url.pathname}?${url.searchParams}`),
    ["/api/v3/bots/bot-1/chats/chat-2/messages?limit=100"],
  );
});

test("LINE OA fetches when latestEvent timestamp equals the saved watermark", async () => {
  const bridge = createBridge({
    chatCount: 1,
    chatLatestEventTimestamps: { "chat-1": 2000 },
  });

  const complete = await bridge.sync({
    checkpoint: { watermark: "1970-01-01T00:00:02.000Z" },
  });

  assert.equal(complete.ok, true);
  assert.equal(
    bridge.requests.filter((url) => url.pathname === "/api/v3/bots/bot-1/chats/chat-1/messages").length,
    1,
  );
});

test("LINE OA queues a sync request that arrives during an active recovery", async () => {
  const bridge = createBridge({ availableAccounts: ["@exampleoa", "@second"].map((basicSearchId) => ({ basicSearchId, botId: "bot-1" })) });

  const first = bridge.sync({ requestId: "sync-1" });
  const second = bridge.sync({
    requestId: "sync-2",
    providerAccountId: "@second",
    botId: "bot-1",
  });
  const [firstComplete, secondComplete] = await Promise.all([first, second]);

  assert.equal(firstComplete.ok, true);
  assert.equal(secondComplete.ok, true);
  assert.equal(secondComplete.provider_account_id, "@second");
  assert.equal(bridge.posts.filter((post) => post.type === "recovery_complete").length, 2);
});

test("LINE OA cannot use a configured bot ID to bypass current access", async () => {
  const bridge = createBridge();

  const complete = await bridge.sync({
    requestId: "sync-2",
    providerAccountId: "line-oa-account-2",
    botId: "bot-1",
  });

  assert.equal(complete.ok, false);
  assert.equal(complete.provider_account_id, "line-oa-account-2");
  assert.equal(bridge.requests.some((url) => url.pathname === "/api/v2/bots/bot-1/chats"), false);
});

test("LINE OA completes a pending request when the page bridge is replaced", async () => {
  const bridge = createBridge();
  const pending = bridge.sync({ requestId: "sync-1" });

  bridge.dispose();

  const complete = await pending;
  assert.deepEqual(plain(complete), {
    source: "omnichat-realtime-bridge-v4",
    type: "recovery_complete",
    request_id: "sync-1",
    provider_account_id: "@exampleoa",
    ok: false,
    error: "LINE OA bridge was replaced.",
  });
});

test("LINE OA republishes realtime health when a replacement content bridge detects accounts", async () => {
  const bridge = createBridge();
  bridge.posts.length = 0;
  await bridge.detect();
  const status = bridge.posts.find((post) => post.type === "provider_status");
  assert.equal(status?.realtime_connected, true);
  assert.equal(status?.realtime_transport, "authenticated_polling");
  assert.equal(status.account_access_verified, true);
  assert.deepEqual(plain(status.accessible_account_ids), ["@exampleoa"]);
  assert.equal(status.command_capabilities_by_account, undefined);
  bridge.dispose();
});

test("LINE OA sends without a training message for an accessible account from one tab", async () => {
  const bridge = createBridge({ availableAccounts: [{ botId: "bot-1", basicSearchId: "@other" }] });
  for (const command of [
    { command_type: "send_text", text: "hello" },
    { command_type: "send_image", image_bytes: new Uint8Array([1]).buffer, image_type: "image/png" },
    { command_type: "send_sticker", package_id: "1", sticker_id: "2" },
  ]) {
    const result = await bridge.sendCommand({ ...command, browser_provider_account_id: "@other" });
    assert.equal(result.ok, true);
  }
  assert.deepEqual(bridge.sentPayloads.map(p => JSON.parse(p.body).type), ["text", undefined, "sticker"]);
  bridge.dispose();
});

test("LINE OA acknowledges an accepted send with no response ID without inventing a provider ID", async () => {
  for (const sendResponseBody of [null, {}]) {
    const bridge = createBridge({ sendResponseBody });
    const result = await bridge.sendCommand({ command_type: "send_text", text: "accepted" });
    const submitted = JSON.parse(bridge.sentPayloads[0].body);
    assert.equal(result.ok, false);
    assert.equal(result.uncertain, true);
    assert.match(submitted.sendId, /^chat-1_\d+_\d{8}$/);
    assert.equal(result.provider_message_id, undefined);
    bridge.dispose();
  }
});

test("LINE OA uses the Admin client message ID as its send correlation ID", async () => {
  const bridge = createBridge({ sendResponseBody: null });

  const result = await bridge.sendCommand({
    command_type: "send_sticker",
    package_id: "1669",
    sticker_id: "31690",
    client_message_id: "admin-client-message-1",
  });

  const submitted = JSON.parse(bridge.sentPayloads[0].body);
  assert.equal(submitted.sendId, "admin-client-message-1");
  assert.equal(result.provider_message_id, undefined);
  bridge.dispose();
});

for (const command_type of ["send_video", "send_file"]) {
  test(`LINE OA uploads ${command_type} bytes and sends the returned token with the caller ID`, async () => {
    const bridge = createBridge();
    const result = await bridge.sendCommand({ command_type, media_bytes: new Uint8Array([4, 5, 6]).buffer,
      media_type: command_type === "send_video" ? "video/mp4" : "application/pdf", file_name: "attachment.pdf", client_message_id: "media-send" });
    assert.equal(result.ok, true);
    assert.equal(bridge.uploads.length, 1);
    assert.equal(bridge.uploads[0].headers["content-type"], undefined);
    assert.equal(bridge.uploads[0].body.get("file").name, "attachment.pdf");
    assert.deepEqual(JSON.parse(bridge.sentPayloads[0].body), { items: [{ sendId: "media-send", contentMessageToken: "upload-token" }] });
    bridge.dispose();
  });
}

test("LINE OA never submits media after upload failure or a missing token", async () => {
  for (const options of [{ uploadStatus: 413 }, { uploadBody: {} }]) {
    const bridge = createBridge(options);
    const result = await bridge.sendCommand({ command_type: "send_file", media_bytes: new Uint8Array([1]).buffer,
      media_type: "application/pdf", file_name: "report.pdf" });
    assert.equal(result.ok, false);
    assert.equal(result.uncertain, false);
    assert.equal(bridge.sentPayloads.length, 0);
    bridge.dispose();
  }
});

test("LINE OA rejects expired media before uploading or sending", async () => {
  const bridge = createBridge();
  const result = await bridge.sendCommand({ command_type: "send_file", deadline_at_ms: Date.now() - 1,
    media_bytes: new Uint8Array([1]).buffer, media_type: "application/pdf", file_name: "report.pdf" });
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, false);
  assert.equal(bridge.uploads.length, 0);
  assert.equal(bridge.sentPayloads.length, 0);
  bridge.dispose();
});

test("LINE OA does not submit a token when the deadline expires during upload", async () => {
  const bridge = createBridge({ uploadDelayMs: 30 });
  const result = await bridge.sendCommand({ command_type: "send_file", deadline_at_ms: Date.now() + 15,
    media_bytes: new Uint8Array([1]).buffer, media_type: "application/pdf", file_name: "report.pdf" });
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, false);
  assert.equal(bridge.uploads.length, 1);
  assert.equal(bridge.sentPayloads.length, 0);
  bridge.dispose();
});

test("LINE OA rejects empty media, unsupported images, and unnamed files before upload", async () => {
  for (const command of [
    { command_type: "send_file", media_bytes: new ArrayBuffer(0), file_name: "empty.pdf" },
    { command_type: "send_image", image_bytes: new Uint8Array([1]).buffer, image_type: "image/webp" },
    { command_type: "send_file", media_bytes: new Uint8Array([1]).buffer, media_type: "application/pdf" },
  ]) {
    const bridge = createBridge();
    const result = await bridge.sendCommand(command);
    assert.equal(result.ok, false);
    assert.equal(result.uncertain, false);
    assert.equal(bridge.uploads.length, 0);
    assert.equal(bridge.sentPayloads.length, 0);
    bridge.dispose();
  }
});

test("LINE OA sends native all mentions and clears learned mentions on later plain replies", async () => {
  const bridge = createBridge();
  await bridge.captureManualSend({ type: "textV2", text: "{old}", substitution: {
    old: { type: "mention", mentionee: { type: "user", userId: "Uold" } },
  } });
  const result = await bridge.sendCommand({ command_type: "send_text", text: "@All hello", text_v2: {
    text: "{everyone} hello", substitution: { everyone: { type: "mention", mentionee: { type: "all" } } },
  } });
  assert.equal(result.ok, true);
  const payload = JSON.parse(bridge.sentPayloads.at(-1).body);
  assert.equal(payload.type, "textV2");
  assert.equal(payload.text, "{everyone} hello");
  assert.deepEqual(payload.substitution, { everyone: { type: "mention", mentionee: { type: "all" } } });
  await bridge.sendCommand({ command_type: "send_text", text: "plain reply" });
  const plainPayload = JSON.parse(bridge.sentPayloads.at(-1).body);
  assert.equal(plainPayload.type, "text");
  assert.equal(plainPayload.text, "plain reply");
  assert.equal(plainPayload.substitution, undefined);
});

test("LINE OA rejects malformed mention commands before sending", async () => {
  const bridge = createBridge();
  const result = await bridge.sendCommand({ command_type: "send_text", text: "@All", text_v2: {
    text: "{everyone}", substitution: { everyone: { type: "mention", mentionee: { type: "invalid" } } },
  } });
  assert.equal(result.ok, false);
  assert.equal(bridge.sentPayloads.length, 0);
});


for (const days of [8, 30]) {
  test(`LINE OA resumes ${days}-day-old checkpoints without a rolling cutoff`, async () => {
    const bridge = createBridge();
    try {
      const complete = await bridge.sync({ checkpoint: { watermark: "1970-01-01T00:00:00.900Z" }, now: days * 24 * 60 * 60 * 1_000 });
      assert.equal(complete.ok, true);
      assert.equal(complete.recovered, 3);
      assert.ok(bridge.requests.some(url => url.searchParams.has("backward")));
    } finally { bridge.dispose(); }
  });
}


test("LINE OA initial setup excludes two-day-old history", async () => {
  const bridge = createBridge({ chatCount: 1 });
  const complete = await bridge.sync({ now: 2 * 24 * 60 * 60 * 1_000 + 2_000 });
  assert.equal(complete.ok, true);
  assert.equal(complete.recovered, 0);
  assert.equal(bridge.posts.some(post => post.type === "recovery_batch"), false);
});

test("LINE OA reconnect includes messages newer than its saved checkpoint", async () => {
  const bridge = createBridge({ chatCount: 1 });
  const complete = await bridge.sync({
    now: 2 * 24 * 60 * 60 * 1_000 + 2_000,
    checkpoint: { watermark: "1970-01-01T00:00:00.900Z" },
  });
  assert.equal(complete.ok, true);
  assert.equal(complete.recovered, 2);
  const messages = bridge.posts.filter(post => post.type === "recovery_batch")
    .flatMap(post => post.body.conversations.flatMap(chat => chat.messages));
  assert.deepEqual(messages.map(message => message.id), ["message-1", "message-2"]);
});


test("LINE OA 400 diagnostics preserve only safe codes and payload field names", async () => {
  const bridge = createBridge({ sendStatus: 400, sendResponseBody: {
    code: "INVALID_ARGUMENT", message: "secret customer message https://private.invalid?token=secret",
    details: [{ property: "sendId", message: "secret token" }, { field: "customer-secret" }],
  } });
  const result = await bridge.sendCommand({ command_type: "send_text", text: "private text", client_message_id: "12345678-1234-1234-1234-123456789abc" });
  assert.equal(result.ok, false);
  assert.deepEqual(plain(result.diagnostics), {
    diagnostic_version: 1, provider: "line_oa", operation: "send", command_type: "send_text",
    http_status: 400, response_format: "json", native_attempted: true, delivery_uncertain: false,
    failure_kind: "provider_rejection", provider_duration_ms: result.diagnostics.provider_duration_ms,
    history_request_count: 0, preparation_duration_ms: 0, provider_request_duration_ms: 0, total_duration_ms: 0,
    client_id_is_uuid: true, template_source: "derived", provider_code_present: true,
    native_error_code: "INVALID_ARGUMENT", validation_fields: ["sendId"],
  });
  assert.doesNotMatch(JSON.stringify(result), /secret|private|customer/);
  assert.equal(bridge.sentPayloads.length, 1);
});

test("LINE OA non-JSON failure has status and format without exposing the response", async () => {
  const bridge = createBridge({ sendStatus: 502, sendNonJson: true });
  const result = await bridge.sendCommand({ command_type: "send_text", text: "private text" });
  assert.equal(result.diagnostics.http_status, 502);
  assert.equal(result.diagnostics.response_format, "non_json");
  assert.equal(result.diagnostics.native_attempted, true);
  assert.doesNotMatch(JSON.stringify(result), /secret|private/);
  assert.equal(bridge.sentPayloads.length, 1);
});

test("LINE OA upload rejection records safe diagnostics and never attempts a send", async () => {
  const bridge = createBridge({ uploadStatus: 400, uploadBody: { errorCode: "secret-token-123", errors: [{ field: "file", message: "private upload" }] } });
  const result = await bridge.sendCommand({ command_type: "send_video", media_bytes: new ArrayBuffer(4), media_type: "video/mp4" });
  assert.equal(result.diagnostics.operation, "upload");
  assert.equal(result.diagnostics.http_status, 400);
  assert.equal(result.diagnostics.native_attempted, false);
  assert.equal(result.diagnostics.delivery_uncertain, false);
  assert.equal(result.diagnostics.provider_code_present, true);
  assert.equal(result.diagnostics.native_error_code, undefined);
  assert.deepEqual(plain(result.diagnostics.validation_fields), ["file"]);
  assert.doesNotMatch(JSON.stringify(result), /secret|private/);
  assert.equal(bridge.sentPayloads.length, 0);
});


test("LINE OA send timeout records uncertainty and never retries", async () => {
  const error = new Error("secret transport details");
  error.name = "TimeoutError";
  const bridge = createBridge({ sendError: error });
  const result = await bridge.sendCommand({ command_type: "send_text", text: "private text" });
  assert.equal(result.uncertain, true);
  assert.equal(result.diagnostics.timed_out, true);
  assert.equal(result.diagnostics.error_name, "TimeoutError");
  assert.equal(result.diagnostics.failure_kind, "transport_failure");
  assert.equal(result.diagnostics.native_attempted, true);
  assert.equal(bridge.sentPayloads.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /secret|private/);
});

test("LINE OA account resolution failure returns diagnostics instead of an unhandled rejection", async () => {
  const bridge = createBridge({ basicId: "", accountError: new TypeError("secret account request") });
  const result = await bridge.sendCommand({ command_type: "send_text", browser_provider_account_id: "@otheroa", text: "private text" });
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics.operation, "initialize");
  assert.equal(result.diagnostics.failure_kind, "pre_dispatch_failure");

  assert.equal(result.diagnostics.native_attempted, false);
  assert.equal(bridge.sentPayloads.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /secret|private/);
});


test("LINE OA detection failures publish safe initialization diagnostics", async () => {
  const bridge = createBridge({ accountError: new TypeError("private account token") });
  const result = await bridge.detect();
  assert.equal(result.type, "account_detection_failed");
  assert.equal(result.diagnostics.operation, "initialize");
  assert.equal(result.diagnostics.error_name, "TypeError");
  assert.doesNotMatch(JSON.stringify(result), /private|token/);
});

test("LINE OA recovery failures publish safe recovery diagnostics", async () => {
  const bridge = createBridge({ chatError: new TypeError("private chat token") });
  const result = await bridge.sync();
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics.operation, "recovery");
  assert.equal(result.diagnostics.error_name, "TypeError");
  assert.doesNotMatch(JSON.stringify(result), /private|token/);
});

test("LINE OA confirmation errors do not report the successful send HTTP status", async () => {
  const bridge = createBridge({ confirmError: new TypeError("private history token") });
  const result = await bridge.sendCommand({ command_type: "send_text", text: "private text" });
  assert.equal(result.diagnostics.operation, "confirm");
  assert.equal(result.diagnostics.http_status, undefined);
  assert.equal(result.diagnostics.response_format, undefined);
  assert.equal(result.diagnostics.delivery_uncertain, true);
  assert.equal(bridge.sentPayloads.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /private|token/);
});


async function settleBridge() {
  for (let index = 0; index < 12; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

function startAccount(bridge, account, requestId = `sync-${account}`) {
  bridge.dispatch({ type: "sync_v3", request_id: requestId, provider_account_id: account, bot_id: "bot-1" });
}

function lastPollingStatus(bridge) {
  return plain(bridge.posts.filter((post) => post.type === "provider_status").at(-1));
}


test("transient LINE inbound poll failure retains verified send account but not fresh inbound evidence", async () => {
  let fail = false;
  const bridge = createBridge({ chatCount: 0, beforeChatRequest: () => { if (fail) throw new TypeError("network unavailable"); } });
  try {
    await bridge.sync();
    const successfulAt = lastPollingStatus(bridge).last_successful_poll_at_by_account["@exampleoa"];
    assert.ok(successfulAt);
    fail = true;
    bridge.tick();
    await settleBridge();
    const status = lastPollingStatus(bridge);
    assert.equal(status.account_access_verified, true);
    assert.equal(status.provider_check_outcome, "passed");
    assert.equal(status.last_successful_poll_at_by_account["@exampleoa"], successfulAt);
    assert.ok(bridge.posts.some(post => post.type === "recovery_complete" && post.ok === false));
  } finally { bridge.dispose(); }
});

test("LINE OA restores and continuously polls three accounts from one tab", async () => {
  const bridge = createBridge({ availableAccounts: ["@first", "@second", "@third"].map((basicSearchId) => ({ basicSearchId, botId: "bot-1" })), chatCount: 0 });
  for (const account of ["@first", "@second", "@third"]) startAccount(bridge, account);
  await settleBridge();
  assert.deepEqual(lastPollingStatus(bridge).provider_polling_account_ids, ["@first", "@second", "@third"]);
  const successes = lastPollingStatus(bridge).last_successful_poll_at_by_account;
  for (const account of ["@first", "@second", "@third"]) assert.ok(Date.parse(successes[account]) > 0);
  assert.equal(successes["@unpolled"], undefined, "one OA cannot inherit another OA poll success");
  assert.equal(bridge.posts.filter((post) => post.type === "recovery_complete" && post.ok).length, 3);
  assert.equal(bridge.intervalCount, 1);
  bridge.tick();
  await settleBridge();
  const periodic = bridge.posts.filter((post) => post.type === "recovery_complete" && post.request_id.startsWith("poll:"));
  assert.deepEqual(periodic.map((post) => post.provider_account_id), ["@first", "@second", "@third"]);
  for (const poll of periodic) {
    assert.ok(bridge.posts.some(post => post.type === "provider_status"
      && post.provider_polling_request_id === poll.request_id
      && post.provider_polling_account_id === poll.provider_account_id));
  }
  assert.equal(lastPollingStatus(bridge).provider_polling_request_id, null);
  assert.equal(lastPollingStatus(bridge).provider_polling_account_id, null);
  bridge.dispose();
});

test("a failed manual sync defers its queued poll without blocking the next account", async () => {
  const availableAccounts = ["@first", "@second", "@third"].map(basicSearchId => ({ basicSearchId, botId: "bot-1" }));
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  let pause = false;
  const bridge = createBridge({ availableAccounts, chatCount: 0, beforeChatRequest: async () => {
    if (pause) await blocked;
  } });
  try {
    bridge.setClock(5000);
    for (const account of availableAccounts) startAccount(bridge, account.basicSearchId);
    await settleBridge();
    const before = bridge.posts.length;
    const checkpoints = () => bridge.posts.slice(before).filter(p => p.type === "recovery_checkpoint");
    pause = true;
    bridge.tick();
    await settleBridge();
    startAccount(bridge, "@second", "manual");
    bridge.setCheckpointError("unavailable");
    release();
    await settleBridge();
    assert.ok(bridge.posts.some(p => p.type === "recovery_complete" && p.request_id === "manual" && !p.ok));
    assert.deepEqual(checkpoints().map(p => p.provider_account_id), ["@first", "@second", "@third"]);
    bridge.setCheckpointError(null);
    bridge.advanceClock(10000);
    bridge.tick();
    await settleBridge();
    assert.ok(checkpoints().some(p => p.provider_account_id === "@second" && p.request_id.startsWith("poll:")));
  } finally { release(); bridge.dispose(); }
});

test("LINE OA scoped cancellation preserves other active and queued account polling", async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let blockNext = true;
  const bridge = createBridge({ availableAccounts: ["@first", "@second", "@third"].map((basicSearchId) => ({ basicSearchId, botId: "bot-1" })), chatCount: 0, beforeChatRequest: async () => { if (blockNext) { blockNext = false; await blocked; } } });
  startAccount(bridge, "@first");
  startAccount(bridge, "@second");
  startAccount(bridge, "@third");
  await settleBridge();
  bridge.dispatch({ type: "cancel_sync_v3", provider_account_id: "@second", request_id: "sync-@second" });
  assert.deepEqual(lastPollingStatus(bridge).provider_polling_account_ids, ["@first", "@third"]);
  bridge.dispatch({ type: "cancel_sync_v3", request_id: "sync-@first" });
  await settleBridge();
  assert.deepEqual(lastPollingStatus(bridge).provider_polling_account_ids, ["@third"]);
  assert.ok(bridge.posts.some((post) => post.type === "recovery_complete" && post.provider_account_id === "@third" && post.ok));
  release();
  await settleBridge();
  assert.equal(bridge.posts.some((post) => post.type === "recovery_complete" && ["@first", "@second"].includes(post.provider_account_id)), false);
  bridge.tick();
  await settleBridge();
  assert.ok(bridge.posts.some((post) => post.type === "recovery_complete" && post.request_id.startsWith("poll:") && post.provider_account_id === "@third"));
  bridge.dispose();
});

test("LINE OA stale cancellation cannot stop a replacement request or completed account polling", async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let blockNext = true;
  const bridge = createBridge({ availableAccounts: ["@first", "@second", "@third"].map((basicSearchId) => ({ basicSearchId, botId: "bot-1" })), chatCount: 0, beforeChatRequest: async () => { if (blockNext) { blockNext = false; await blocked; } } });
  startAccount(bridge, "@first", "old");
  await settleBridge();
  bridge.dispatch({ type: "cancel_sync_v3", provider_account_id: "@first", request_id: "old" });
  startAccount(bridge, "@first", "replacement");
  bridge.dispatch({ type: "cancel_sync_v3", provider_account_id: "@first", request_id: "old" });
  bridge.dispatch({ type: "cancel_sync_v3", request_id: "unknown" });
  await settleBridge();
  assert.ok(bridge.posts.some((post) => post.type === "recovery_complete" && post.request_id === "replacement" && post.ok));
  bridge.dispatch({ type: "cancel_sync_v3", provider_account_id: "@first", request_id: "replacement" });
  assert.deepEqual(lastPollingStatus(bridge).provider_polling_account_ids, ["@first"]);
  assert.equal(bridge.intervalCount, 1);
  release();
  await settleBridge();
  assert.equal(bridge.posts.some((post) => post.type === "recovery_complete" && post.request_id === "old"), false);
  bridge.dispose();
});

test("LINE OA global stop clears every polling registration and reports inactive", async () => {
  const bridge = createBridge({ availableAccounts: ["@first", "@second", "@third"].map((basicSearchId) => ({ basicSearchId, botId: "bot-1" })), chatCount: 0 });
  for (const account of ["@first", "@second", "@third"]) startAccount(bridge, account);
  await settleBridge();
  bridge.dispatch({ type: "cancel_sync_v3" });
  assert.equal(lastPollingStatus(bridge).provider_polling_active, false);
  assert.deepEqual(lastPollingStatus(bridge).provider_polling_account_ids, []);
  assert.equal(bridge.intervalCount, 0);
  const count = bridge.requests.length;
  bridge.tick();
  await settleBridge();
  assert.equal(bridge.requests.length, count);
  bridge.dispose();
});


test("LINE OA stalled recovery emits no synthetic activity and scoped cancellation releases the next account", async () => {
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  let blockNext = true;
  const bridge = createBridge({ availableAccounts: ["@first", "@second", "@third"].map((basicSearchId) => ({ basicSearchId, botId: "bot-1" })), chatCount: 0, beforeChatRequest: async () => { if (blockNext) { blockNext = false; await blocked; } } });
  startAccount(bridge, "@first", "active");
  startAccount(bridge, "@second", "queued");
  startAccount(bridge, "@third", "poll:periodic");
  await settleBridge();
  assert.deepEqual(bridge.posts.filter((post) => post.type === "recovery_phase").map((post) => [post.request_id, post.phase]), [
    ["active", "loading_conversations"], ["queued", "waiting_recovery"], ["active", "loading_conversations"],
  ]);
  const before = bridge.posts.length;
  for (let tick = 0; tick < 5; tick += 1) bridge.tick();
  assert.equal(bridge.posts.slice(before).some((post) => ["recovery_activity", "recovery_phase"].includes(post.type)), false);
  // The content/background idle deadline sends this scoped cancellation.
  bridge.dispatch({ type: "cancel_sync_v3", request_id: "active", provider_account_id: "@first" });
  await settleBridge();
  assert.ok(bridge.posts.some((post) => post.type === "recovery_phase" && post.request_id === "queued" && post.phase === "loading_conversations"));
  assert.ok(bridge.posts.some((post) => post.type === "recovery_complete" && post.request_id === "queued" && post.ok));
  assert.ok(bridge.posts.some((post) => post.type === "recovery_complete" && post.request_id === "poll:periodic" && post.ok));
  assert.deepEqual(lastPollingStatus(bridge).provider_polling_account_ids, ["@second", "@third"]);
  release();
  await settleBridge();
  assert.equal(bridge.posts.some((post) => post.type === "recovery_complete" && post.request_id === "active"), false);
  bridge.dispose();
});


test("a failed checkpoint only backs off the affected LINE account", async () => {
  const availableAccounts = ["@first", "@second"].map(basicSearchId => ({ basicSearchId, botId: "bot-1" }));
  const bridge = createBridge({ availableAccounts, chatCount: 0, checkpointError: "unavailable" });
  try {
    bridge.setClock(5000);
    startAccount(bridge, "@first");
    await settleBridge();
    bridge.setCheckpointError(null);
    startAccount(bridge, "@second");
    await settleBridge();
    const before = bridge.posts.length;
    bridge.tick();
    await settleBridge();
    assert.deepEqual(bridge.posts.slice(before).filter(p => p.type === "recovery_checkpoint")
      .map(p => p.provider_account_id), ["@second"]);
  } finally { bridge.dispose(); }
});

test("LINE access refresh removes revoked polling but preserves another account", async () => {
  const accounts = ["@first", "@second"].map((basicSearchId) => ({ basicSearchId, botId: "bot-1" }));
  const bridge = createBridge({ availableAccounts: accounts, chatCount: 0 });
  startAccount(bridge, "@first");
  startAccount(bridge, "@second");
  await settleBridge();
  bridge.setAccounts([accounts[0]]);
  await bridge.detect();
  assert.deepEqual(lastPollingStatus(bridge).accessible_account_ids, ["@first"]);
  assert.deepEqual(lastPollingStatus(bridge).provider_polling_account_ids, ["@first"]);
  bridge.tick();
  await settleBridge();
  assert.ok(bridge.posts.some((post) => post.type === "recovery_complete" && post.request_id.startsWith("poll:") && post.provider_account_id === "@first" && post.ok));
  bridge.dispose();
});

test("LINE account-list failure marks access unknown without revoking known accounts", async () => {
  const bridge = createBridge({ chatCount: 0 });
  await bridge.sync();
  bridge.setAccountError(new Error("network unavailable"));
  await bridge.detect();
  assert.equal(lastPollingStatus(bridge).account_access_verified, false);
  assert.deepEqual(lastPollingStatus(bridge).accessible_account_ids, ["@exampleoa"]);
  assert.deepEqual(lastPollingStatus(bridge).provider_polling_account_ids, ["@exampleoa"]);
  bridge.setAccountError(null);
  bridge.setAccounts([]);
  await bridge.detect();
  assert.equal(lastPollingStatus(bridge).account_access_verified, true);
  assert.deepEqual(lastPollingStatus(bridge).accessible_account_ids, []);
  assert.deepEqual(lastPollingStatus(bridge).provider_polling_account_ids, []);
  bridge.dispose();
});

test("LINE sync failure does not revoke access or block a second accessible account", async () => {
  let requests = 0;
  const bridge = createBridge({
    availableAccounts: ["@first", "@second"].map((basicSearchId) => ({ basicSearchId, botId: "bot-1" })),
    chatCount: 0,
    beforeChatRequest: () => { if (++requests === 1) throw new Error("temporary failure"); },
  });
  startAccount(bridge, "@first");
  startAccount(bridge, "@second");
  await settleBridge();
  assert.equal(bridge.posts.find((post) => post.type === "recovery_complete" && post.provider_account_id === "@first").ok, false);
  assert.equal(bridge.posts.find((post) => post.type === "recovery_complete" && post.provider_account_id === "@second").ok, true);
  assert.deepEqual(lastPollingStatus(bridge).accessible_account_ids, ["@first", "@second"]);
  assert.equal(lastPollingStatus(bridge).account_access_verified, true);
  bridge.dispose();
});


test("LINE queued deadlines renew only while the active account makes real progress", async () => {
  let releaseFirst;
  let releaseSecond;
  const firstPage = new Promise((resolve) => { releaseFirst = resolve; });
  const secondPage = new Promise((resolve) => { releaseSecond = resolve; });
  let requests = 0;
  const bridge = createBridge({
    availableAccounts: ["@first", "@second"].map((basicSearchId) => ({ basicSearchId, botId: "bot-1" })),
    beforeChatRequest: async () => {
      requests += 1;
      if (requests === 1) await firstPage;
      if (requests === 2) await secondPage;
    },
  });
  bridge.durableCheckpoints.set("@first", { watermark: new Date(900).toISOString() });
  startAccount(bridge, "@first", "active");
  startAccount(bridge, "@second", "queued");
  await settleBridge();
  bridge.posts.length = 0;
  releaseFirst();
  await settleBridge();
  assert.ok(bridge.posts.some((post) => post.type === "recovery_phase" && post.provider_account_id === "@first" && post.phase === "fetching_messages"));
  assert.ok(bridge.posts.some((post) => post.type === "recovery_activity" && post.request_id === "queued"));
  assert.equal(bridge.posts.some((post) => post.type === "recovery_activity" && post.request_id === "active"), false);
  const before = bridge.posts.length;
  for (let tick = 0; tick < 5; tick += 1) bridge.tick();
  assert.equal(bridge.posts.slice(before).some((post) => post.type === "recovery_activity"), false);
  releaseSecond();
  await settleBridge();
  assert.ok(bridge.posts.some((post) => post.type === "recovery_complete" && post.request_id === "active" && post.ok));
  assert.ok(bridge.posts.some((post) => post.type === "recovery_complete" && post.request_id === "queued" && post.ok));
  bridge.dispose();
});


test("LINE OA interrupted newest-first recovery retains the boundary for older pages", async () => {
  let failOlder = true;
  const bridge = createBridge({ chatCount: 1,
    messagePages: { first: { list: [{ id: "newer", timestamp: 3000 }], backward: "older" }, older: { list: [{ id: "older", timestamp: 2000 }] } },
    beforeMessageRequest(url) { if (failOlder && url.searchParams.get("backward") === "older") throw new Error("Temporary provider failure"); },
  });
  try {
    const checkpoint = { watermark: "1970-01-01T00:00:01.000Z" };
    const failed = await bridge.sync({ requestId: "failed-scan", checkpoint });
    assert.equal(failed.ok, false);
    assert.equal(bridge.posts.some(post => post.type === "recovery_cursor"), false);
    failOlder = false;
    const recovered = await bridge.sync({ requestId: "retry-scan", checkpoint });
    assert.equal(recovered.ok, true);
    const messages = bridge.posts.filter(post => post.type === "recovery_batch" && post.request_id.startsWith("retry-scan:"))
      .flatMap(post => post.body.conversations.flatMap(chat => chat.messages));
    assert.deepEqual(messages.map(message => message.id), ["newer", "older"]);
    const saved = bridge.posts.find(post => post.type === "recovery_cursor");
    assert.equal(saved.cursor.message_id, "newer");
  } finally { bridge.dispose(); }
});

test("LINE OA successful recovery watermark is the scan start boundary", async () => {
  const bridge = createBridge({ chatCount: 1 });
  try {
    const complete = await bridge.sync({ now: 5000 });
    assert.equal(complete.watermark, new Date(5000).toISOString());
  } finally { bridge.dispose(); }
});

test("LINE OA durable conversation cursor bounds message history without hiding same-time IDs", async () => {
  const bridge = createBridge({ chatCount: 1, messagePages: {
    first: { list: [{ id: "same-time-new-id", timestamp: 3000 }, { id: "older", timestamp: 2000 }] },
  } });
  try {
    await bridge.sync({ checkpoint: { watermark: new Date(1000).toISOString(), conversations: { "chat-1": { event_timestamp: new Date(3000).toISOString(), message_id: "same-time-old-id" } } } });
    const batch = bridge.posts.find(post => post.type === "recovery_batch");
    assert.deepEqual(batch.body.conversations[0].messages.map(message => message.id), ["same-time-new-id"]);
  } finally { bridge.dispose(); }
});


test("LINE OA warm recovery and a fresh bridge cover the same checkpoint range", async () => {
  const checkpoint = { watermark: new Date(900).toISOString() };
  const warm = createBridge({ chatCount: 3 });
  const cold = createBridge({ chatCount: 3 });
  try {
    await warm.sync({ requestId: "warm-up", checkpoint });
    const beforeRequests = warm.requests.length;
    await warm.sync({ requestId: "warm-again", checkpoint });
    await cold.sync({ requestId: "cold", checkpoint });
    const ids = (bridge, requestId) => bridge.posts.filter(post => post.type === "recovery_batch" && post.request_id.startsWith(`${requestId}:`))
      .flatMap(post => post.body.conversations.flatMap(chat => chat.messages.map(message => message.id)));
    assert.deepEqual(ids(warm, "warm-again"), ids(cold, "cold"));
    const messageRequests = requests => requests.filter(url => url.pathname.includes("/messages")).length;
    assert.equal(messageRequests(warm.requests.slice(beforeRequests)), messageRequests(cold.requests));
  } finally { warm.dispose(); cold.dispose(); }
});


for (const [name, options] of [
  ["invalid messages", { messagePages: { first: { unexpected: true } } }],
  ["invalid conversations", { chatPages: { first: { unexpected: true } } }],
  ["repeated message cursor", { messagePages: { first: { list: [{ id: "first", timestamp: 3000 }], backward: "repeat" }, repeat: { list: [{ id: "second", timestamp: 2000 }], backward: "repeat" } } }],
  ["repeated conversation cursor", { chatPages: { first: { list: [], next: "repeat" }, repeat: { list: [], next: "repeat" } } }],
]) {
  test(`LINE OA ${name} cannot complete recovery or advance its watermark`, async () => {
    const bridge = createBridge({ chatCount: 1, ...options });
    try {
      const complete = await bridge.sync({ checkpoint: { watermark: new Date(1000).toISOString() } });
      assert.equal(complete.ok, false);
      assert.equal(complete.watermark, undefined);
      if (name.includes("message")) assert.equal(bridge.posts.some(post => post.type === "recovery_cursor"), false);
    } finally { bridge.dispose(); }
  });
}

for (const [name, error, expected] of [
  ["network error", new TypeError("network unavailable"), "unknown"],
  ["timeout", Object.assign(new Error("request aborted"), { name: "AbortError" }), "unknown"],
  ["server error", Object.assign(new Error("server unavailable"), { providerDiagnostics: { http_status: 503 } }), "unknown"],
  ["unauthorized", Object.assign(new Error("unauthorized"), { providerDiagnostics: { http_status: 401 } }), "failed"],
  ["forbidden", Object.assign(new Error("forbidden"), { providerDiagnostics: { http_status: 403 } }), "failed"],
]) {
  test(`LINE OA account ${name} reports ${expected} without verified access`, async () => {
    const bridge = createBridge({ chatCount: 0 });
    try {
      await bridge.sync();
      assert.equal(lastPollingStatus(bridge).provider_check_outcome, "passed");
      bridge.setAccountError(error);
      const result = await bridge.detect();
      const status = lastPollingStatus(bridge);
      assert.equal(result.type, "account_detection_failed");
      assert.equal(result.provider_check_outcome, expected);
      assert.equal(status.provider_check_outcome, expected);
      assert.equal(status.account_access_verified, false);
      if (expected === "failed") assert.deepEqual(status.accessible_account_ids, []);
    } finally { bridge.dispose(); }
  });
}

test("LINE OA malformed account list is uncertainty and a valid response restores passed", async () => {
  const bridge = createBridge({ chatCount: 0 });
  try {
    await bridge.sync();
    bridge.setAccounts({ unexpected: true });
    const failed = await bridge.detect();
    assert.equal(failed.provider_check_outcome, "unknown");
    assert.equal(lastPollingStatus(bridge).account_access_verified, false);
    bridge.setAccounts([{ botId: "bot-1", basicSearchId: "@exampleoa" }]);
    await bridge.detect();
    assert.equal(lastPollingStatus(bridge).provider_check_outcome, "passed");
    assert.equal(lastPollingStatus(bridge).account_access_verified, true);
  } finally { bridge.dispose(); }
});

test("LINE OA polling unauthorized session remains failed through subsequent unknown checks", async () => {
  const error = Object.assign(new Error("session expired"), { providerDiagnostics: { http_status: 401 } });
  const bridge = createBridge({ chatError: error });
  try {
    const result = await bridge.sync();
    assert.equal(result.ok, false);
    assert.equal(lastPollingStatus(bridge).provider_check_outcome, "failed");
    assert.equal(lastPollingStatus(bridge).account_access_verified, false);
    bridge.setAccountError(new TypeError("network unavailable"));
    const unknown = await bridge.detect();
    assert.equal(unknown.provider_check_outcome, "failed");
    assert.equal(lastPollingStatus(bridge).provider_check_outcome, "failed");
    bridge.setAccountError(null);
    await bridge.detect();
    assert.equal(lastPollingStatus(bridge).provider_check_outcome, "passed");
  } finally { bridge.dispose(); }
});


test("LINE OA late account success cannot overwrite a newer authorization failure", async () => {
  let block = false;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const bridge = createBridge({ chatCount: 0, sendStatus: 401,
    beforeAccountRequest: async () => { if (block) await gate; },
  });
  try {
    await bridge.sync();
    block = true;
    const detection = bridge.detect();
    await settleBridge();
    await bridge.captureManualSend({ type: "text", text: "Fixture", sendId: "fixture-send" });
    assert.equal(lastPollingStatus(bridge).provider_check_outcome, "failed");
    release();
    const stale = await detection;
    assert.equal(stale.type, "account_detection_failed");
    assert.equal(stale.provider_check_outcome, "failed");
    assert.equal(lastPollingStatus(bridge).account_access_verified, false);
    block = false;
    await bridge.detect();
    assert.equal(lastPollingStatus(bridge).provider_check_outcome, "passed");
  } finally { release(); bridge.dispose(); }
});

test("LINE OA send forbidden response pauses only that account", async () => {
  const bridge = createBridge({ sendStatus: 403 });
  try {
    const result = await bridge.sendCommand({ command_type: "send_text", text: "Fixture reply" });
    assert.equal(result.ok, false);
    assert.equal(lastPollingStatus(bridge).provider_check_outcome, "passed");
    assert.deepEqual(lastPollingStatus(bridge).access_denied_account_ids, ["@exampleoa"]);
    assert.equal(lastPollingStatus(bridge).account_access_verified, true);
  } finally { bridge.dispose(); }
});


for (const staleOutcome of ["success", "authorization failure"]) {
  test(`LINE reset fences an old account ${staleOutcome} without clearing its replacement probe`, async () => {
    let probes = 0;
    let releaseOld;
    let releaseNew;
    const oldGate = new Promise(resolve => { releaseOld = resolve; });
    const newGate = new Promise(resolve => { releaseNew = resolve; });
    const bridge = createBridge({ chatCount: 0,
      beforeAccountRequest: async () => {
        const current = ++probes;
        if (current === 1) {
          await oldGate;
          if (staleOutcome === "authorization failure") return { ok: false, status: 401, json: async () => ({ code: "UNAUTHORIZED" }) };
        } else if (current === 2) await newGate;
      },
    });
    try {
      bridge.dispatch({ type: "detect_account_v3", request_id: "old-check" });
      await settleBridge();
      assert.equal(probes, 1);
      assert.equal(bridge.resetRecovery("Fresh manual sync"), false);
      assert.equal(lastPollingStatus(bridge).account_access_verified, false);
      assert.equal(lastPollingStatus(bridge).last_provider_check_at, null);
      bridge.dispatch({ type: "detect_account_v3", request_id: "new-check" });
      await settleBridge();
      assert.equal(probes, 2);
      releaseOld();
      await settleBridge();
      assert.equal(bridge.posts.find(post => post.request_id === "old-check")?.type, "account_detection_failed");
      assert.equal(lastPollingStatus(bridge).provider_check_outcome, "unknown");
      assert.equal(lastPollingStatus(bridge).last_provider_check_at, null);
      bridge.dispatch({ type: "detect_account_v3", request_id: "shared-new-check" });
      await settleBridge();
      assert.equal(probes, 2, "old finally must not clear the replacement in-flight probe");
      releaseNew();
      await settleBridge();
      assert.equal(bridge.posts.find(post => post.request_id === "new-check")?.type, "accounts_detected");
      assert.equal(bridge.posts.find(post => post.request_id === "shared-new-check")?.type, "accounts_detected");
      assert.equal(lastPollingStatus(bridge).provider_check_outcome, "passed");
    } finally { releaseOld(); releaseNew(); bridge.dispose(); }
  });
}

test("LINE reset stops recovery bookkeeping and preserves explicit-send profiles without replay", async () => {
  const bridge = createBridge({ chatCount: 0 });
  try {
    await bridge.sync();
    await bridge.captureManualSend({ type: "text", text: "Fixture manual message", sendId: "fixture-manual-send" });
    const before = bridge.sentPayloads.length;
    assert.equal(bridge.resetRecovery("Fresh manual sync"), true);
    assert.equal(bridge.intervalCount, 0);
    assert.equal(lastPollingStatus(bridge).account_access_verified, false);
    assert.deepEqual(lastPollingStatus(bridge).accessible_account_ids, []);
    assert.equal(bridge.resetRecovery("Already clean"), false);
    bridge.tick();
    await settleBridge();
    assert.equal(bridge.sentPayloads.length, before);
    const accountRequests = bridge.requests.filter(url => url.pathname === "/api/v1/bots").length;
    await bridge.detect();
    const result = await bridge.sendCommand({ command_type: "send_text", text: "Fixture explicit reply" });
    assert.equal(result.ok, true);
    assert.equal(bridge.sentPayloads.length, before + 1);
    assert.equal(bridge.sentPayloads.at(-1).headers["x-oa-chat-client-version"], "observed-version");
    assert.equal(bridge.requests.filter(url => url.pathname === "/api/v1/bots").length, accountRequests + 1);
  } finally { bridge.dispose(); }
});


test("LINE reset ignores a stale polling 401 after a fresh account check passes", async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  let messageRequests = 0;
  const bridge = createBridge({ chatCount: 1,
    beforeMessageRequest: async () => {
      messageRequests++;
      await pending;
      return { ok: false, status: 401, json: async () => ({ code: "UNAUTHORIZED" }) };
    },
  });
  try {
    bridge.dispatch({ type: "sync_v3", request_id: "old-poll", provider_account_id: "@exampleoa", bot_id: "bot-1", checkpoint: { watermark: new Date(900).toISOString() } });
    await settleBridge();
    assert.equal(messageRequests, 1);
    assert.equal(bridge.resetRecovery("Manual recovery restarted"), true);
    await bridge.detect();
    assert.equal(lastPollingStatus(bridge).provider_check_outcome, "passed");
    assert.equal(lastPollingStatus(bridge).account_access_verified, true);
    const statusPosts = bridge.posts.filter(post => post.type === "provider_status").length;
    release();
    await settleBridge();
    assert.equal(lastPollingStatus(bridge).provider_check_outcome, "passed");
    assert.equal(lastPollingStatus(bridge).account_access_verified, true);
    assert.equal(bridge.posts.filter(post => post.type === "provider_status").length, statusPosts);
    assert.equal(bridge.posts.some(post => post.type === "recovery_complete" && post.request_id === "old-poll"), false);
    assert.equal(bridge.sentPayloads.length, 0);
  } finally { release(); bridge.dispose(); }
});


test("LINE manual recovery reports real list-page progress while requests are pending", async () => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  let first = true;
  const bridge = createBridge({ beforeChatRequest: async () => { if (first) { first = false; await blocked; } } });
  try {
    bridge.durableCheckpoints.set("@exampleoa", { watermark: new Date(900).toISOString() });
    startAccount(bridge, "@exampleoa", "visible-progress");
    await settleBridge();
    const pending = bridge.posts.filter(post => post.type === "recovery_phase" && post.request_id === "visible-progress");
    assert.equal(pending.at(-1).phase, "loading_conversations");
    assert.equal(pending.at(-1).conversation_pages, 0);
    assert.equal(pending.some(post => post.phase === "fetching_messages"), false);
    const count = pending.length;
    bridge.tick();
    await settleBridge();
    assert.equal(bridge.posts.filter(post => post.type === "recovery_phase" && post.request_id === "visible-progress").length, count);
    release();
    await settleBridge();
    const phases = bridge.posts.filter(post => post.type === "recovery_phase" && post.request_id === "visible-progress");
    assert.deepEqual(phases.filter(post => post.phase === "checking_conversations").map(post => post.conversation_pages), [1, 2]);
    assert.ok(phases.some(post => post.phase === "fetching_messages" && post.conversation_id === "chat-1"));
    assert.equal(phases.at(-1).phase, "conversation_complete");
    assert.equal(phases.at(-1).completed_conversations, 2);
  } finally { release(); bridge.dispose(); }
});

test("LINE manual recovery waits for active work and then runs before queued routine polls", async () => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  let blockNext = false;
  const bridge = createBridge({ chatCount: 0,
    availableAccounts: ["@first", "@second", "@third"].map(basicSearchId => ({ basicSearchId, botId: "bot-1" })),
    beforeChatRequest: async () => { if (blockNext) { blockNext = false; await blocked; } },
  });
  try {
    for (const account of ["@first", "@second", "@third"]) startAccount(bridge, account);
    await settleBridge();
    const before = bridge.posts.length;
    blockNext = true;
    bridge.tick();
    await settleBridge();
    startAccount(bridge, "@third", "manual-priority");
    await settleBridge();
    assert.equal(bridge.posts.slice(before).some(post => post.type === "recovery_complete"), false);
    assert.ok(bridge.posts.slice(before).some(post => post.request_id === "manual-priority" && post.phase === "waiting_recovery"));
    release();
    await settleBridge();
    const completed = bridge.posts.slice(before).filter(post => post.type === "recovery_complete");
    assert.deepEqual(completed.map(post => [post.provider_account_id, post.request_id.startsWith("poll:") ? "routine" : post.request_id]),
      [["@first", "routine"], ["@third", "manual-priority"], ["@second", "routine"], ["@third", "routine"]]);
    assert.ok(completed.every(post => post.ok));
  } finally { release(); bridge.dispose(); }
});


test("LINE explicit sync refreshes metadata from its existing account and conversation requests", async () => {
  const bridge = createBridge({ chatCount: 2,
    chatLatestEventTimestamps: { "chat-1": 1000, "chat-2": 1000 },
    chatProfiles: { "chat-1": { userId: "buyer-1", displayName: "Fresh name", pictureUrl: "https://image.test/avatar" } },
  });
  try {
    const complete = await bridge.sync({ refresh_metadata: true, checkpoint: { watermark: new Date(2000).toISOString() } });
    assert.equal(complete.ok, true);
    assert.equal(complete.metadata.ok, true);
    assert.equal(complete.metadata.account.provider_account_id, "@exampleoa");
    assert.equal(complete.metadata.profiles.length, 2);
    assert.equal(complete.metadata.profiles[0].display_name, "Fresh name");
    assert.equal(complete.metadata.partial, false);
    assert.equal(bridge.requests.filter(url => url.pathname === "/api/v1/bots").length, 1);
    assert.equal(bridge.requests.filter(url => url.pathname.includes("/chats") && !url.pathname.includes("/messages")).length, 2);
    assert.equal(bridge.requests.some(url => url.pathname.includes("/messages")), false);
    assert.ok(bridge.requests.filter(url => url.pathname.includes("/chats")).every(url => url.searchParams.get("prioritizePinnedChat") === "false"));
    bridge.tick();
    await settleBridge();
    const routine = bridge.posts.filter(post => post.type === "recovery_complete" && post.request_id.startsWith("poll:"));
    assert.ok(routine.length > 0);
    assert.equal(routine.some(post => post.metadata !== undefined), false);
  } finally { bridge.dispose(); }
});

test("LINE metadata stops at 100 customers while recovery continues to the saved checkpoint", async () => {
  const chatLatestEventTimestamps = Object.fromEntries(Array.from({ length: 125 }, (_, index) => [`chat-${index + 1}`, 1000]));
  const bridge = createBridge({ chatCount: 125, chatLatestEventTimestamps });
  try {
    const complete = await bridge.sync({ refresh_metadata: true, checkpoint: { watermark: new Date(2000).toISOString() } });
    assert.equal(complete.ok, true);
    assert.equal(complete.metadata.profiles.length, 100);
    assert.equal(complete.metadata.partial, true);
    assert.equal(bridge.requests.filter(url => url.pathname.includes("/chats") && !url.pathname.includes("/messages")).length, 125);
    assert.equal(bridge.requests.some(url => url.pathname.includes("/messages")), false);
  } finally { bridge.dispose(); }
});

test("LINE metadata collection deadline does not cancel checkpoint recovery", async () => {
  let pages = 0;
  const bridge = createBridge({ chatCount: 3,
    chatLatestEventTimestamps: { "chat-1": 1000, "chat-2": 1000, "chat-3": 1000 },
    beforeChatRequest() { if (++pages === 2) bridge.advanceClock(31_000); },
  });
  try {
    const complete = await bridge.sync({ refresh_metadata: true, checkpoint: { watermark: new Date(2000).toISOString() } });
    assert.equal(complete.ok, true);
    assert.equal(complete.metadata.ok, true);
    assert.equal(complete.metadata.profiles.length, 1);
    assert.equal(complete.metadata.partial, true);
    assert.equal(pages, 3);
  } finally { bridge.dispose(); }
});

for (const [latest, shouldFetch] of [[2999, false], [3000, true], [undefined, true]]) {
  test(`LINE summary ${latest ?? "unknown"} respects the durable conversation boundary`, async () => {
    const bridge = createBridge({ chatCount: 1, chatLatestEventTimestamps: { "chat-1": latest } });
    try {
      await bridge.sync({ checkpoint: { watermark: new Date(1000).toISOString(), conversations: {
        "chat-1": { event_timestamp: new Date(3000).toISOString(), message_id: "last-known" },
      } } });
      assert.equal(bridge.requests.some(url => url.pathname.includes("/messages")), shouldFetch);
    } finally { bridge.dispose(); }
  });
}


test("LINE combined metadata refresh preserves limited onboarding history", async () => {
  const bridge = createBridge({ chatCount: 11, chat1MessageCount: 30 });
  try {
    const complete = await bridge.sync({ refresh_metadata: true });
    assert.equal(complete.ok, true);
    assert.equal(complete.metadata.profiles.length, 11);
    assert.equal(complete.metadata.partial, false);
    assert.equal(bridge.requests.filter(url => url.pathname.includes("/chats") && !url.pathname.includes("/messages")).length, 11);
    const messages = bridge.posts.filter(post => post.type === "recovery_batch")
      .flatMap(post => post.body.conversations.flatMap(chat => chat.messages));
    assert.equal(messages.filter(message => String(message.id).startsWith("message-")).length, 34);
    assert.equal(bridge.posts.find(post => post.type === "recovery_batch").body.conversations[0].messages.length, 25);
  } finally { bridge.dispose(); }
});


test("LINE metadata can cover 100 summaries without widening onboarding message recovery", async () => {
  const bridge = createBridge({ chatCount: 120 });
  try {
    const complete = await bridge.sync({ refresh_metadata: true });
    assert.equal(complete.ok, true);
    assert.equal(complete.metadata.profiles.length, 100);
    assert.equal(complete.metadata.partial, true);
    const lists = bridge.requests.filter(url => url.pathname.includes("/chats") && !url.pathname.includes("/messages"));
    assert.equal(lists.length, 100);
    const fetchedChats = new Set(bridge.requests.filter(url => url.pathname.includes("/messages")).map(url => url.pathname.split("/").at(-2)));
    assert.equal(fetchedChats.size, 10);
    assert.equal(fetchedChats.has("chat-11"), false);
  } finally { bridge.dispose(); }
});

test("LINE metadata deadline bounds extra onboarding summary pages", async () => {
  let pages = 0;
  const bridge = createBridge({ chatCount: 120,
    beforeChatRequest() { if (++pages === 12) bridge.advanceClock(31_000); },
  });
  try {
    const complete = await bridge.sync({ refresh_metadata: true });
    assert.equal(complete.ok, true);
    assert.equal(complete.metadata.profiles.length, 11);
    assert.equal(complete.metadata.partial, true);
    assert.equal(pages, 12);
    const messageChats = new Set(bridge.requests.filter(url => url.pathname.includes("/messages")).map(url => url.pathname.split("/").at(-2)));
    assert.equal(messageChats.size, 10);
  } finally { bridge.dispose(); }
});

test("LINE metadata-only continuation does not fetch messages beyond a configured history boundary", async () => {
  const chatLatestEventTimestamps = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`chat-${index + 1}`, 1000]));
  const bridge = createBridge({ chatCount: 12, chatLatestEventTimestamps });
  try {
    const complete = await bridge.sync({ refresh_metadata: true,
      checkpoint: { watermark: new Date(3000).toISOString() }, history_days: 35, history_since_ms: 2000,
    });
    assert.equal(complete.ok, true);
    assert.equal(complete.metadata.profiles.length, 12);
    assert.equal(bridge.requests.some(url => url.pathname.includes("/messages")), false);
  } finally { bridge.dispose(); }
});


for (const refreshMetadata of [false, true]) {
  test(`LINE configured history finds newer chats after an older page with metadata ${refreshMetadata}`, async () => {
    const bridge = createBridge({ chatCount: 2,
      chatLatestEventTimestamps: { "chat-1": 1000, "chat-2": 3000 },
    });
    try {
      const complete = await bridge.sync({ refresh_metadata: refreshMetadata,
        checkpoint: { watermark: new Date(4000).toISOString() }, history_days: 35, history_since_ms: 2000,
      });
      assert.equal(complete.ok, true);
      assert.equal(complete.recovered, 1);
      const listRequests = bridge.requests.filter(url => url.pathname.includes("/chats") && !url.pathname.includes("/messages"));
      assert.equal(listRequests.length, 2);
      assert.deepEqual(bridge.requests.filter(url => url.pathname.includes("/messages")).map(url => url.pathname),
        ["/api/v3/bots/bot-1/chats/chat-2/messages"]);
      const messages = bridge.posts.filter(post => post.type === "recovery_batch")
        .flatMap(post => post.body.conversations.flatMap(chat => chat.messages));
      assert.equal(messages.length, 1);
      assert.equal(messages[0].timestamp, 3000);
      assert.ok(bridge.posts.some(post => post.type === "history_window" && post.history_days === 35));
    } finally { bridge.dispose(); }
  });
}

const updateOrderedChat = (id, updatedAt, latestAt = 1000, eventType = "message") => ({
  chatId: `chat-${id}`, ...(updatedAt === undefined ? {} : { updatedAt }),
  latestEvent: { type: eventType, timestamp: latestAt },
});
const conversationListRequests = bridge => bridge.requests.filter(url => url.pathname.includes("/chats") && !url.pathname.includes("/messages"));

test("LINE incremental discovery stops at a fully older updatedAt page, accepting omitted later outgoing-only changes", async () => {
  const bridge = createBridge({ chatPages: {
    first: { list: [updateOrderedChat(1, 6000)], next: "older" },
    older: { list: [updateOrderedChat(2, 4000)], next: "outgoing-only" },
    "outgoing-only": { list: [updateOrderedChat(3, 3000, 9000, "messageSent")] },
  } });
  try {
    const complete = await bridge.sync({ checkpoint: { watermark: new Date(5000).toISOString() }, now: 10000 });
    assert.equal(complete.ok, true);
    assert.equal(conversationListRequests(bridge).length, 2);
    assert.equal(bridge.requests.some(url => url.searchParams.get("next") === "outgoing-only"), false);
    assert.deepEqual(bridge.requests.filter(url => url.pathname.includes("/messages")).map(url => url.pathname),
      ["/api/v3/bots/bot-1/chats/chat-1/messages"]);
    assert.equal(complete.recovered, 0);
  } finally { bridge.dispose(); }
});

test("LINE updatedAt equal to the checkpoint remains eligible for pagination", async () => {
  const bridge = createBridge({ chatPages: {
    first: { list: [updateOrderedChat(1, 5000)], next: "strictly-older" },
    "strictly-older": { list: [updateOrderedChat(2, 4999)], next: "unneeded" },
    unneeded: { list: [updateOrderedChat(3, 4000)] },
  } });
  try {
    const complete = await bridge.sync({ checkpoint: { watermark: new Date(5000).toISOString() } });
    assert.equal(complete.ok, true);
    assert.equal(conversationListRequests(bridge).length, 2);
    assert.equal(conversationListRequests(bridge)[1].searchParams.get("next"), "strictly-older");
  } finally { bridge.dispose(); }
});

for (const [name, first, second] of [
  ["missing timestamp", [updateOrderedChat(1, undefined)], [updateOrderedChat(2, 4000)]],
  ["disorder within a page", [updateOrderedChat(1, 6000), updateOrderedChat(2, 7000)], [updateOrderedChat(3, 4000)]],
  ["disorder across pages", [updateOrderedChat(1, 6000)], [updateOrderedChat(2, 7000)]],
]) {
  test(`LINE ${name} disables the updatedAt shortcut for the rest of the scan`, async () => {
    const bridge = createBridge({ chatPages: {
      first: { list: first, next: "second" }, second: { list: second, next: "third" },
      third: { list: [updateOrderedChat(4, 3000)], next: "last" },
      last: { list: [updateOrderedChat(5, 2000, 9000)] },
    } });
    try {
      const complete = await bridge.sync({ checkpoint: { watermark: new Date(5000).toISOString() } });
      assert.equal(complete.ok, true);
      assert.equal(conversationListRequests(bridge).length, 4);
      assert.ok(bridge.requests.some(url => url.pathname === "/api/v3/bots/bot-1/chats/chat-5/messages"));
    } finally { bridge.dispose(); }
  });
}

test("LINE updatedAt discovery boundary continues metadata collection to 100 summaries", async () => {
  const chatPages = {};
  for (let page = 0; page < 5; page++) {
    chatPages[page === 0 ? "first" : `page-${page + 1}`] = {
      list: Array.from({ length: 25 }, (_, index) => {
        const id = page * 25 + index + 1;
        return updateOrderedChat(id, 4000 - id);
      }),
      ...(page < 4 ? { next: `page-${page + 2}` } : {}),
    };
  }
  const bridge = createBridge({ chatPages });
  try {
    const complete = await bridge.sync({ refresh_metadata: true, checkpoint: { watermark: new Date(5000).toISOString() } });
    assert.equal(complete.ok, true);
    assert.equal(complete.metadata.profiles.length, 100);
    assert.equal(complete.metadata.partial, true);
    assert.equal(conversationListRequests(bridge).length, 4);
    assert.equal(bridge.requests.some(url => url.pathname.includes("/messages")), false);
  } finally { bridge.dispose(); }
});

for (const targeted of [false, true]) {
  test(`LINE updatedAt shortcut preserves ${targeted ? "an explicit later target" : "an explicit history window"}`, async () => {
    const bridge = createBridge({ chatPages: {
      first: { list: [updateOrderedChat(1, 4000, 1000)], next: "second" },
      second: { list: [updateOrderedChat(2, 3000, 1000)], next: "last" },
      last: { list: [updateOrderedChat(3, 2000, 3000)] },
    } });
    try {
      const complete = await bridge.sync({ checkpoint: { watermark: new Date(5000).toISOString() },
        history_days: 35, history_since_ms: 2000,
        ...(targeted ? { history_conversation_ids: ["chat-3"] } : {}),
      });
      assert.equal(complete.ok, true);
      assert.equal(conversationListRequests(bridge).length, 3);
      assert.ok(bridge.requests.some(url => url.pathname === "/api/v3/bots/bot-1/chats/chat-3/messages"));
      assert.equal(complete.recovered, 1);
    } finally { bridge.dispose(); }
  });
}


test("LINE repeated manual metadata sync skips old chats that omit latestEvent", async () => {
  const bridge = createBridge({ chatPages: { first: { list: [
    { chatId: "chat-1", updatedAt: 4000, lastReceivedAt: 3000, lastSentAt: 3500,
      lastTalkedAt: 99000, lastReadAt: 99000, profile: { userId: "customer", displayName: "Customer" } },
    { chatId: "chat-2", updatedAt: 3900, lastReceivedAt: 2000, lastTalkedAt: 99000, lastReadAt: 99000 },
  ] } } });
  try {
    const first = await bridge.sync({ requestId: "manual-old-1", refresh_metadata: true,
      checkpoint: { watermark: new Date(5000).toISOString() }, now: 10000 });
    assert.equal(first.ok, true);
    assert.equal(first.recovered, 0);
    assert.equal(first.metadata.profiles.length, 2);
    const second = await bridge.sync({ requestId: "manual-old-2", refresh_metadata: true,
      checkpoint: { watermark: first.watermark, conversations: {} }, now: 11000 });
    assert.equal(second.ok, true);
    assert.equal(second.recovered, 0);
    assert.equal(second.metadata.profiles.length, 2);
    assert.equal(conversationListRequests(bridge).length, 2);
    assert.equal(bridge.requests.some(url => url.pathname.includes("/messages")), false);
  } finally { bridge.dispose(); }
});

for (const [name, fields, shouldFetch] of [
  ["newer outgoing timestamp", { updatedAt: 3000, lastReceivedAt: 2000, lastSentAt: 9000 }, true],
  ["newer latest event", { updatedAt: 3000, lastReceivedAt: 2000, latestEvent: { timestamp: 9000, type: "messageSent" } }, true],
  ["received timestamp equal to checkpoint", { updatedAt: 3000, lastReceivedAt: 5000 }, true],
  ["updatedAt fallback equal to checkpoint", { updatedAt: 5000 }, true],
  ["all message activity unknown", { lastTalkedAt: 99000, lastReadAt: 99000 }, true],
  ["read and talked timestamps alone advance", { updatedAt: 3000, lastReceivedAt: 2000, lastSentAt: 2500, lastTalkedAt: 99000, lastReadAt: 99000 }, false],
]) {
  test(`LINE activity evidence handles ${name}`, async () => {
    const bridge = createBridge({ chatPages: { first: { list: [{ chatId: "chat-1", ...fields }] } } });
    try {
      const complete = await bridge.sync({ refresh_metadata: true, checkpoint: { watermark: new Date(5000).toISOString() } });
      assert.equal(complete.ok, true);
      assert.equal(bridge.requests.some(url => url.pathname.includes("/messages")), shouldFetch);
    } finally { bridge.dispose(); }
  });
}


test("LINE cold send rejects without waiting for account discovery", async () => {
  const bridge = createBridge();
  try {
    const result = await bridge.sendCommand({ command_type: "send_text", text: "Fixture reply", initialize: false });
    assert.equal(result.ok, false);
    assert.equal(result.dispatch_started, false);
    assert.equal(bridge.requests.length, 0);
  } finally { bridge.dispose(); }
});

test("LINE OA stalled confirmation is aborted within its confirmation budget", async () => {
  let confirmationSignal;
  const bridge = createBridge({ beforeMessageRequest: async (_url, init) => {
    confirmationSignal = init.signal;
    return await new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" })), { once: true });
    });
  } });
  try {
    const result = await bridge.sendCommand({ command_type: "send_text", text: "Fixture reply" });
    assert.equal(confirmationSignal.aborted, true);
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics.operation, "confirm");
    assert.equal(result.diagnostics.delivery_uncertain, true);
    assert.equal(result.diagnostics.timed_out, true);
    assert.equal(bridge.sentPayloads.length, 1);
  } finally {
    bridge.dispose();
  }
});


test("LINE reloads durable progress before routine polls and after a fresh page bridge", async () => {
  const durableCheckpoints = new Map();
  const bridge = createBridge({ chatCount: 1, durableCheckpoints, chatLatestEventTimestamps: { "chat-1": 1100 } });
  try {
    assert.equal((await bridge.sync({ now: 5000 })).ok, true);
    assert.equal(durableCheckpoints.get("@exampleoa").watermark, new Date(5000).toISOString());
    // Another valid owner can advance storage after this page's previous scan.
    durableCheckpoints.set("@exampleoa", { watermark: new Date(6000).toISOString() });
    const before = bridge.requests.length;
    bridge.tick();
    await settleBridge();
    assert.ok(bridge.posts.some(post => post.type === "recovery_checkpoint" && post.request_id.startsWith("poll:")));
    assert.equal(bridge.requests.slice(before).some(url => url.pathname.includes("/messages")), false);
  } finally { bridge.dispose(); }
  const restarted = createBridge({ chatCount: 1, durableCheckpoints, chatLatestEventTimestamps: { "chat-1": 1100 } });
  try {
    assert.equal((await restarted.sync({ requestId: "after-restart", now: Date.now() })).ok, true);
    assert.equal(restarted.requests.some(url => url.pathname.includes("/messages")), false);
    assert.equal(restarted.posts.some(post => post.type === "recovery_bootstrap"), false);
  } finally { restarted.dispose(); }
});

test("LINE recovers more than 250 messages over a three-day gap without initial-sync caps", async () => {
  const pages = {};
  for (let page = 0; page < 4; page++) {
    const count = page === 3 ? 1 : 100;
    pages[page === 0 ? "first" : `page-${page}`] = {
      list: Array.from({ length: count }, (_, index) => ({ id: `gap-${page * 100 + index}`, timestamp: 400000 - page * 100 - index })),
      ...(page < 3 ? { backward: `page-${page + 1}` } : {}),
    };
  }
  const bridge = createBridge({ chatCount: 1, messagePages: pages });
  try {
    const complete = await bridge.sync({ checkpoint: { watermark: new Date(1000).toISOString() }, now: 3 * 86400000 });
    assert.equal(complete.ok, true);
    assert.equal(complete.recovered, 301);
    assert.equal(bridge.posts.filter(post => post.type === "recovery_batch").length, 4);
    assert.equal(bridge.posts.some(post => post.type === "recovery_bootstrap"), false);
  } finally { bridge.dispose(); }
});

test("LINE checkpoint loading failure stops before fetching or creating initial history", async () => {
  const bridge = createBridge({ checkpointError: "storage unavailable" });
  try {
    const complete = await bridge.sync();
    assert.equal(complete.ok, false);
    assert.equal(bridge.requests.length, 0);
    assert.equal(bridge.posts.some(post => ["recovery_batch", "recovery_bootstrap", "recovery_scan_complete"].includes(post.type)), false);
  } finally { bridge.dispose(); }
});

test("LINE completion failure keeps the account watermark while preserving completed chat progress", async () => {
  const bridge = createBridge({ chatCount: 1, completionError: "storage unavailable" });
  try {
    const complete = await bridge.sync({ checkpoint: { watermark: new Date(900).toISOString() } });
    assert.equal(complete.ok, false);
    const saved = bridge.durableCheckpoints.get("@exampleoa");
    assert.equal(saved.watermark, new Date(900).toISOString());
    assert.equal(saved.conversations["chat-1"].message_id, "message-2");
  } finally { bridge.dispose(); }
});

test("LINE cancelled recovery reloads completed chats and retries unfinished history", async () => {
  let cancelSecond = true;
  let bridge;
  bridge = createBridge({ chatLatestEventTimestamps: { "chat-1": 1100 }, beforeMessageRequest(url) {
    if (cancelSecond && url.pathname.includes("/chat-2/")) {
      cancelSecond = false;
      bridge.dispatch({ type: "cancel_sync_v3", provider_account_id: "@exampleoa", request_id: "cancelled" });
    }
  } });
  try {
    bridge.durableCheckpoints.set("@exampleoa", { watermark: new Date(900).toISOString() });
    startAccount(bridge, "@exampleoa", "cancelled");
    await settleBridge();
    const saved = bridge.durableCheckpoints.get("@exampleoa");
    assert.equal(saved.watermark, new Date(900).toISOString());
    assert.equal(saved.conversations["chat-1"].message_id, "message-2");
    assert.equal(saved.conversations["chat-2"], undefined);
    const complete = await bridge.sync({ requestId: "resumed" });
    assert.equal(complete.ok, true);
    const messages = bridge.posts.filter(post => post.type === "recovery_batch" && post.request_id.startsWith("resumed:"))
      .flatMap(post => post.body.conversations.flatMap(chat => chat.messages));
    assert.equal(messages.some(message => message.id === "message-1"), false, "completed older history is not reread");
    assert.equal(messages.some(message => message.id === "message-3"), true, "unfinished chat is recovered");
  } finally { bridge.dispose(); }
});

test("LINE initial retry retains its selected chats and original time boundary", async () => {
  let failSecond = true;
  const chatPages = { first: { list: [{ chatId: "chat-1" }, { chatId: "chat-2" }] } };
  const bridge = createBridge({ chatPages, beforeMessageRequest(url) {
    if (failSecond && url.pathname.includes("/chat-2/")) throw new Error("temporary failure");
  } });
  try {
    assert.equal((await bridge.sync({ requestId: "initial-failed", now: 100000 })).ok, false);
    const frozen = plain(bridge.durableCheckpoints.get("@exampleoa").bootstrap);
    assert.deepEqual(frozen.conversations.map(chat => chat.id), ["chat-1", "chat-2"]);
    assert.equal(frozen.started_at, new Date(100000).toISOString());
    chatPages.first.list = [{ chatId: "chat-3" }, { chatId: "chat-1" }, { chatId: "chat-2" }];
    failSecond = false;
    const complete = await bridge.sync({ requestId: "initial-retry", now: 200000 });
    assert.equal(complete.ok, true);
    assert.equal(complete.watermark, frozen.started_at);
    const resumedChats = bridge.posts.filter(post => post.type === "recovery_batch" && post.request_id.startsWith("initial-retry:"))
      .flatMap(post => post.body.conversations.map(chat => chat.id));
    assert.equal(resumedChats.includes("chat-3"), false);
    assert.equal(resumedChats.includes("chat-2"), true);
  } finally { bridge.dispose(); }
});

test("LINE initial capture selects the newest 25 within its frozen 24-hour window", async () => {
  const now = 90000000;
  const recent = Array.from({ length: 30 }, (_, index) => ({ id: `recent-${index}`, timestamp: now - index - 1 }));
  const bridge = createBridge({ chatCount: 1, messagePages: { first: {
    list: [{ id: "arrived-during-scan", timestamp: now + 1 }, ...recent, { id: "outside-window", timestamp: now - 86400001 }],
  } } });
  try {
    const complete = await bridge.sync({ now });
    assert.equal(complete.ok, true);
    const messages = bridge.posts.filter(post => post.type === "recovery_batch")
      .flatMap(post => post.body.conversations.flatMap(chat => chat.messages));
    assert.deepEqual(messages.map(message => message.id), recent.slice(0, 25).map(message => message.id));
    assert.equal(bridge.durableCheckpoints.get("@exampleoa").watermark, new Date(now).toISOString());
  } finally { bridge.dispose(); }
});


test("LINE sends reuse fresh metadata and reject expired evidence without refresh", async () => {
  const bridge = createBridge();
  try {
    await bridge.detect();
    const before = bridge.requests.length;
    bridge.advanceClock(60_000);
    bridge.advanceMonotonic(60_000);
    const cached = await bridge.sendCommand({ command_type: "send_text", text: "cached" });
    assert.equal(cached.ok, true);
    assert.equal(bridge.requests.slice(before).filter(url => url.pathname === "/api/v1/bots").length, 0);
    assert.equal(bridge.requests.slice(before).length, 2, "one send and one history confirmation; fast response acceptance is not evidence-qualified");
    bridge.advanceMonotonic(3 * 60 * 60 * 1_000);
    const later = await bridge.sendCommand({ command_type: "send_sticker", package_id: "1", sticker_id: "2" });
    assert.equal(later.ok, false);
    assert.equal(later.dispatch_started, false);
    assert.equal(bridge.requests.slice(before).filter(url => url.pathname === "/api/v1/bots").length, 0);
  } finally { bridge.dispose(); }
});

test("LINE failed readiness refresh invalidates session metadata and prevents submission", async () => {
  const bridge = createBridge();
  try {
    await bridge.detect();
    bridge.setAccountError(new TypeError("network unavailable"));
    await bridge.detect();
    const result = await bridge.sendCommand({ command_type: "send_text", text: "must not send" });
    assert.equal(result.ok, false);
    assert.equal(result.uncertain, false);
    assert.equal(bridge.sentPayloads.length, 0);
  } finally { bridge.dispose(); }
});

test("LINE navigation invalidates fresh metadata before an account send", async () => {
  const bridge = createBridge();
  try {
    await bridge.detect();
    bridge.navigate("/other-bot/chats");
    bridge.setAccounts([]);
    const result = await bridge.sendCommand({ command_type: "send_text", text: "must not send" });
    assert.equal(result.ok, false);
    assert.equal(bridge.sentPayloads.length, 0);
    assert.equal(bridge.requests.filter(url => url.pathname === "/api/v1/bots").length, 1);
  } finally { bridge.dispose(); }
});

test("LINE concurrent sends after session reset reject without metadata refresh", async () => {
  let probes = 0;
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const bridge = createBridge({ beforeAccountRequest: async () => { if (++probes > 1) await blocked; } });
  try {
    await bridge.detect();
    bridge.resetRecovery("Session reset");
    const first = bridge.sendCommand({ command_type: "send_text", text: "first" });
    const second = bridge.sendCommand({ command_type: "send_text", text: "second" });
    await settleBridge();
    assert.equal(probes, 1);
    release();
    assert.equal((await first).ok, false);
    assert.equal((await second).ok, false);
    assert.equal(probes, 1);
  } finally { release(); bridge.dispose(); }
});

for (const sendResponseBody of [{ id: "unproven-id" }, { message: { id: "unproven-id" } }, { data: { messageId: "unproven-id" } }]) {
  test(`LINE unverified response shape ${JSON.stringify(sendResponseBody)} requires history`, async () => {
    const bridge = createBridge({ sendResponseBody, confirmError: new Error("history unavailable") });
    try {
      const result = await bridge.sendCommand({ command_type: "send_text", text: "uncertain" });
      assert.equal(result.ok, false);
      assert.equal(result.uncertain, true);
      assert.equal(result.provider_message_id, undefined);
      assert.equal(result.diagnostics.history_request_count, 1);
      assert.equal(bridge.sentPayloads.length, 1);
    } finally { bridge.dispose(); }
  });
}

for (const sendResponseBody of [{ id: "not-sent", error: { code: "INVALID_ARGUMENT" } }, { id: "not-sent", code: "INVALID_ARGUMENT" }]) {
  test(`LINE error payload with an ID is rejected without confirmation: ${JSON.stringify(sendResponseBody)}`, async () => {
    const bridge = createBridge({ sendResponseBody });
    try {
      const result = await bridge.sendCommand({ command_type: "send_text", text: "invalid" });
      assert.equal(result.ok, false);
      assert.equal(result.uncertain, false);
      assert.equal(result.diagnostics.failure_kind, "provider_rejection");
      assert.equal(result.diagnostics.history_request_count, 0);
      assert.equal(bridge.sentPayloads.length, 1);
    } finally { bridge.dispose(); }
  });
}

test("LINE fresh metadata send does not wait for a readiness refresh", async () => {
  let probes = 0;
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const bridge = createBridge({ beforeAccountRequest: async () => { if (++probes > 1) await blocked; } });
  try {
    await bridge.detect();
    bridge.dispatch({ type: "detect_account_v3", request_id: "slow-refresh" });
    await settleBridge();
    assert.equal(probes, 2);
    const result = await bridge.sendCommand({ command_type: "send_text", text: "fresh metadata" });
    assert.equal(result.ok, true);
    assert.equal(probes, 2);
  } finally { release(); bridge.dispose(); }
});


test("LINE readiness refresh revokes a cached account mapping before the next send", async () => {
  const bridge = createBridge();
  try {
    await bridge.detect();
    bridge.advanceMonotonic(4 * 60 * 60 * 1_000);
    bridge.setAccounts([]);
    await bridge.detect();
    const before = bridge.requests.length;
    const result = await bridge.sendCommand({ command_type: "send_text", text: "revoked account" });
    assert.equal(result.ok, false);
    assert.equal(bridge.sentPayloads.length, 0);
    assert.equal(bridge.requests.length, before, "verified empty access does not trigger redundant metadata reads");
  } finally { bridge.dispose(); }
});


test("LINE upgrade ignores an orphaned script's checkpoint rejection before the active reply", async () => {
  const bridge = createBridge({ legacyCheckpointReply: true });
  try {
    const result = await bridge.sync();
    assert.equal(result.ok, true);
    assert.ok(bridge.requests.length > 0);
    assert.ok(bridge.durableCheckpoints.get("@exampleoa")?.watermark);
  } finally { bridge.dispose(); }
});


test("LINE 403 isolates one account, stops automatic retries, and resumes only after successful manual Sync", async () => {
  let forbidden = true;
  const bridge = createBridge({ chatCount: 0, availableAccounts: [
    { basicSearchId: "@denied", botId: "bot-denied" },
    { basicSearchId: "@healthy", botId: "bot-healthy" },
  ], beforeChatRequest: url => forbidden && url.pathname.includes("bot-denied")
    ? { ok: false, status: 403, json: async () => ({ code: "FORBIDDEN" }) } : null });
  try {
    const failure = await bridge.sync({ providerAccountId: "@denied", botId: "bot-denied" });
    assert.equal(failure.ok, false);
    assert.equal(failure.diagnostics.http_status, 403);
    assert.equal(lastPollingStatus(bridge).provider_check_outcome, "passed");
    assert.deepEqual(lastPollingStatus(bridge).accessible_account_ids, ["@denied", "@healthy"]);
    assert.deepEqual(lastPollingStatus(bridge).access_denied_account_ids, ["@denied"]);
    const healthy = await bridge.sync({ requestId: "healthy", providerAccountId: "@healthy", botId: "bot-healthy" });
    assert.equal(healthy.ok, true);
    const attempts = () => bridge.requests.filter(url => url.pathname.includes("bot-denied")).length;
    const before = attempts();
    bridge.tick();
    await settleBridge();
    assert.equal(attempts(), before, "periodic polling leaves the forbidden account alone");
    assert.ok(bridge.posts.some(post => post.request_id?.startsWith("poll:") && post.provider_account_id === "@healthy" && post.ok));
    await bridge.detect();
    await bridge.sync({ requestId: "automatic", providerAccountId: "@denied", botId: "bot-denied", refresh_metadata: true });
    assert.equal(attempts(), before, "account rediscovery/automatic metadata sync cannot bypass pause");
    const retry = await bridge.sync({ requestId: "manual-failure", providerAccountId: "@denied", botId: "bot-denied", retry_access: true });
    assert.equal(retry.ok, false);
    assert.ok(attempts() > before, "manual Sync makes a fresh attempt");
    forbidden = false;
    const resumed = await bridge.sync({ requestId: "manual-success", providerAccountId: "@denied", botId: "bot-denied", retry_access: true });
    assert.equal(resumed.ok, true);
    assert.deepEqual(lastPollingStatus(bridge).access_denied_account_ids, []);
    const restored = attempts();
    bridge.tick();
    await settleBridge();
    assert.ok(attempts() > restored, "successful manual Sync restores periodic polling");
    assert.deepEqual(lastPollingStatus(bridge).provider_polling_account_ids.sort(), ["@denied", "@healthy"]);
  } finally { bridge.dispose(); }
});
