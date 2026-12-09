function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function string(value) {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function shopAccountId(value) {
  const id = string(value);
  // Shopee uses zero for a participant that has no shop (typically a buyer).
  return id === "0" ? null : id;
}

function timestamp(value, fallback) {
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  const milliseconds = numeric > 10_000_000_000_000
    ? numeric / 1_000_000
    : numeric < 10_000_000_000 ? numeric * 1000 : numeric;
  const parsed = new Date(milliseconds);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed.toISOString();
}

function textContent(value) {
  if (typeof value === "string") return value;
  return string(record(value)?.text) ?? "";
}

function contentRecord(value) {
  const direct = record(value);
  if (direct) return direct;
  if (typeof value !== "string") return null;
  try { return record(JSON.parse(value)); } catch { return null; }
}

function profileUrl(value) {
  const raw = string(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function buyerSide(message, senderId, recipientId, senderAccountId, recipientAccountId, ownerAccountId) {
  const shopId = shopAccountId(message.shop_id);
  const senderIsShop = ownerAccountId
    ? senderAccountId === ownerAccountId || (shopId === ownerAccountId && senderId === shopId)
    : Boolean(senderAccountId || (shopId && senderId === shopId));
  const recipientIsShop = ownerAccountId
    ? recipientAccountId === ownerAccountId || (shopId === ownerAccountId && recipientId === shopId)
    : Boolean(recipientAccountId || (shopId && recipientId === shopId));
  if (senderIsShop === recipientIsShop) return null;

  return recipientIsShop ? "from" : "to";
}

function participantFromMessage(message, side, id) {
  if (!side || !id) return null;
  const sideUser = record(message[`${side}_user`]) ?? record(message[side]);
  const displayName = string(message[`${side}_user_name`])
    ?? string(message[`${side}_name`])
    ?? string(sideUser?.display_name)
    ?? string(sideUser?.name)
    ?? string(sideUser?.username);
  const avatarUrl = [
    message[`${side}_user_avatar_url`],
    message[`${side}_avatar_url`],
    message[`${side}_user_avatar`],
    message[`${side}_avatar`],
    sideUser?.avatar_url,
    sideUser?.avatar,
    sideUser?.avatarUrl,
  ].map(profileUrl).find(Boolean) ?? null;
  if (!displayName && !avatarUrl) return null;
  return {
    id,
    ...(displayName ? { display_name: displayName } : {}),
    ...(avatarUrl ? { avatar_url: avatarUrl } : {}),
  };
}

const SHOPEE_LEGACY_VIDEO_CDN_ORIGIN = "https://down-tx-sg.vod.susercontent.com/";
const SHOPEE_VIDEO_PLAYER_ORIGIN = "https://down-ws-sg.vod.susercontent.com";

function isShopeeVideoPlayerUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:"
      && parsed.hostname === "down-ws-sg.vod.susercontent.com"
      && /^\/api\/v4\/\d+\/mms\/[^/]+\.default\.mp4$/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function shopeeVideoPlayerUrl(value) {
  const raw = string(value);
  if (!raw) return null;
  const mediaKey = raw.replace(/^\/+/, "").replace(/\.default\.mp4$/i, "");
  const match = mediaKey.match(/^th-(\d+)-[A-Za-z0-9_-]+$/);
  if (!match) return null;
  return `${SHOPEE_VIDEO_PLAYER_ORIGIN}/api/v4/${match[1]}/mms/${encodeURIComponent(mediaKey)}.default.mp4`;
}

function httpsUrl(value, type) {
  const raw = string(value);
  if (!raw) return null;
  if (type === "video") {
    const playerUrl = shopeeVideoPlayerUrl(raw);
    if (playerUrl) return playerUrl;
  }
  const normalized = raw.startsWith("//")
    ? `https:${raw}`
    : raw.includes("://")
      ? raw
      : type === "video"
        ? new URL(raw.replace(/^\/+/, ""), SHOPEE_LEGACY_VIDEO_CDN_ORIGIN).toString()
      : /^[^/?#]+\.[^/?#]+(?:[/?#]|$)/.test(raw)
        ? `https://${raw}`
        : new URL(raw, globalThis.location?.origin ?? "https://seller.shopee.co.th").toString();
  try { return new URL(normalized).protocol === "https:" ? normalized : null; } catch { return null; }
}

function mediaUrl(value, type, depth = 0, seen = new WeakSet()) {
  if (depth > 4) return null;
  const direct = httpsUrl(value, type);
  if (direct) return direct;

  const item = contentRecord(value);
  if (!item || seen.has(item)) return null;
  seen.add(item);

  const urlKeys = type === "image"
    ? ["image_url", "imageUrl", "media_url", "mediaUrl", "url"]
    : type === "video"
      ? ["vid", "video_id", "videoId", "video_url", "videoUrl", "media_url", "mediaUrl", "url"]
      : type === "sticker"
        ? ["sticker_url", "stickerUrl", "sticker_image", "stickerImage", "image_url", "imageUrl", "media_url", "mediaUrl", "thumbnail_url", "thumbnailUrl", "resource_url", "resourceUrl", "file_url", "fileUrl", "url", "src"]
      : [];
  let fallback = null;
  for (const key of urlKeys) {
    const url = httpsUrl(item[key], type);
    if (!url) continue;
    if (type === "video" && isShopeeVideoPlayerUrl(url)) return url;
    fallback ??= url;
  }

  const nestedKeys = type === "image"
    ? ["image", "image_info", "imageInfo", "media", "attachment", "content", "data"]
    : type === "video"
      ? ["video", "video_info", "videoInfo", "media", "attachment", "content", "data"]
      : type === "sticker"
        ? ["sticker", "sticker_info", "stickerInfo", "sticker_data", "stickerData", "image", "image_info", "imageInfo", "media", "attachment", "content", "data", "payload", "metadata"]
      : [];
  for (const key of nestedKeys) {
    const url = mediaUrl(item[key], type, depth + 1, seen);
    if (!url) continue;
    if (type === "video" && isShopeeVideoPlayerUrl(url)) return url;
    fallback ??= url;
  }
  return fallback;
}

function stickerCdnUrl(content) {
  const stickerId = string(content?.sticker_id);
  const packageId = string(content?.sticker_package_id);
  const format = string(content?.format)?.toLowerCase() ?? "png";
  if (!stickerId || !packageId || !/^[a-z0-9]{1,10}$/.test(format)) return null;
  return `https://deo.shopeemobile.com/shopee/shopee-sticker-live-th/packs/${encodeURIComponent(packageId)}/${encodeURIComponent(stickerId)}@1x.${format}`;
}

function providerOrderId(content) {
  if (!content || typeof content !== "object") return null;
  for (const key of ["provider_order_id", "order_id", "orderId", "order_sn", "ordersn", "trade_order_id"]) {
    const value = string(content[key]) ?? (typeof content[key] === "number" && Number.isFinite(content[key]) ? String(content[key]) : null);
    if (value) return value;
  }
  return null;
}

function messageType(value) {
  const raw = string(value)?.toLowerCase() ?? "unknown";
  if (raw === "text" || raw === "image" || raw === "video" || raw === "sticker" || raw === "product") return { type: raw };
  if (/(sticker|emoji)/.test(raw)) return { type: "sticker" };
  return { type: "unsupported", provider_type: raw };
}

function candidates(value, output = [], depth = 0, seen = new WeakSet()) {
  if (depth > 7 || !value || typeof value !== "object" || seen.has(value)) return output;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) candidates(item, output, depth + 1, seen);
    return output;
  }
  if ((string(value.id) || string(value.message_id)) && string(value.conversation_id)) output.push(value);
  for (const child of Object.values(value)) candidates(child, output, depth + 1, seen);
  return output;
}

function deliveryFlags(message) {
  const flag = (value) => {
    if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 0 && number <= 0xffffffff ? number : null;
  };
  const option = flag(message.message_option);
  const uiOption = flag(record(message.msg_tag)?.msg_ui_opt);
  return {
    ...(option !== null ? { message_option: option } : {}),
    ...(uiOption !== null ? { msg_ui_opt: uiOption } : {}),
    // Seller Chat MessageOption: blocked, blacklist, receiver-invisible.
    // No flags (or unfamiliar flags) must not be treated as proof of success.
    ...(option !== null && (option & (2 | 16 | 256)) ? { delivery_failed: true } : {}),
  };
}

function parseShopeeMessages(payload, captureMethod, { providerAccountIds = [] } = {}) {
  const detectedShopIds = new Set(providerAccountIds.map(shopAccountId).filter(Boolean));
  const observedAt = new Date().toISOString();
  const results = [];
  const seen = new Set();
  for (const message of candidates(payload)) {
    const id = string(message.id) ?? string(message.message_id);
    const conversationId = string(message.conversation_id);
    const senderId = string(message.from_id);
    const recipientId = string(message.to_id);
    const senderAccountId = shopAccountId(message.from_shop_id);
    const recipientAccountId = shopAccountId(message.to_shop_id);
    const content = contentRecord(message.content);
    const flags = deliveryFlags(message);
    let providerAccountId = recipientAccountId
      ?? senderAccountId
      ?? shopAccountId(message.shop_id)
      ?? shopAccountId(content?.shop_id);
    if (detectedShopIds.size) {
      const endpoints = [senderAccountId, recipientAccountId].filter(Boolean);
      const identities = endpoints.length ? endpoints : [shopAccountId(message.shop_id)];
      const matches = [...new Set(identities.filter((id) => detectedShopIds.has(id)))];
      // Reject before content/recovery fallbacks can fill an unrelated account.
      if (matches.length !== 1) continue;
      [providerAccountId] = matches;
    }
    const parsedType = messageType(message.type ?? message.message_type);
    const storedContent = parsedType.type === "unsupported" ? content : null;
    const providerContent = Object.keys(flags).length ? { ...storedContent, ...flags } : storedContent;
    const text = parsedType.type === "product"
      ? string(content?.product_name) ?? ""
      : textContent(message.content);
    const clientMessageId = string(content?.uid);
    const orderId = providerOrderId(content);
    const contentUrl = mediaUrl(message.content, parsedType.type);
    const messageUrl = mediaUrl(message, parsedType.type);
    const url = parsedType.type === "video"
      ? [contentUrl, messageUrl].find(isShopeeVideoPlayerUrl) ?? contentUrl ?? messageUrl
      : contentUrl
        ?? (parsedType.type === "sticker" ? stickerCdnUrl(content) : null)
        ?? messageUrl;
    const side = buyerSide(
      message,
      senderId,
      recipientId,
      senderAccountId,
      recipientAccountId,
      detectedShopIds.size ? providerAccountId : null,
    );
    const buyer = side === "from" ? message.from_id : side === "to" ? message.to_id : null;
    const buyerId = string(buyer);
    const participant = participantFromMessage(message, side, buyerId);
    // Account matching ignores zero, but the reply payload preserves an explicit zero.
    const buyerShop = side === "from" ? message.from_shop_id : message.to_shop_id;
    const buyerShopId = typeof buyerShop === "string" || Number.isSafeInteger(buyerShop) ? string(buyerShop) : null;
    const replyTo = detectedShopIds.has(providerAccountId)
      && (typeof buyer === "string" || Number.isSafeInteger(buyer))
      && /^[0-9]{1,32}$/.test(buyerId ?? "") && !/^0+$/.test(buyerId)
      ? buyerId : null;
    const routingFields = replyTo ? {
      to_id: replyTo,
      ...(/^\d{1,32}$/.test(buyerShopId ?? "") ? { to_shop_id: buyerShopId } : {}),
    } : null;
    if (!id || !conversationId || !senderId || !recipientId || (parsedType.type === "text" && (!text || text.length > 20_000))) continue;
    const key = `${conversationId}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      provider: "shopee",
      conversation_id: conversationId,
      id,
      event_timestamp: timestamp(message.created_timestamp ?? message.created_at ?? message.timestamp, observedAt),
      observed_at: observedAt,
      sender_id: senderId,
      recipient_id: recipientId,
      ...(providerAccountId ? { provider_account_id: providerAccountId } : {}),
      ...(senderAccountId ? { sender_account_id: senderAccountId } : {}),
      ...(recipientAccountId ? { recipient_account_id: recipientAccountId } : {}),
      type: parsedType.type,
      ...(text && text.length <= 20_000 ? { text } : {}),
      ...(clientMessageId ? { client_message_id: clientMessageId } : {}),
      ...(url ? { media_url: url } : {}),
      ...(participant ? { participant } : {}),
      ...(routingFields ? { omnichat: { routing: { version: 1, fields: routingFields, observed_at: observedAt } } } : {}),
      ...(parsedType.type === "product" && string(content?.product_id)
        ? {
          product: {
            provider_product_id: string(content.product_id),
            product_name: string(content.product_name) ?? "Product",
            ...(string(content.shop_id) ? { provider_account_id: string(content.shop_id) } : {}),
          },
        }
        : {}),
      ...(orderId && (parsedType.provider_type === "order" || parsedType.provider_type === "order_card")
        ? { order: { provider_order_id: orderId } }
        : {}),
      ...(parsedType.provider_type ? { provider_type: parsedType.provider_type } : {}),
      ...(providerContent ? { provider_content: providerContent } : {}),
      capture_method: captureMethod
    });
  }
  return results;
}

globalThis.OmnichatShopee = { parseShopeeMessages };
