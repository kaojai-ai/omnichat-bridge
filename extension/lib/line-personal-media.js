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

export async function uploadPersonalMedia(client, raw, mediaType, config, signal, assertUploadScope) {
  const messageId = String(raw.id);
  if (!/^\d{1,32}$/.test(messageId)) return;
  const limit = OMNICHAT_MEDIA_LIMITS[mediaType];
  if (Number(raw.contentMetadata?.FILE_SIZE) > limit) return;
  const blob = raw.chunks?.length
    ? await client.obs.downloadMediaByE2EE(raw)
    : await client.obs.downloadMessageData({ messageId });
  if (!blob?.size || blob.size > limit) return;
  const contentType = await detectMediaType(blob, mediaType);
  if (!contentType) return;
  const fileName = [blob.name, raw.contentMetadata?.FILE_NAME]
    .find((name) => typeof name === "string" && name.trim())
    ?.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 160)
    || (mediaType === "file" ? "attachment" : mediaType);
  return uploadOmnichatMedia(config, { messageId, mediaType, fileName, contentType, blob }, signal, { assertUploadScope });
}
