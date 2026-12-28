import { isLineProviderErrorCode } from "./provider-text-send.js";

export const LOG_RETENTION_MS = 2 * 24 * 60 * 60_000;
export const MAX_LOG_BYTES = 4 * 1024 * 1024;
const FAILURE_RESERVE_BYTES = MAX_LOG_BYTES / 4;
const STORAGE_HEADROOM_BYTES = 1024 * 1024;

const LEVELS = new Set(["debug", "info", "warn", "error"]);
const BLOCKED_DETAIL_KEY = /authorization|body|content|cookie|credential|headers?|hmac|message_text|password|payload|secret|token|url/i;
const RAW_ERROR_DETAIL_LIMITS = new Map([
  ["error_message", 500],
  ["error_stack", 2_000],
  ["cause_message", 500],
]);
const IDENTIFIER_DETAIL_KEYS = new Set([
  "category",
  "batch_id",
  "request_id",
  "current_provider_account_id",
  "server_error_code",
  "provider_account_id",
  "browser_provider_account_id",
  "canonical_provider_account_id",
  "message_key",
  "message_id",
  "conversation_id",
  "sender_id",
  "recipient_id",
  "sender_account_id",
  "recipient_account_id",
  "event_timestamp",
  "capture_method",
  "message_fingerprint",
]);

const SEND_DIAGNOSTIC_ID_KEYS = ["route_shop_id", "route_recipient_id", "route_recipient_shop_id", "route_business_id",
  "request_shop_id", "request_recipient_id", "request_recipient_shop_id", "request_business_id",
  "query_shop_id", "query_business_id", "choice_shop_id", "request_conversation_id"];

// Explicit, bounded local support diagnostics. Only known numeric routing IDs;
// never message text, request/response bodies, full URLs, headers, or credentials.
export function sanitizeSendDiagnostics(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) || input.diagnostic_version !== 1) return undefined;
  const result = { diagnostic_version: 1 };
  const enums = {
    provider: ["shopee", "line_oa", "line_personal"],
    confirmation_source: ["send_response", "history"],
    operation: ["initialize", "upload", "send", "confirm", "poll", "recovery"],
    stage: ["preparation", "encryption", "group_key_lookup", "group_member_key_lookup", "group_key_registration", "peer_key_lookup", "storage", "tab_selection", "bridge_verification", "provider_dispatch", "media_download", "upload_grant", "upload_transfer", "upload_report", "upload_processing", "native_send", "confirmation", "history_fetch", "history_persistence", "history_completeness", "checkpoint_load", "checkpoint_save", "bootstrap_save", "history_backfill", "history_window", "provider_identity", "conversation_list_fetch", "provider_poll", "saved_login", "poll_batch_persist", "poll_cursor_save", "recovery_batch_persist", "history_backfill_save", "cursor_save", "history_window_save", "scan_checkpoint_save"],
    error_name: ["Error", "TypeError", "AbortError", "TimeoutError", "SyntaxError"],
    response_format: ["json", "non_json", "empty", "unreadable"],
    surface: ["new-webchat", "webchat", "seller-centre"],
    endpoint_path: ["/webchat/api/v1.2/messages", "/webchat/api/v1.2/mini/messages"],
    command_type: ["send_text", "send_image", "send_video", "send_product", "send_file", "send_sticker"],
    template_source: ["captured", "derived"], route_source: ["command", "cache", "lookup"],
    cache_reason: ["complete", "incomplete", "shop_mismatch", "ambiguous_shop", "absent"],
    failure_kind: ["provider_rejection", "unrecognized_response", "transport_failure", "pre_dispatch_failure", "validation_failure", "confirmation_failure", "ack_timeout", "ack_rejected"],
  };
  for (const key of ["payload_conversation_id_state", "payload_shop_id_state", "payload_to_id_state", "payload_to_shop_id_state", "payload_biz_id_state", "quoted_message_id_state"]) {
    enums[key] = ["absent", "number", "string", "other"];
  }
  for (const [key, allowed] of Object.entries(enums)) {
    if (allowed.includes(input[key])) result[key] = input[key];
  }
  for (const key of ["route_resolved", "route_shop_matches_account", "payload_conversation_matches_route", "payload_to_shop_matches_route", "payload_biz_matches_route", "payload_shop_matches_route", "payload_to_matches_route",
    "url_shop_matches_route", "url_biz_matches_route", "choice_shop_matches_route", "native_attempted", "delivery_uncertain", "client_id_is_uuid", "provider_code_present", "timed_out"]) {
    if (typeof input[key] === "boolean") result[key] = input[key];
  }
  const nativeCodes = new Set(["bad_request", "invalid_request", "invalid_argument", "validation_error", "invalid_parameter", "invalid_params", "param_error", "illegal", "unauthorized", "forbidden", "not_found", "conflict", "rate_limited", "too_many_requests", "internal_error", "service_unavailable", "unknown_error"]);
  if (typeof input.native_error_code === "string") {
    const knownCode = input.provider === "line_personal"
      ? isLineProviderErrorCode(input.native_error_code)
      : /^-?\d{1,12}$/.test(input.native_error_code) || nativeCodes.has(input.native_error_code.toLowerCase());
    if (knownCode) {
      result.native_error_code = input.native_error_code;
    } else {
      result.provider_code_present = true;
    }
  }
  const validationFields = new Set(["sendId", "type", "text", "textV2", "substitution", "mention", "emojis", "packageId", "stickerId", "imageUrl", "contentMessageToken", "items", "file", "chatId", "botId", "conversation_id", "media_url"]);
  const inputFields = Array.isArray(input.validation_fields) ? input.validation_fields
    : typeof input.validation_fields === "string" && input.validation_fields.length <= 300 ? input.validation_fields.split(",") : [];
  const fields = [...new Set(inputFields.filter(field => validationFields.has(field)))].slice(0, 12);
  if (fields.length) result.validation_fields = fields.join(",");
  if (Number.isInteger(input.http_status) && input.http_status >= 100 && input.http_status <= 599) result.http_status = input.http_status;
  if (Number.isFinite(input.provider_duration_ms) && input.provider_duration_ms >= 0 && input.provider_duration_ms <= 300_000) {
    result.provider_duration_ms = input.provider_duration_ms;
  }
  if (Number.isFinite(input.duration_ms) && input.duration_ms >= 0 && input.duration_ms <= 300_000) result.duration_ms = input.duration_ms;
  for (const key of ["queue_duration_ms", "preparation_duration_ms", "provider_request_duration_ms", "confirmation_duration_ms", "total_duration_ms"]) {
    if (Number.isFinite(input[key]) && input[key] >= 0 && input[key] <= 300_000) result[key] = Math.round(input[key]);
  }
  if (Number.isSafeInteger(input.history_request_count) && input.history_request_count >= 0 && input.history_request_count <= 100) result.history_request_count = input.history_request_count;
  for (const key of SEND_DIAGNOSTIC_ID_KEYS) {
    const id = typeof input[key] === "number" || typeof input[key] === "string" ? String(input[key]) : "";
    if (/^\d{1,32}$/.test(id)) result[key] = id;
  }
  for (const key of ["conversation_id", "expected_latest_message_id", "cursor_message_id", "page_offset", "first_message_id", "last_message_id"]) {
    if (typeof input[key] === "string" && /^[a-z0-9._:-]{1,64}$/i.test(input[key])) result[key] = input[key];
    else if (input[key] === null) result[key] = null;
  }
  for (const key of ["page_index", "page_count", "since_ms"]) {
    if (Number.isSafeInteger(input[key]) && input[key] >= 0) result[key] = input[key];
  }
  if (Number.isInteger(input.text_length) && input.text_length >= 0 && input.text_length <= 20_000) result.text_length = input.text_length;
  return result;
}

function safeName(value, fallback) {
  const name = String(value ?? "").trim().toLowerCase();
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) ? name : fallback;
}

export function sanitizeLogText(value, maxLength = 300) {
  return String(value ?? "")
    .replace(/\bhttps?:\/\/[^\s)]+/gi, "[url]")
    .replace(/\b(?:bearer|basic)\s+[^\s,;]+/gi, "[authorization]")
    .replace(/\b(authorization|cookie|hmac_secret|password|secret|token)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/\b[A-Za-z0-9+/_=-]{32,}\b/g, "[redacted]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[email]")
    .replace(/[\r\n\t]+/g, " ")
    .slice(0, maxLength);
}

function errorText(error) {
  return typeof error?.message === "string" && error.message.trim()
    ? error.message
    : String(error ?? "Unknown error.");
}

function errorCode(error, text) {
  const explicit = typeof error?.server_error_code === "string"
    ? error.server_error_code.trim()
    : "";
  if (explicit) return explicit;
  return text.match(/returned\s+[1-5]\d{2}:\s*([A-Za-z][A-Za-z0-9._-]{0,63})/i)?.[1] ?? "";
}

function errorCategory(text, status) {
  if (/not configured|setup is required/i.test(text)) return "not_configured";
  if (/timed out|timeout/i.test(text)) return "timeout";
  if (status === 429 || /429|rate limit/i.test(text)) return "rate_limited";
  if (status === 400 || status === 422) return "invalid_request";
  if (status === 404 || status === 410) return "resource_unavailable";
  if (status === 409) return "conflict";
  if (status === 413) return "attachment_too_large";
  if (status === 415) return "unsupported_type";
  if (status >= 500) return "provider_unavailable";
  if (status === 401 || status === 403 || /unauthorized|forbidden/i.test(text)) return "unauthorized";
  if (/acknowledgement is invalid/i.test(text)) return "invalid_acknowledgement";
  if (/refresh|loading|initializ/i.test(text)) return "provider_not_ready";
  if (/returned [5]\d{2}|unavailable|network|fetch/i.test(text)) return "network";
  return "unknown";
}

const ACCOUNT_IDENTIFIER_KEYS = new Set([
  "provider_account_id", "browser_provider_account_id", "canonical_provider_account_id", "current_provider_account_id", "sender_account_id", "recipient_account_id",
]);

function sanitizeIdentifier(value, key) {
  const text = String(value ?? "").trim();
  // LINE basic IDs start with @. Allow it only as an account prefix,
  // keeping emails and arbitrary free text out of structured identifiers.
  const identifier = ACCOUNT_IDENTIFIER_KEYS.has(key) && text.startsWith("@") ? text.slice(1) : text;
  return /^[-A-Za-z0-9._:+]{1,200}$/.test(identifier) ? text : "[redacted]";
}

export function diagnosticErrorDetails(error) {
  const diagnostics = sanitizeSendDiagnostics(error?.diagnostics) ?? {};
  // Rejections may originate in provider descriptions that echo private input.
  // Keep structured codes and status; never persist that description or stack.
  const providerRejection = diagnostics.failure_kind === "provider_rejection";
  const unreadableResponse = diagnostics.error_name === "SyntaxError";
  const text = providerRejection ? "Provider rejected the request." : unreadableResponse ? "Provider returned an unreadable response." : errorText(error);
  const status = Number(diagnostics.http_status) || Number(error?.http_status) || Number(text.match(/\b([1-5]\d{2})\b/)?.[1]) || null;
  const code = errorCode(error, text);
  const category = errorCategory(text, status);
  return {
    ...diagnostics,
    category: diagnostics.timed_out ? "timeout" : (category === "unknown" && providerRejection ? "provider_rejection" : category),
    ...(status ? { http_status: status } : {}),
    error_type: typeof error?.name === "string" && error.name.trim() ? error.name : "Error",
    error_message: text,
    ...(!providerRejection && !unreadableResponse && typeof error?.stack === "string" && error.stack.trim() ? { error_stack: error.stack } : {}),
    ...(code ? { server_error_code: code } : {}),
    ...(!providerRejection && !unreadableResponse && error?.cause && typeof error.cause?.message === "string"
      ? { cause_message: error.cause.message }
      : {}),
  };
}

export function sanitizeLogDetails(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const sendDiagnostics = sanitizeSendDiagnostics(value) ?? {};
  const details = { ...sendDiagnostics };
  for (const [rawKey, rawValue] of Object.entries(value).slice(0, 32)) {
    const key = safeName(rawKey, "");
    if (Object.hasOwn(sendDiagnostics, key)) {
      continue;
    }
    if (!key || ["validation_fields", "diagnostics", "provider_code_present", "native_error_code", "response_format", "operation", "stage"].includes(key) || SEND_DIAGNOSTIC_ID_KEYS.includes(key) || BLOCKED_DETAIL_KEY.test(key)) continue;
    if (IDENTIFIER_DETAIL_KEYS.has(key) && typeof rawValue === "string") {
      details[key] = sanitizeIdentifier(rawValue, key);
      continue;
    }
    if (RAW_ERROR_DETAIL_LIMITS.has(key) && typeof rawValue === "string") {
      const text = sanitizeLogText(rawValue, RAW_ERROR_DETAIL_LIMITS.get(key));
      if (text) details[key] = text;
      continue;
    }
    if (typeof rawValue === "number" && Number.isFinite(rawValue)) details[key] = rawValue;
    else if (typeof rawValue === "boolean" || rawValue === null) details[key] = rawValue;
    else if (typeof rawValue === "string") {
      const text = sanitizeLogText(rawValue);
      details[key] = /^[a-z0-9._:-]{1,64}$/i.test(text) ? text : "[redacted]";
    }
  }
  return details;
}

export function createLogEntry(value, now = Date.now(), id = crypto.randomUUID()) {
  return {
    id,
    at: new Date(now).toISOString(),
    level: LEVELS.has(value?.level) ? value.level : "info",
    area: safeName(value?.area, "extension"),
    event: safeName(value?.event, "unknown"),
    message: sanitizeLogText(value?.message || value?.event || "Extension event"),
    details: sanitizeLogDetails(value?.details),
    ...(typeof value?.account_key === "string" && value.account_key
      ? { account_key: value.account_key }
      : {}),
  };
}

export function logStorageBytes(value) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

export function availableLogBudget(totalBytes, currentLogBytes, quotaBytes) {
  if (![totalBytes, currentLogBytes, quotaBytes].every(Number.isFinite)) return 0;
  return Math.max(0, Math.min(MAX_LOG_BYTES, quotaBytes - (totalBytes - currentLogBytes) - STORAGE_HEADROOM_BYTES));
}

export function pruneLogs(items, now = Date.now(), maxBytes = MAX_LOG_BYTES) {
  const budget = Number.isFinite(maxBytes) ? Math.max(0, Math.min(MAX_LOG_BYTES, maxBytes)) : 0;
  const cutoff = now - LOG_RETENTION_MS;
  const recent = (Array.isArray(items) ? items : [])
    .filter((item) => Number.isFinite(Date.parse(item?.at)) && Date.parse(item.at) >= cutoff)
    // Include an outbox ID/comma allowance even for entries not queued for upload.
    .map((item) => ({ item, bytes: logStorageBytes(item) + logStorageBytes(item.id ?? "") + 2 }));
  const retained = new Set();
  let bytes = 4; // JSON array brackets for logs and optional upload outbox.
  for (const row of recent) {
    if (!["error", "warn"].includes(row.item.level) || bytes + row.bytes > Math.min(FAILURE_RESERVE_BYTES, budget)) continue;
    retained.add(row.item);
    bytes += row.bytes;
  }
  for (const row of recent) {
    if (retained.has(row.item) || bytes + row.bytes > budget) continue;
    retained.add(row.item);
    bytes += row.bytes;
  }
  return recent.filter(({ item }) => retained.has(item)).map(({ item }) => item);
}

export function logEntryForUpload(entry) {
  return {
    id: entry.id,
    at: entry.at,
    level: entry.level,
    area: entry.area,
    event: entry.event,
    message: entry.message,
    details: entry.details,
    ...(entry.scope === "installation" ? { scope: "installation" } : {}),
  };
}

// Flat, payload-free evidence shared by readiness and failure logs.
export function readinessLogDetails(status, { provider, tabId, accountId, ready = false } = {}) {
  const bool = value => typeof value === "boolean" ? value : null;
  return {
    provider, tab_id: tabId ?? null, surface: status?.surface ?? null,
    account_verified: provider === "shopee"
      ? Boolean(accountId && status?.current_provider_account_id === accountId)
      : Boolean(status?.account_access_verified && status?.accessible_account_ids?.includes(accountId)),
    probe_ok: bool(status?.ok), surface_ready: bool(status?.surface_ready),
    list_ready: bool(status?.list_ready), history_ready: bool(status?.history_ready),
    sender_available: bool(status?.sender_available),
    history_capable: bool(status?.capabilities?.message_recovery),
    realtime_connected: bool(status?.realtime_connected),
    provider_check_outcome: status?.provider_check_outcome ?? null,
    ready,
  };
}

// ponytail: bounded worker-local suppression; restart deliberately records the first observation again.
export function createDetectionLogFilter(now = Date.now) {
  const observations = new Map();
  return (level, area, event, details) => {
    const detection = level === "info" && area === "provider" && event === "account_detected";
    const checkpoint = area === "recovery" && event === "poll_checkpoint" && details.reason_code === "checkpoint_failed";
    const recovery = area === "provider" && event === "recovery_failed" && details.provider === "line_oa"
      && String(details.request_id).startsWith("poll:") && details.consecutive_failures > 0;
    if ((!detection && !checkpoint && !recovery) || !details.provider || !details.provider_account_id) return details;
    const key = JSON.stringify([event, details.provider, details.provider_account_id]);
    const fingerprint = JSON.stringify(detection ? sanitizeLogDetails(details)
      : [details.execution_stage, details.failure_kind, details.http_status, details.error_name, details.timed_out]);
    const previous = observations.get(key);
    const at = now();
    if ((!recovery || details.consecutive_failures > 1) && previous && previous.fingerprint === fingerprint && at - previous.at < 5 * 60_000) {
      previous.suppressed += 1;
      return null;
    }
    observations.delete(key);
    if (observations.size >= 512) observations.delete(observations.keys().next().value);
    observations.set(key, { at, fingerprint, suppressed: 0 });
    return previous?.suppressed ? { ...details, suppressed_count: previous.suppressed } : details;
  };
}
