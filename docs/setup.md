# Setup: Shopee and LINE OA

Both providers use the same popup and configuration flow.

1. Install the extension from the Chrome Web Store, or enable Developer mode
   at `chrome://extensions`, run `pnpm install --frozen-lockfile` and `pnpm build`,
   then load `tmp/extension/`. Do not load the source `extension/` folder:
   LINE Personal requires the bundled client produced by the build.
2. Sign in to [Shopee Seller Centre](https://seller.shopee.co.th/) and open its
   Chat panel, or sign in to [LINE OA Chat](https://chat.line.biz/).
3. Open the extension, accept the transfer disclosure, and open **Settings**.
4. Import or paste your server-issued configuration, then select **Save
   configuration**. Approve site access if Chrome asks. You can also select
   **Sync messages** from the provider chat to request access again.

If you decline access, the configuration is still saved. Additional server and
provider hosts use optional Chrome permissions. For LINE Personal, **Connect
LINE** or **Reconnect now** requests access to LINE before connecting. For a
regional Shopee account, select Shopee in the popup to approve the seller sites
for your configured markets.

Refresh provider tabs after updates when their page scripts need new behavior.
Shopee's content bridge can also reattach without a full page refresh. Chrome
and the relevant signed-in provider page must remain available.

## Configuration

```json
{
  "version": 3,
  "logs_url": "https://your-server.example.com/omnichat/logs",
  "accounts": [
    {
      "provider": "shopee",
      "provider_account_id": "123456789",
      "events_url": "https://your-server.example.com/omnichat/events",
      "api_url": "https://your-server.example.com/omnichat/api",
      "hmac_secret": "replace-with-server-issued-secret"
    },
    {
      "provider": "line_oa",
      "provider_account_id": "@example",
      "events_url": "https://your-server.example.com/omnichat/events",
      "api_url": "https://your-server.example.com/omnichat/api",
      "hmac_secret": "replace-with-server-issued-secret"
    }
  ]
}
```

Replace all examples with values from your server administrator. Each
`provider` / `provider_account_id` pair must be unique and match a detected
account: Shopee uses the Shop ID, LINE uses its Basic ID (normalized with `@`).
Shopee sync uses only the currently signed-in shop; LINE can sync multiple
accessible configured accounts.

For LINE Personal, `allow_unsealed_group_ids` is an optional list on the
account configuration. For a listed group, the Bridge can send over HTTPS
without LINE Letter Sealing when LINE explicitly requests it during group
member-key lookup. Other encryption errors stop the send. Include only groups
whose owners have approved unsealed sends.

LINE Personal uses the scoped `api_url` for signed media upload grants and
uploads bytes directly to KaoJai storage. Supported images are limited to
10 MiB. Videos, audio and files are limited to 25 MiB each. If an attachment
cannot be processed, the message appears as unsupported in KaoJai.

| Field | Meaning |
| --- | --- |
| `events_url` | HTTPS batch receiver; its path is server-defined. |
| `api_url` | HTTPS base; the bridge appends `/ping`, `/tickets`, `/control`. |
| `hmac_secret` | Server-issued signing secret, not a provider login token. |
| `image_server_url` | Optional HTTPS media origin; required for outgoing attachments. |
| `logs_url` | Optional root HTTPS receiver for all sanitized operational logs; an account value overrides it for that account. |

LINE also preserves optional server-issued `canonical_provider_account_id`,
`bot_id`, `tenant_id`, and `user_id`. Do not substitute these for the Basic ID.
Version 2 is legacy Shopee-only configuration using `commands_url` instead of
`api_url`; LINE requires version 3. Unsupported provider entries are skipped;
malformed supported entries are rejected. Unrecognized fields are discarded.

Server URLs are used as configured. Import a replacement configuration to change
servers; the extension does not automatically migrate endpoints.

Initial sync covers the last 1 day. Later polling and reconnect recovery use
the saved checkpoint, capped at the last 5 days even with a missing or stale
cursor.

Recovery runs independently for each provider account. A Shopee reconnect does
not start a LINE scan, and slow Shopee recovery does not hold up LINE recovery. Page initialization, provider reconnects, and verified session changes
can request recovery; switching tabs or focusing Chrome does not start a scan.
Shopee recovery uses the verified signed-in shop. LINE recovery includes every
accessible configured account, even when a different account is visible in the
tab.

**Sync messages** requests a fresh recovery pass while keeping saved checkpoints
and queued messages. It does not erase sync progress or restart a full history
import. Requests for an account already syncing are coordinated with its current
pass instead of starting duplicate scans.

Set `history_days` to an integer from 1 to 366. The top-level value sets
the default for every account. An entry in `accounts` can override it.
For a seven-day import on selected accounts only, omit the top-level value
and add `"history_days": 7` to each selected account. Other accounts use normal sync.
`history_conversation_ids`, when supplied, must contain unique nonempty strings
and requires top-level `history_days`. Historical capture remains provider-dependent.

Saving/importing replaces the account list. Export includes HMAC secrets;
keep it private and never commit real configuration. See the
[payload contract](payload-contract.md) and [privacy policy](../PRIVACY.md).
