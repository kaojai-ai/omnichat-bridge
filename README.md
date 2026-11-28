# Omnichat Bridge

![Omnichat Bridge cover](docs/assets/omnichat-bridge.png)

**Omnichat Bridge is an open-source Chrome extension that helps shops stay
available by bringing scattered platform chats into one workflow.**

From an open Chrome chat tab, it **forwards messages** from supported platforms
(including **Shopee** and **LINE Official Account**) to your chosen server, where your team can work from one place WITHOUT taking browser credentials. Since this tool is *open-source*, its code and behavior are transparent for you to review alongside the [Privacy Policy](PRIVACY.md).

It works like a **co-pilot** and requires a **human-in-the-loop**; it is not a hosted bot.

[Install Omnichat Bridge from the Chrome Web Store](https://chromewebstore.google.com/detail/omnichat-bridge/blfmmjdpjoimhnahjbcfimclhgmkjhkn)

> [!IMPORTANT]
> - **NOT affiliated with or endorsed by Shopee, LINE, or any other provider.**
> - ⚠️ RISK: This extension may conflict with provider rules, leading to
>   warnings, restrictions, suspension, or loss of access.
> - You are responsible for evaluating the terms, privacy rules, and risk that apply to your use.

## Why we built it

Shopee told us that applications for Customer Service Apps from individual
third parties and third-party partner platforms have been closed since
November 18, 2024. This means shops cannot rely on getting new official app
access to bring Shopee conversations into one shared customer-service workflow.

![Shopee Agent response stating that applications for Customer Service Apps have been closed since November 18, 2024](docs/assets/shopee-customer-service-app-applications-closed.png)

Omnichat Bridge gives shops a transparent, self-hostable browser-side bridge
instead. It works through an authenticated provider tab in the user's browser;
when optional unattended recovery is enabled, it may open one provider page to
let the user sign in, but it never bypasses login, obtains private API access,
or transfers browser credentials. See [Shopee Open Platform FAQ 56](https://open.shopee.com/faq/56)
for the referenced notice.

## How it works

For assistant-guided setup with any compatible inbox, use the [Omnichat Bridge setup skill](skills/omnichat-bridge-setup/SKILL.md). It follows the [Agent Skills specification](https://agentskills.io/specification) and includes a KaoJai.ai preset. Import the whole skill folder using your assistant’s skill setup instructions.

### LINE Personal (text MVP)

LINE Personal uses an extension-owned connection tab, not the LINE OA website.
Build with `pnpm build` and load `tmp/extension` unpacked. Double-click the
heart in the popup footer to enable hidden features; it turns black. Double-click
it again to hide them. The setting persists on this browser.

Select **LINE Personal** in the provider dropdown to open its connection/setup
page, click **Connect** and approve optional LINE host access, then connect
with the QR/PIN on your phone and copy the detected account ID
into the LINE Personal setup in your server's Admin. Import the resulting
version 3 account configuration to enable forwarding. Do not add an incomplete
LINE Personal entry to `accounts`: account entries still require the verified
ID and server-issued settings. Existing configured LINE Personal accounts also
remain selectable when hidden features are off. Selecting a provider focuses its existing
tab when available.

LINE Personal uses direct HTTPS Talk RPC rather than LINEJS's extra LEGY `/enc`
envelope, which began returning 404 on 18 November 2026
([upstream incident](https://github.com/evex-dev/linejs/issues/280)). TLS and
message E2EE remain enabled. Scoped history/profile/reply clients retain this
transport setting. A temporary HTTP 404/5xx, network or timeout failure retains
session credentials for another Connect attempt; invalid keys, explicit
Disconnect and account mismatch still clear the local session.

Keep Chrome, the connection tab and the computer running. Login credentials and
encryption keys stay in trusted Chrome session storage; restarting Chrome or
updating/reloading the extension requires reconnecting. Configuration exports
contain the bridge signing secret, never LINE login credentials.

This MVP sends and receives text through the existing signed incoming queue,
account-scoped bridge and reply lifecycle. Initial recovery uses the existing
10-conversation / 25-message limit. Attachments and quoted replies are not
advertised. Developer probe tools are excluded from ordinary builds; explicitly
pass `--debug-probe` to the build script for a development artifact.

An isolated OA-to-Personal text roundtrip was verified during development.
Live verification of the complete extension-to-server path, E2EE peers, groups
and media remains pending. This source change does not publish a Store release.

![Omnichat Bridge copies supported chat messages to your server without taking browser credentials](docs/assets/omnichat-bridge-how-it-work.png)

The provider chat stays in the user's browser. The extension reads supported
events from that open chat, stores unsent items locally, and delivers signed
batches over HTTPS. For an optional live reply, your server wakes the connected
extension over WebSocket; the extension sends through the matching provider
conversation and returns success, an error, or an uncertain result. Live replies
use a separate queue for each provider account, so background uploads do not
delay them and replies for the same account remain in order. Extension updates
wait for queued replies to finish before restarting.

For example, a self-hosted deployment may expose neutral endpoints such as:

```text
https://your-server.example.com/omnichat/events
https://your-server.example.com/omnichat/api
```

These are examples only; configure the Bridge with the URLs supplied by your
server.

### Expected configuration

In the extension's **Settings**, import or paste a version 3 configuration:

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

Replace the placeholders with your server-issued values. Use the detected
Shopee **Shop ID** or LINE OA **Basic ID**; include only the accounts you use.
Both URLs must use HTTPS. The extension appends `/ping`, `/tickets`, and
`/control` to `api_url`. The HMAC secret signs server requests and is not a
provider login credential. Keep real configuration private.

Optional account `image_server_url` (required for outgoing attachments) and root
`logs_url` also use HTTPS. The root log destination receives all operational
levels and installation diagnostics. An account `logs_url` overrides the root
for that account; existing account-only configurations remain supported. See the
[shared setup guide](docs/setup.md) for additional fields and legacy Shopee version 2 support.

Settings → **Forward Log** controls automatic diagnostic forwarding to your configured
`logs_url`. Choose the minimum level: **DEBUG**, **INFO** (default), **WARN**, or
**ERROR** forwards that severity and above; **Off** disables automatic forwarding.
Existing On/Off preferences become INFO/Off. Local diagnostics remain available;
**Submit logs** still sends a one-time batch. Forwarding is best effort and uses
the existing bounded upload budget and local retention limits. The backend must
support the signed `forward_level` field for selected DEBUG logs to reach Grafana.

## Demo video

[![Watch the video](https://img.youtube.com/vi/1jhDywbflmg/hqdefault.jpg)](https://youtu.be/1jhDywbflmg)

## A simple analogy

Imagine a helpful assistant sitting beside you 👀. They read the open chat,
write the useful parts in your chosen notebook 📝, and can type a reply when
you ask 📤.

- ✅ The extension is the **bridge** 🌉, a **co-pilot**.
- ❌ This extension is **NOT** the shop, the notebook, or a
remote person holding your keys.

When Chrome is closed, the bridge is closed too. No tiny robot keeps working overnight 🤖💤.

## What we do and do not do

- ✅ DO send messages securely to the server you configure.
- ✅ DO queue unsent messages and retry after the browser returns.
- ❌ NEVER save or transfer provider passwords, cookies, login tokens, or
  browser credentials.
- ❌ NEVER work while Chrome or the required provider page is unavailable.

## Supported providers

| Provider | Status | Guide |
| --- | --- | --- |
| Shopee Seller Chat | Supported | [Setup and behavior](docs/providers/shopee.md) |
| LINE Official Account | Supported | [Shared setup](docs/setup.md) |

The version 3 configuration envelope is shared across provider integrations.
LINE requires version 3; existing Shopee version 2 configurations remain
supported. Both providers use the [same setup flow](docs/setup.md).
Unknown top-level and account fields are ignored, and accounts for providers
without a registered Bridge adapter are skipped. Malformed account records and
malformed accounts for a registered provider remain errors. This release ships
Shopee and LINE OA adapters; a new provider still needs its own adapter, page runtime,
and manifest content-script entry.

## Contributing

Issues and pull requests are welcome. Before changing delivery or reply
behavior, read:

- [Technical debt, architecture, and contracts](docs/technical-debt.md)
- [Message batch contract](docs/payload-contract.md)
- [Shopee provider guide](docs/providers/shopee.md)

Please keep provider adapters isolated, preserve the credential boundary, and
document every contract change.

## Credits

Developed and maintained by [KaoJai.ai](https://kaojai.ai).

<a href="https://kaojai.ai">
  <img src="https://imgsv.kaojai.ai/resources/press/logo/banner/primary-transparent.png" alt="KaoJai.ai logo" width="240">
</a>

## License

[MIT](LICENSE)

### Account access and recovery

The popup and sync select only configured accounts accessible to the current LINE
login. Multiple accessible accounts remain supported. An account sync failure stays
on that account; LINE and Shopee share a compact per-account progress row and a
neutral Retry icon that does not restart other accounts. Pending messages use a
filled-circle × button after the pending count, with confirmation. Detailed counts remain in the status
tooltip. Loading rows also offer Retry to recover an interrupted run, while duplicate active runs are ignored.
Repeated LINE Sync requests reuse the active operation. Idle recovery times out per
account, and rows show whether LINE is connecting, waiting, or checking conversations.
Access checks distinguish a verified empty account list from a failed request. Shared
configuration and existing sync history are retained when browser access changes.

Each configured account has a **Delete** icon in the last column. It removes only
that account's configuration, preserving queued messages and sync history. Changes
appear immediately in Settings and configuration exports. The optional account
field `"enabled": false` remains supported in JSON; omitted `enabled` defaults to On.

A LINE account-specific HTTP 403 pauses that account until the user clicks **Sync**
or its retry button. Account detection and automatic recovery do not retry it;
only successful manual recovery resumes polling. Other accounts sharing the tab
retain their verified session. A confirmed session-wide authentication failure
still invalidates the shared session.

Access-check status belongs to its sync attempt. Cooldown skips and cancellation
settle that attempt without overwriting newer work; verified accounts waiting for
sequential recovery display “Waiting…” rather than “Checking access…”.

### Chrome Web Store releases

Use the manually triggered [publishing workflow](docs/chrome-web-store-release.md)
to build a merged manifest version and submit its ZIP for Google review. One-time
Google service-account linking and keyless GitHub authentication must be configured
first. Submission, review approval and public publication are separate outcomes.
