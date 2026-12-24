import assert from "node:assert/strict";
import test from "node:test";

import { accountOrigins, findAccountConfig, historySinceMs, historySyncSettings, validateConfigFile } from "../extension/lib/config.js";

test("accepts legacy v2 configurations with only commands_url", () => {
  const config = validateConfigFile({
    version: 2,
    accounts: [{
      provider: "shopee",
      provider_account_id: "123",
      events_url: "https://collector.example.com/omnichat/events",
      commands_url: "https://admin.example.com/omnichat/tickets",
      control_url: "https://admin.example.com/omnichat/control",
      image_server_url: "https://images.example.com",
      logs_url: "https://logs.example.com/omnichat/logs",
      hmac_secret: "local-secret",
    }],
  });

  assert.equal(config.accounts[0].image_server_url, "https://images.example.com/");
  assert.equal(config.accounts[0].logs_url, "https://logs.example.com/omnichat/logs");
  assert.equal(Object.hasOwn(config.accounts[0], "control_url"), false);
  assert.deepEqual(accountOrigins(config), [
    "https://collector.example.com/omnichat/events",
    "https://admin.example.com/omnichat/tickets",
    "https://images.example.com/",
    "https://logs.example.com/omnichat/logs",
  ]);
});

test("accepts v3 configurations with an account-scoped api_url and no commands_url", () => {
  const config = validateConfigFile({
    version: 3,
    accounts: [{
      provider: "shopee",
      provider_account_id: "123",
      events_url: "https://collector.example.com/omnichat/events/shopee/tenant-1/123",
      api_url: "https://admin.example.com/api/omnichat/shopee/tenant-1/123",
      image_server_url: "https://images.example.com",
      hmac_secret: "local-secret",
    }],
  });

  assert.deepEqual(config.accounts[0], {
    provider: "shopee",
    provider_account_id: "123",
    events_url: "https://collector.example.com/omnichat/events/shopee/tenant-1/123",
    api_url: "https://admin.example.com/api/omnichat/shopee/tenant-1/123",
    image_server_url: "https://images.example.com/",
    hmac_secret: "local-secret",
  });
  assert.deepEqual(accountOrigins(config), [
    "https://collector.example.com/omnichat/events/shopee/tenant-1/123",
    "https://admin.example.com/api/omnichat/shopee/tenant-1/123",
    "https://images.example.com/",
  ]);
});

test("v3 configurations require api_url", () => {
  assert.throws(() => validateConfigFile({
    version: 3,
    accounts: [{
      provider: "shopee",
      provider_account_id: "123",
      events_url: "https://collector.example.com/omnichat/events",
      hmac_secret: "local-secret",
    }],
  }), /API URL must use HTTPS/);
});

test("image server URL must use HTTPS", () => {
  assert.throws(() => validateConfigFile({
    version: 2,
    accounts: [{
      provider: "shopee",
      provider_account_id: "123",
      events_url: "https://collector.example.com/omnichat/events",
      commands_url: "https://admin.example.com/omnichat/tickets",
      image_server_url: "http://images.example.com",
      hmac_secret: "local-secret",
    }],
  }), /Image server URL must use HTTPS/);
});

test("logs URL must use HTTPS", () => {
  assert.throws(() => validateConfigFile({
    version: 2,
    accounts: [{
      provider: "shopee",
      provider_account_id: "123",
      events_url: "https://collector.example.com/omnichat/events",
      commands_url: "https://admin.example.com/omnichat/tickets",
      logs_url: "http://logs.example.com/omnichat/logs",
      hmac_secret: "local-secret",
    }],
  }), /Logs URL must use HTTPS/);
});

test("imports shared configurations without rejecting unsupported provider entries", () => {
  const config = validateConfigFile({
    version: 2,
    generated_by: "admin",
    accounts: [
      {
        provider: "line_oa",
        provider_account_id: "channel-1",
        tenant_id: "tenant-1",
        bot_id: "bot-1",
        sync_key_url: "https://sync.example.com/v3",
        hmac_secret: "line-secret",
      },
      {
        provider: "shopee",
        provider_account_id: "shop-1",
        events_url: "https://collector.example.com/events",
        commands_url: "https://admin.example.com/tickets",
        hmac_secret: "shopee-secret",
        provider_specific_extra: "ignored",
      },
      {
        provider: "future_provider",
        provider_account_id: "future-1",
        arbitrary: "ignored",
      },
    ],
  });

  assert.deepEqual(config, {
    version: 2,
    accounts: [{
      provider: "shopee",
      provider_account_id: "shop-1",
      events_url: "https://collector.example.com/events",
      commands_url: "https://admin.example.com/tickets",
      hmac_secret: "shopee-secret",
    }],
  });
});

test("delegates validation and origins to a registered provider adapter", () => {
  const previous = globalThis.OmnichatProviderAdapters;
  globalThis.OmnichatProviderAdapters = {
    get(provider) {
      return provider === "line_oa"
        ? {
          validateConfig(value) {
            return {
              provider: "line_oa",
              provider_account_id: String(value.provider_account_id).trim(),
              endpoint_url: String(value.endpoint_url).trim(),
              hmac_secret: String(value.hmac_secret).trim(),
            };
          },
          configOrigins(account) {
            return [account.endpoint_url];
          },
        }
        : null;
    },
  };

  try {
    const config = validateConfigFile({
      version: 2,
      accounts: [{
        provider: "line_oa",
        provider_account_id: "channel-1",
        endpoint_url: "https://line.example.com/events",
        hmac_secret: "line-secret",
        unused_field: "ignored",
      }],
    });
    assert.deepEqual(accountOrigins(config), ["https://line.example.com/events"]);
    assert.deepEqual(config.accounts[0], {
      provider: "line_oa",
      provider_account_id: "channel-1",
      endpoint_url: "https://line.example.com/events",
      hmac_secret: "line-secret",
    });
  } finally {
    if (previous === undefined) delete globalThis.OmnichatProviderAdapters;
    else globalThis.OmnichatProviderAdapters = previous;
  }
});

test("keeps optional history_days and conversation ids from the configuration file", () => {
  const conversationId = "580433e9-90f9-49cb-a68d-e9f16f7e0a88";
  const config = validateConfigFile({
    version: 3,
    history_days: 35,
    history_conversation_ids: [`  ${conversationId}  `],
    accounts: [{
      provider: "shopee",
      provider_account_id: "123",
      events_url: "https://collector.example.com/omnichat/events",
      api_url: "https://admin.example.com/api/omnichat",
      hmac_secret: "local-secret",
    }],
  });

  assert.equal(config.history_days, 35);
  assert.deepEqual(config.history_conversation_ids, [conversationId]);
  const now = new Date(2026, 8, 29, 16, 46, 0, 0).getTime();
  const since = new Date(historySinceMs(35, now));
  assert.equal(since.getFullYear(), 2026);
  assert.equal(since.getMonth(), 7);
  assert.equal(since.getDate(), 25);
  assert.equal(since.getHours(), 0);
});

test("rejects a history window that is not a whole number of days", () => {
  const account = {
    provider: "shopee",
    provider_account_id: "123",
    events_url: "https://collector.example.com/omnichat/events",
    api_url: "https://admin.example.com/api/omnichat",
    hmac_secret: "local-secret",
  };
  assert.throws(() => validateConfigFile({
    version: 3,
    history_days: 35.5,
    accounts: [account],
  }), /history_days must be a whole number of days/);
  assert.throws(() => validateConfigFile({
    version: 3,
    history_conversation_ids: ["conversation-1"],
    accounts: [account],
  }), /history_days is required/);
});

test("regional account config survives import while unsupported countries are rejected", () => {
  const account = { provider: "shopee", provider_account_id: "123", country: "my", events_url: "https://collector.example/events", api_url: "https://api.example/", hmac_secret: "test" };
  assert.equal(validateConfigFile({ version: 3, accounts: [account] }).accounts[0].country, "MY");
  assert.equal(validateConfigFile({ version: 3, accounts: [{ ...account, country: "tw" }] }).accounts[0].country, "TW");
  assert.throws(() => validateConfigFile({ version: 3, accounts: [{ ...account, country: "US" }] }), /Unsupported Shopee account country/);
});

test("root logs URL is preserved, requires HTTPS, and requests its origin", () => {
  const config = validateConfigFile({ version: 3, logs_url: "https://logs.example.com/ingress", accounts: [] });
  assert.equal(config.logs_url, "https://logs.example.com/ingress");
  assert.deepEqual(accountOrigins(config), ["https://logs.example.com/ingress"]);
  assert.throws(() => validateConfigFile({ version: 3, logs_url: "http://logs.example.com", accounts: [] }), /HTTPS/);
});


test("ignores the retired LINE Personal setup flag", () => {
  assert.deepEqual(validateConfigFile({ version: 3, features: { line_personal: true }, accounts: [] }), { version: 3, accounts: [] });
});


test("account enabled survives JSON round trips without changing legacy defaults", () => {
  const account = { provider: "shopee", provider_account_id: "one", events_url: "https://example.com/events",
    api_url: "https://example.com/api", hmac_secret: "secret" };
  for (const enabled of [true, false]) {
    const config = validateConfigFile({ version: 3, accounts: [{ ...account, enabled }] });
    assert.equal(validateConfigFile(JSON.parse(JSON.stringify(config))).accounts[0].enabled, enabled);
  }
  assert.equal(Object.hasOwn(validateConfigFile({ version: 3, accounts: [account] }).accounts[0], "enabled"), false);
  for (const enabled of ["false", 0, null]) {
    assert.throws(() => validateConfigFile({ version: 3, accounts: [{ ...account, enabled }] }), /enabled must be a boolean/);
  }
});

test("provider adapter normalization retains the account's enabled choice", () => {
  const previous = globalThis.OmnichatProviderAdapters;
  globalThis.OmnichatProviderAdapters = { get: provider => provider === "line_oa"
    ? { validateConfig: value => ({ provider, provider_account_id: value.provider_account_id }) } : null };
  try {
    const config = validateConfigFile({ version: 3, accounts: [{ provider: "line_oa", provider_account_id: "@one", enabled: false }] });
    assert.equal(validateConfigFile(JSON.parse(JSON.stringify(config))).accounts[0].enabled, false);
  } finally {
    if (previous === undefined) delete globalThis.OmnichatProviderAdapters;
    else globalThis.OmnichatProviderAdapters = previous;
  }
});

test("account history overrides the default without changing other accounts", () => {
  const shop = {
    provider: "shopee",
    provider_account_id: "123",
    events_url: "https://collector.example.com/events",
    api_url: "https://admin.example.com/api",
    hmac_secret: "local-secret",
  };
  const file = {
    version: 3,
    accounts: [{ ...shop, history_days: 7 }, { ...shop, provider_account_id: "456" }],
  };
  const config = validateConfigFile(file);
  assert.equal(historySyncSettings(config, findAccountConfig(config, shop)).days, 7);
  assert.equal(historySyncSettings(config, config.accounts[1]), null);
  const defaults = validateConfigFile({ ...file, history_days: 30, history_conversation_ids: ["chat"] });
  assert.deepEqual(historySyncSettings(defaults, defaults.accounts[0]), { days: 7, conversation_ids: ["chat"] });
  assert.equal(historySyncSettings(defaults, defaults.accounts[1]).days, 30);
  assert.throws(() => validateConfigFile({ ...file, accounts: [{ ...shop, history_days: 367 }] }), /history_days/);
});
