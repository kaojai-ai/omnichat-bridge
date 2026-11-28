// Shared send preparation and dispatch. Diagnostics exclude payloads and raw
// exceptions; callers may explicitly request a provider-message receipt.
const ERROR_CODES = new Map([
  ["NoE2EEKey", "E2EE_KEY_UNAVAILABLE"],
  ["No E2EEKey", "E2EE_KEY_UNAVAILABLE"],
  ["E2EEKeyMismatch", "E2EE_KEY_MISMATCH"],
  ["Not support E2EE", "RECIPIENT_E2EE_UNSUPPORTED"],
  ["RequestError", "LINE_REQUEST_REJECTED"],
  ["AbortError", "REQUEST_CANCELLED"],
  ["TimeoutError", "REQUEST_TIMEOUT"],
  ["TypeError", "BROWSER_TRANSPORT_OR_RUNTIME_ERROR"],
]);
const PROVIDER_CODES = new Set([
  "ILLEGAL_ARGUMENT", "AUTHENTICATION_FAILED", "EXCESSIVE_ACCESS", "NOT_FOUND",
  "NOT_AVAILABLE_USER", "NOT_AUTHORIZED_DEVICE", "INVALID_MID", "NOT_A_MEMBER",
  "NOT_AUTHORIZED_SESSION", "NOT_AUTHENTICATED", "ABUSE_BLOCK", "NOT_FRIEND",
  "BLOCK_FRIEND", "NOT_ALLOWED_SECONDARY_DEVICE", "FEATURE_RESTRICTED",
  "E2EE_INVALID_PROTOCOL", "E2EE_RETRY_ENCRYPT", "E2EE_RETRY_PLAIN", "E2EE_UPDATE_SENDER_KEY",
  "E2EE_RECREATE_GROUP_KEY", "E2EE_GROUP_TOO_MANY_MEMBERS",
  "E2EE_UPDATE_RECEIVER_KEY", "E2EE_INVALID_ARGUMENT", "E2EE_INVALID_VERSION",
  "E2EE_SENDER_DISABLED", "E2EE_RECEIVER_DISABLED", "E2EE_SENDER_NOT_ALLOWED",
  "E2EE_RECEIVER_NOT_ALLOWED", "E2EE_PRIMARY_NOT_SUPPORT", "MUST_REFRESH_V3_TOKEN",
]);

export function isLineProviderErrorCode(code) {
  return PROVIDER_CODES.has(code);
}

const ENCRYPTION_REQUEST_STAGES = new Map([
  ["getLastE2EEGroupSharedKey", "group_key_lookup"],
  ["getE2EEGroupSharedKey", "group_key_lookup"],
  ["getLastE2EEPublicKeys", "group_member_key_lookup"],
  ["registerE2EEGroupKey", "group_key_registration"],
  ["negotiateE2EEPublicKey", "peer_key_lookup"],
]);

function notify(onStage, stage) {
  // Diagnostic observers must not interrupt or retry a send.
  try { onStage?.(stage); } catch { /* Only diagnostic presentation failed. */ }
}

function failure(status, stage, error, signal) {
  const code = signal?.aborted ? "REQUEST_CANCELLED"
    : ERROR_CODES.get(error?.name) ?? "LINE_REQUEST_FAILED";
  const providerCode = error?.data?.code ?? error?.data?.e?.code;
  // LINEJS includes the RPC name in RequestError, with provider data after it.
  // Keep only the fixed diagnostic stage and leave the wire stage unchanged.
  const requestMethod = stage === "encryption" && error?.name === "RequestError"
    ? /^Request internal failed, ([A-Za-z0-9]+)\(/.exec(error.message)?.[1] : undefined;
  const diagnosticStage = ENCRYPTION_REQUEST_STAGES.get(requestMethod);
  return {
    status, stage, code,
    ...(diagnosticStage ? { diagnostic_stage: diagnosticStage } : {}),
    ...(isLineProviderErrorCode(providerCode) ? { provider_code: providerCode } : {}),
  };
}

function validate({ to, text, signal }) {
  if (typeof to !== "string" || !/^[ucr][a-f0-9]{32}$/i.test(to)
    || typeof text !== "string" || !text.trim() || text.length > 2_000) {
    return { status: "not_dispatched", stage: "preparation", code: "INVALID_MESSAGE" };
  }
  if (signal?.aborted) return { status: "not_dispatched", stage: "preparation", code: "REQUEST_CANCELLED" };
  return null;
}

async function dispatch(base, message, { signal, onStage, receipt = false }, acceptedCode) {
  const stage = "provider_dispatch";
  notify(onStage, stage);
  if (signal?.aborted) return { status: "not_dispatched", stage, code: "REQUEST_CANCELLED" };
  try {
    const result = await base.talk.sendMessage(message);
    notify(onStage, "completed");
    return { status: "accepted", stage: "completed", code: acceptedCode,
      ...(receipt && typeof result?.id === "string" ? { provider_message_id: result.id } : {}) };
  } catch (error) {
    return failure("uncertain", stage, error, signal);
  }
}

/**
 * Encrypt first so a rejected key negotiation is definitively not dispatched.
 * After entering sendMessage, any error is conservatively uncertain. Never
 * downgrade encryption and never automatically retry either phase.
 *
 * @returns {Promise<{status: "accepted" | "not_dispatched" | "uncertain", stage: string, code: string, provider_code?: string, diagnostic_stage?: string}>}
 */
export async function sendEncryptedText(base, { to, text, signal, onStage, receipt = false }) {
  const invalid = validate({ to, text, signal });
  if (invalid) return invalid;
  const stage = "encryption";
  notify(onStage, stage);
  if (signal?.aborted) return { status: "not_dispatched", stage, code: "REQUEST_CANCELLED" };
  let chunks;
  try {
    chunks = await base.e2ee.encryptE2EEMessage(to, text, "NONE");
    if (signal?.aborted) return { status: "not_dispatched", stage, code: "REQUEST_CANCELLED" };
    if (!Array.isArray(chunks) || chunks.length !== 5) {
      return { status: "not_dispatched", stage, code: "INVALID_ENCRYPTED_MESSAGE" };
    }
  } catch (error) {
    return failure("not_dispatched", stage, error, signal);
  }
  // Match LINEJS's encrypted sendMessage branch exactly. Plaintext is omitted
  // once chunks exist, so an unsupported peer cannot trigger a cleartext send.
  return dispatch(base, {
    to,
    contentType: "NONE",
    contentMetadata: { e2eeVersion: "2", contentType: "0", e2eeMark: "2" },
    e2ee: true,
    chunks,
  }, { signal, onStage, receipt }, "ENCRYPTED_TEXT_SEND_ACCEPTED");
}

/**
 * Explicit unsealed mode for a peer known not to support Letter Sealing.
 * This is never an encryption-error fallback: sendEncryptedText does not call
 * this function under any condition.
 */
export async function sendUnsealedText(base, { to, text, signal, onStage, receipt = false }) {
  const invalid = validate({ to, text, signal });
  if (invalid) return invalid;
  return dispatch(base, { to, text, e2ee: false }, { signal, onStage, receipt }, "UNSEALED_TEXT_SEND_ACCEPTED");
}

/** Groups start sealed. An opted-in group may use LINE transport when its
 * member-key lookup explicitly requests it before any send. */
export async function sendPersonalText(base, input) {
  const invalid = validate(input);
  if (invalid) return invalid;
  if (input.to.startsWith("u")) {
    let capability;
    try { capability = await base.talk.negotiateE2EEPublicKey({ mid: input.to }); }
    catch (error) { return failure("not_dispatched", "preparation", error, input.signal); }
    if (capability?.specVersion === -1) return sendUnsealedText(base, input);
    if (capability?.specVersion !== 2) return { status: "not_dispatched", stage: "preparation", code: "RECIPIENT_E2EE_UNSUPPORTED" };
  }
  const result = await sendEncryptedText(base, input);
  if (maySendUnsealedGroup(input, result)) {
    return sendUnsealedText(base, input);
  }
  return result;
}

function maySendUnsealedGroup(input, result) {
  return /^[cr]/i.test(input.to) && input.allowUnsealedGroup === true
    && result.status === "not_dispatched" && result.code === "LINE_REQUEST_REJECTED"
    && result.diagnostic_stage === "group_member_key_lookup" && result.provider_code === "E2EE_RETRY_PLAIN";
}

async function sendUnsealedImage(base, { to, image, filename, signal }) {
  if (signal.aborted) return failure("not_dispatched", "preparation", signal.reason, signal);
  try {
    // OBS's reqseq upload creates the unsealed message for the recipient.
    const { objId } = await base.obs.uploadObjTalk(to, image.type === "image/gif" ? "gif" : "image", image, undefined, filename);
    if (!objId) return { status: "uncertain", stage: "provider_dispatch", code: "LINE_IMAGE_RECEIPT_MISSING" };
    return { status: "accepted", stage: "completed", ...(/^\d{1,32}$/.test(objId) ? { provider_message_id: objId } : {}) };
  } catch (error) {
    return failure("uncertain", "provider_dispatch", error, signal);
  }
}

export async function sendPersonalImage(base, input) {
  const { to, image, signal } = input;
  const extension = new Map([["image/jpeg", "jpg"], ["image/png", "png"], ["image/gif", "gif"], ["image/webp", "webp"]]).get(image?.type);
  if (typeof to !== "string" || !/^[ucr][a-f0-9]{32}$/.test(to) || !extension || !image.size || image.size > 10 * 1024 * 1024) {
    return { status: "not_dispatched", stage: "preparation", code: "INVALID_IMAGE" };
  }
  if (signal.aborted) return failure("not_dispatched", "preparation", signal.reason, signal);
  const filename = `image.${extension}`;
  if (to.startsWith("u")) {
    let capability;
    try { capability = await base.talk.negotiateE2EEPublicKey({ mid: to }); }
    catch (error) { return failure("not_dispatched", "preparation", error, signal); }
    if (capability?.specVersion === -1) return sendUnsealedImage(base, { ...input, filename });
    if (capability?.specVersion !== 2) return { status: "not_dispatched", stage: "preparation", code: "RECIPIENT_E2EE_UNSUPPORTED" };
  }
  if (to.startsWith("r")) return { status: "not_dispatched", stage: "preparation", code: "RECIPIENT_E2EE_UNSUPPORTED" };
  const sendMessage = base.talk.sendMessage.bind(base.talk);
  let dispatched = false;
  // This client belongs to this command. Observe the send separately from OBS
  // staging and suppress the SDK's implicit retry on an E2EE rejection.
  base.talk.sendMessage = (message) => {
    signal.throwIfAborted();
    dispatched = true;
    return sendMessage({ ...message, e2ee: true });
  };
  try {
    const result = await base.obs.uploadMediaByE2EE({ data: image, filename, oType: extension === "gif" ? "gif" : "image", to });
    return { status: "accepted", stage: "completed", ...(typeof result?.id === "string" ? { provider_message_id: result.id } : {}) };
  } catch (error) {
    if (dispatched) return failure("uncertain", "provider_dispatch", error, signal);
    const result = failure("not_dispatched", "encryption", error, signal);
    if (maySendUnsealedGroup(input, result)) return sendUnsealedImage(base, { ...input, filename });
    return result;
  }
}
