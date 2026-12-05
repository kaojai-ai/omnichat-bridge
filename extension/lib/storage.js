export const STORAGE = {
  config: "config",
  consent: "local_consent",
  detectedAccounts: "detected_accounts",
  customerMetadata: "customer_metadata_v1",
  installationId: "installation_id",
  forwardLog: "forward_log",
  logForwardState: "log_forward_state",
  deviceName: "device_name",
  pending: "pending_messages",
  shopeeReplyReceipts: "shopee_reply_receipts_v1",
  status: "status",
  targetCursor: "target_sync_cursor",
  lastResumeSyncAt: "last_resume_sync_at",
  scanState: "sync_scan_state",
  deliveryRetry: "delivery_retry_state",
  live: "live_status",
  commandTab: "command_tab",
  unattendedRecovery: "unattended_recovery",
  providerRecoveryTabs: "provider_recovery_tabs",
  pollingOwners: "polling_owners",
  language: "language",
  serverInitialized: "server_initialized",
  logs: "operational_logs",
  logOutbox: "operational_log_outbox",
  logUploadEnabled: "operational_log_upload_enabled",
  extensionUpdate: "extension_update"
};

export const LEGACY_STORAGE = {
  detectedAccount: "detected_account",
};

export const readStorage = (keys) => chrome.storage.local.get(keys);
export const writeStorage = (values) => chrome.storage.local.set(values);

function normalizeDetectedAccount(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const provider = typeof value.provider === "string" ? value.provider.trim() : "";
  const providerAccountId = typeof value.provider_account_id === "string"
    || typeof value.provider_account_id === "number"
    ? String(value.provider_account_id).trim()
    : "";
  if (!provider || !providerAccountId) return null;
  return {
    ...value,
    provider,
    provider_account_id: providerAccountId,
  };
}

export function mergeDetectedAccounts(existing, incoming, { refreshMetadata = false } = {}) {
  const merged = [];
  const indexes = new Map();
  for (const value of [
    ...(Array.isArray(existing) ? existing : []),
    ...(Array.isArray(incoming) ? incoming : []),
  ]) {
    const account = normalizeDetectedAccount(value);
    if (!account) continue;
    const key = `${account.provider}:${account.provider_account_id}`;
    const index = indexes.get(key);
    if (index === undefined) {
      indexes.set(key, merged.length);
      merged.push(account);
    } else {
      const previous = merged[index];
      merged[index] = { ...previous, ...account };
      for (const field of ["display_name", "avatar_url"]) {
        if ((!refreshMetadata && previous[field]) || !account[field]) {
          if (previous[field]) merged[index][field] = previous[field];
          else delete merged[index][field];
        }
      }
    }
  }
  return merged;
}

function supportsAccountDetection(provider) {
  const adapter = globalThis.OmnichatProviderAdapters?.get(provider);
  return adapter ? adapter.supports("account_detection") : provider === "shopee";
}

export async function resetDetectedAccountsFromConfig() {
  const stored = await readStorage([STORAGE.config]);
  const accounts = Array.isArray(stored[STORAGE.config]?.accounts)
    ? stored[STORAGE.config].accounts
      .filter((account) => {
        const provider = typeof account?.provider === "string" ? account.provider.trim() : "";
        return provider
          && supportsAccountDetection(provider)
          && String(account.provider_account_id ?? "").trim();
      })
      .map((account) => ({
        provider: account.provider.trim(),
        provider_account_id: String(account.provider_account_id).trim(),
        ...(account.country ? { country: account.country } : {}),
      }))
    : [];
  if (!accounts.length) return false;
  await writeStorage({ [STORAGE.detectedAccounts]: accounts });
  return true;
}

export function readAccountState(container, key, fallback) {
  return key && container?.version === 2 && container.accounts?.[key] !== undefined
    ? container.accounts[key]
    : fallback;
}

export function writeAccountState(container, key, value) {
  return {
    version: 2,
    accounts: {
      ...(container?.version === 2 ? container.accounts : {}),
      [key]: value,
    },
  };
}

export function hasLocalConsent(consent) {
  return Boolean(consent?.accepted_at && consent?.policy_version === 2);
}

export async function installationId() {
  const stored = await readStorage([STORAGE.installationId]);
  if (stored[STORAGE.installationId]) return stored[STORAGE.installationId];
  const value = crypto.randomUUID();
  await writeStorage({ [STORAGE.installationId]: value });
  return value;
}

export function normalizeDeviceName(value) {
  return typeof value === "string" ? value.trim().slice(0, 80) : "";
}

const DEVICE_NAME_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

export function generateDeviceName() {
  const random = new Uint8Array(6);
  crypto.getRandomValues(random);
  return `NODE_${Array.from(random, (value) => DEVICE_NAME_ALPHABET[value % DEVICE_NAME_ALPHABET.length]).join("")}`;
}
