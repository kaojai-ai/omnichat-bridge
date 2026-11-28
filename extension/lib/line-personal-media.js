import { OMNICHAT_MEDIA_LIMITS, uploadOmnichatMedia } from "./omnichat-media-upload.js";

async function detectMediaType(blob, kind) {
  if (kind === "file") return "application/octet-stream";
  const bytes = new Uint8Array(await blob.slice(0, 32).arrayBuffer());
  const ascii = (offset, length) => String.fromCharCode(...bytes.subarray(offset, offset + length));
  if (kind === "image") {
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes[0] === 0x89 && ascii(1, 7) === "PNG\r\n\x1a\n") return "image/png";
    if (["GIF87a", "GIF89a"].includes(ascii(0, 6))) return "image/gif";
    if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp";
  }
  if (kind === "video" || kind === "audio") {
    if (ascii(4, 4) === "ftyp") return `${kind}/mp4`;
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return `${kind}/webm`;
  }
  if (kind === "audio") {
    if (ascii(0, 4) === "OggS") return "audio/ogg";
    if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WAVE") return "audio/wav";
    if (ascii(0, 3) === "ID3" || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return "audio/mpeg";
  }
}

function obsImageUrl(value) {
  if (typeof value !== "string" || value.length > 4_096) return;
  try {
    const url = new URL(value);
    if (url.origin === "https://obs.line-apps.com" && !url.username && !url.password
      && !url.hash && url.pathname.startsWith("/r/")) return url;
  } catch { /* Ignore malformed or foreign provider references. */ }
}

function configuredImageUrl(value, origin) {
  if (!origin || typeof value !== "string" || value.length > 4_096) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && url.origin === origin && !url.username && !url.password && !url.hash) return url;
  } catch { /* Ignore malformed media references. */ }
}

async function downloadConfiguredImage(client, metadata, imageServerUrl) {
  if (!imageServerUrl) return;
  const origin = new URL(imageServerUrl).origin;
  for (const reference of new Set([metadata?.DOWNLOAD_URL, metadata?.PREVIEW_URL])) {
    const url = configuredImageUrl(reference, origin);
    if (!url) continue;
    try {
      const response = await client.fetch(url, { credentials: "omit", redirect: "error" });
      return { blob: await response.blob(), url };
    } catch (error) {
      if (![403, 404, 410].includes(error?.httpStatus)) throw error;
    }
  }
}

export async function downloadPersonalMedia(client, raw, mediaType, messageId) {
  if (raw.chunks?.length) return client.obs.downloadMediaByE2EE(raw);
  if (mediaType !== "image") return client.obs.downloadMessageData({ messageId });
  const metadata = raw.contentMetadata;
  const full = obsImageUrl(metadata?.DOWNLOAD_URL);
  const preview = obsImageUrl(metadata?.PREVIEW_URL);
  const canonical = obsImageUrl(client.obs.getMessageDataUrl(messageId));
  const canonicalPreview = obsImageUrl(client.obs.getMessageDataUrl(messageId, true));
  const object = typeof metadata?.SID === "string" && /^[a-zA-Z0-9_-]{1,32}$/.test(metadata.SID)
    && typeof metadata?.OID === "string" && /^[a-zA-Z0-9_.-]{1,256}$/.test(metadata.OID)
    && metadata.OID !== "." && metadata.OID !== ".."
    ? obsImageUrl(`https://obs.line-apps.com/r/talk/${metadata.SID}/${metadata.OID}`) : undefined;
  const sources = new Set([full?.href, canonical?.href, object?.href, preview?.href, canonicalPreview?.href]);
  let lastMissing;
  for (const source of sources) {
    if (!source) continue;
    try {
      // LINEJS also requires an object_info.obs response to name the file.
      // Images already have a fallback name, so only fetch their bytes.
      const response = await client.fetch(new URL(source), { headers: {
        accept: "application/json, text/plain, */*",
        "x-line-application": client.request.systemType,
        "x-line-access": client.authToken,
      } });
      return await response.blob();
    } catch (error) {
      if (![403, 404, 410].includes(error?.httpStatus)) throw error;
      lastMissing = error;
    }
  }
  if (lastMissing) throw lastMissing;
}

export async function uploadPersonalMedia(client, raw, mediaType, config, signal, assertUploadScope) {
  const messageId = String(raw.id);
  if (!/^\d{1,32}$/.test(messageId)) return;
  const limit = OMNICHAT_MEDIA_LIMITS[mediaType];
  if (Number(raw.contentMetadata?.FILE_SIZE) > limit) return;
  // Public LINE OA images can already live on the configured messaging CDN.
  // Verify the bytes before forwarding and never publish a signed reference.
  const hosted = mediaType === "image" && !raw.chunks?.length
    ? await downloadConfiguredImage(client, raw.contentMetadata, config.image_server_url)
    : undefined;
  const blob = hosted?.blob ?? await downloadPersonalMedia(client, raw, mediaType, messageId);
  if (!blob?.size || blob.size > limit) return;
  const contentType = await detectMediaType(blob, mediaType);
  if (!contentType) return;
  if (hosted && !hosted.url.search) {
    await assertUploadScope?.();
    signal.throwIfAborted();
    return { media_url: hosted.url.href };
  }
  const fileName = [blob.name, raw.contentMetadata?.FILE_NAME]
    .find((name) => typeof name === "string" && name.trim())
    ?.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 160)
    || (mediaType === "file" ? "attachment" : mediaType);
  return uploadOmnichatMedia(config, { messageId, mediaType, fileName, contentType, blob }, signal, { assertUploadScope });
}
