import { hmacHex, sha256Hex } from "./crypto.js";

export const OMNICHAT_MEDIA_LIMITS = Object.freeze({
  image: 10 * 1024 * 1024,
  video: 25 * 1024 * 1024,
  audio: 25 * 1024 * 1024,
  file: 25 * 1024 * 1024,
});

async function request(fetcher, url, options, assertUploadScope) {
  for (let attempt = 0; ; attempt++) {
    options.signal.throwIfAborted();
    await assertUploadScope?.();
    try {
      const response = await fetcher(url, { ...options, redirect: "error", credentials: "omit" });
      if (response.ok) return response;
      const error = new Error("OMNICHAT_MEDIA_REQUEST_FAILED");
      error.retryable = response.status === 429 || response.status >= 500;
      await response.body?.cancel().catch(() => {});
      throw error;
    } catch (error) {
      if (attempt || !(error.retryable || error instanceof TypeError) || options.signal.aborted) throw error;
    }
  }
}

function httpsUrl(value) {
  if (typeof value !== "string" || value.length > 2_000) throw new Error("INVALID_OMNICHAT_MEDIA_URL");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("INVALID_OMNICHAT_MEDIA_URL");
  return url;
}

async function signedMediaRequest(config, action, payload, signal, fetcher) {
  const url = httpsUrl(config.api_url);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/media/${action}`;
  const body = JSON.stringify(payload);
  const timestamp = new Date().toISOString();
  const nonce = crypto.randomUUID();
  const signature = await hmacHex(config.hmac_secret, `POST\n${url.pathname}\n${timestamp}\n${nonce}\n${await sha256Hex(body)}`);
  // A signed API retry needs a fresh nonce. Retry at the call site below.
  const response = await fetcher(url, {
    method: "POST", body, signal, redirect: "error", credentials: "omit",
    headers: {
      "content-type": "application/json",
      "x-omnichat-provider-account-id": config.provider_account_id,
      "x-omnichat-timestamp": timestamp,
      "x-omnichat-nonce": nonce,
      "x-omnichat-signature": signature,
    },
  });
  if (!response.ok) {
    const error = new Error("OMNICHAT_MEDIA_REQUEST_FAILED");
    error.retryable = response.status === 429 || response.status >= 500;
    await response.body?.cancel().catch(() => {});
    throw error;
  }
  return response.json();
}

async function signedWithRetry(config, action, payload, signal, fetcher, assertUploadScope) {
  await assertUploadScope?.();
  try {
    return await signedMediaRequest(config, action, payload, signal, fetcher);
  } catch (error) {
    if (signal.aborted || !(error.retryable || error instanceof TypeError)) throw error;
    await assertUploadScope?.();
    return signedMediaRequest(config, action, payload, signal, fetcher);
  }
}

export async function uploadOmnichatMedia(config, { messageId, mediaType, fileName, contentType, blob }, signal, {
  fetcher = globalThis.fetch, assertUploadScope,
} = {}) {
  const limit = OMNICHAT_MEDIA_LIMITS[mediaType];
  if (!limit || !blob?.size || blob.size > limit) throw new Error("INVALID_OMNICHAT_MEDIA_SIZE");
  const grant = await signedWithRetry(config, "grant", {
    message_id: messageId, media_type: mediaType, file_name: fileName, content_type: contentType,
    size_bytes: blob.size, sha256: await sha256Hex(await blob.arrayBuffer()),
  }, signal, fetcher, assertUploadScope);
  const uploadUrl = httpsUrl(grant?.upload_url);
  const fields = grant?.upload_fields;
  if (!fields || Array.isArray(fields) || typeof fields !== "object" ||
    typeof grant.grant_token !== "string" || !grant.grant_token || grant.grant_token.length > 4_096 ||
    !/^(?:[a-z0-9.-]+\.)?s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(uploadUrl.hostname) ||
    Object.keys(fields).length > 32 || Object.entries(fields).some(([key, value]) =>
      key.toLowerCase() === "file" || typeof value !== "string" || value.length > 8_192)) {
    throw new Error("INVALID_OMNICHAT_MEDIA_GRANT");
  }
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  form.append("file", blob, fileName);
  const uploaded = await request(fetcher, uploadUrl, { method: "POST", body: form, signal }, assertUploadScope);
  await uploaded.body?.cancel().catch(() => {});
  const completed = await signedWithRetry(config, "complete", { grant_token: grant.grant_token }, signal, fetcher, assertUploadScope);
  const mediaUrl = httpsUrl(completed?.media_url);
  const key = completed.media_storage_key;
  if (mediaUrl.search || mediaUrl.hash || typeof key !== "string" || !key.startsWith("messaging/") ||
    new TextEncoder().encode(key).length > 1_024) throw new Error("INVALID_OMNICHAT_MEDIA_RESPONSE");
  return { media_url: mediaUrl.href, media_storage_key: key };
}
