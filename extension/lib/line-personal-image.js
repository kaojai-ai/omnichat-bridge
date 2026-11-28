import { hmacHex, sha256Hex } from "./crypto.js";

export const MAX_PERSONAL_IMAGE_BYTES = 3 * 1024 * 1024;

function imageType(bytes) {
  const ascii = (offset, length) => String.fromCharCode(...bytes.subarray(offset, offset + length));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && ascii(1, 7) === "PNG\r\n\x1a\n") return "image/png";
  if (["GIF87a", "GIF89a"].includes(ascii(0, 6))) return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") return "image/webp";
}

export async function uploadPersonalImage(client, raw, config, signal, fetcher = globalThis.fetch) {
  const messageId = String(raw.id);
  if (!/^\d{1,32}$/.test(messageId)) return;
  const blob = raw.chunks?.length
    ? await client.obs.downloadMediaByE2EE(raw)
    : await client.obs.downloadMessageData({ messageId });
  if (!blob?.size || blob.size > MAX_PERSONAL_IMAGE_BYTES) return;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const content_type = imageType(bytes);
  if (!content_type) return;

  const url = new URL(config.events_url);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/media`;
  const timestamp = new Date().toISOString();
  const nonce = crypto.randomUUID();
  // Each chunk is independently base64-encoded, so intermediate chunks must
  // be divisible by three to avoid padding in the middle of the payload.
  const encoded = [];
  for (let offset = 0; offset < bytes.length; offset += 24_576) {
    encoded.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24_576))));
  }
  const body = JSON.stringify({ provider: "line_personal", message_id: messageId, content_type, data_base64: encoded.join("") });
  const signature = await hmacHex(config.hmac_secret, `POST\n${url.pathname}\n${timestamp}\n${nonce}\n${await sha256Hex(body)}`);
  const response = await fetcher(url, {
    method: "POST", body, signal, redirect: "error",
    headers: {
      "content-type": "application/json",
      "x-omnichat-provider-account-id": config.provider_account_id,
      "x-omnichat-timestamp": timestamp,
      "x-omnichat-nonce": nonce,
      "x-omnichat-signature": signature,
    },
  });
  if (!response.ok) throw new Error("LINE_PERSONAL_IMAGE_UPLOAD_FAILED");
  const { media_url } = await response.json();
  if (typeof media_url !== "string" || media_url.length > 2_000) return;
  const media = new URL(media_url);
  if (media.protocol === "https:" && !media.username && !media.password) return media.href;
}
