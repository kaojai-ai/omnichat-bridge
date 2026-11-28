const NATIVE_TYPES = new Map([
  [0, "NONE"], [1, "IMAGE"], [2, "VIDEO"], [3, "AUDIO"], [7, "STICKER"],
  [14, "FILE"], [15, "LOCATION"], [22, "FLEX"],
]);
const MEDIA_TYPES = new Set(["image", "video", "audio", "file"]);

function safeText(value, limit) {
  return typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, limit) : "";
}

function safeFilename(value) {
  return safeText(typeof value === "string" ? value.split(/[\\/]/).pop() : "", 160);
}

function normalizeFlex(json, altText) {
  if (typeof json !== "string" || json.length > 32_000 || !altText) return;
  let contents;
  try { contents = JSON.parse(json); } catch { return; }
  const bubble = (value) => value?.type === "bubble" &&
    ["header", "hero", "body", "footer"].some((key) => typeof value[key]?.type === "string");
  if (!bubble(contents) && !(contents?.type === "carousel" && Array.isArray(contents.contents) &&
    contents.contents.length && contents.contents.length <= 12 && contents.contents.every(bubble))) return;

  const walk = (value, depth = 0) => {
    if (depth > 24) return false;
    if (value && typeof value === "object") {
      return Object.entries(value).every(([key, item]) => {
        if (/^(?:__proto__|prototype|constructor|token|credential|authorization|cookie|keyMaterial|data)$/i.test(key)) return false;
        if (/^(?:uri|url|desktop)$/i.test(key) && typeof item === "string") {
          try {
            const url = new URL(item);
            return url.protocol === "https:" && !url.username && !url.password
              && ![...url.searchParams.keys()].some((name) => /token|signature|credential|auth|key/i.test(name));
          } catch { return false; }
        }
        return walk(item, depth + 1);
      });
    }
    return true;
  };
  if (!walk(contents) || new TextEncoder().encode(JSON.stringify(contents)).length > 60_000) return;
  return { type: "flex", altText, contents };
}

async function normalizeContent(base, raw, providerType, uploadMedia) {
  const metadata = raw.contentMetadata;
  const filename = safeFilename(metadata?.FILE_NAME);
  const altText = safeText(metadata?.ALT_TEXT, 400);
  const unsupported = (reason, text) => ({
    type: "unsupported", provider_type: providerType,
    ...(text ? { text } : {}),
    provider_content: { reason, ...(filename ? { file_name: filename } : {}), ...(altText ? { preview_text: altText } : {}) },
  });
  if (providerType === "NONE" && !raw.location) {
    let text = raw.text;
    if (raw.chunks?.length) {
      try { [text] = await base.e2ee.decryptE2EETextMessage(raw); }
      catch { return unsupported("decryption_failed"); }
    }
    return typeof text === "string" && text.trim()
      ? { type: "text", text: text.slice(0, 20_000) } : unsupported("missing_content");
  }
  const kind = providerType.toLowerCase();
  if (MEDIA_TYPES.has(kind)) {
    const media_url = await uploadMedia?.(raw, kind);
    return media_url ? { type: kind, media_url, ...(kind === "file" && filename ? { text: filename } : {}) }
      : unsupported("media_unavailable", filename);
  }
  if (providerType === "STICKER") {
    const sticker_id = String(metadata?.STKID ?? "");
    const package_id = String(metadata?.STKPKGID ?? "");
    if (!/^\d{1,20}$/.test(sticker_id) || !/^\d{1,20}$/.test(package_id)) return unsupported("missing_content");
    const name = metadata.STKOPT === "A" ? "sticker_animation.png" : "sticker.png";
    return { type: "sticker", sticker: { sticker_id, package_id },
      media_url: `https://stickershop.line-scdn.net/stickershop/v1/sticker/${sticker_id}/android/${name}` };
  }
  if (providerType === "LOCATION" || (providerType === "NONE" && raw.location)) {
    const { latitude, longitude, title, address } = raw.location ?? {};
    if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
        !Number.isFinite(longitude) || Math.abs(longitude) > 180) return unsupported("invalid_content");
    return { type: "location", provider_content: {
      latitude, longitude, ...(safeText(title, 200) ? { title: safeText(title, 200) } : {}),
      ...(safeText(address, 500) ? { address: safeText(address, 500) } : {}),
    } };
  }
  if (providerType === "FLEX") {
    const flex = normalizeFlex(metadata?.FLEX_JSON, altText);
    return flex ? { type: "flex", text: altText, provider_content: { flex } }
      : unsupported("invalid_content", altText);
  }
  return unsupported("unsupported_type", altText);
}

/** Normalize identity before attempting any provider-specific content work. */
export async function personalMessage(base, raw, ownId, captureMethod = "realtime_socket", uploadMedia) {
  if (!raw?.id || !raw.from || !raw.to || !ownId) return null;
  const group = ["GROUP", "ROOM", 1, 2].includes(raw.toType);
  const outgoing = raw.from === ownId;
  if (!group && !outgoing && raw.to !== ownId) return null;
  const timestamp = Number(raw.createdTime);
  if (!Number.isFinite(timestamp) || timestamp <= 0 || timestamp > 8.64e15) return null;
  const nativeType = raw.contentType;
  const providerType = NATIVE_TYPES.get(nativeType) ??
    (/^(?:[A-Za-z][A-Za-z0-9_]{0,63}|\d{1,6})$/.test(String(nativeType)) && nativeType != null
      ? String(nativeType).toUpperCase() : "UNKNOWN");
  const content = await normalizeContent(base, raw, providerType, uploadMedia);
  const conversationId = group || outgoing ? raw.to : raw.from;
  return {
    provider: "line_personal", provider_account_id: ownId,
    conversation_id: conversationId, conversation_type: group ? "group" : "user",
    participant: { id: outgoing ? conversationId : raw.from },
    id: String(raw.id), event_timestamp: new Date(timestamp).toISOString(), observed_at: new Date().toISOString(),
    sender_id: raw.from, recipient_id: raw.to,
    ...(outgoing ? { sender_account_id: ownId } : { recipient_account_id: ownId }),
    ...content, capture_method: captureMethod,
  };
}
