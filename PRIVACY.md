# Privacy Policy

_Last updated: October 19, 2026_

Omnichat Bridge is an open-source Chrome extension. It bridges a
provider chat open in the user's browser with the HTTPS or WSS server that the
user configures. This policy describes the extension's own handling of data.

## Data the extension handles

With the user's explicit in-extension consent, the extension handles only the
data needed to provide its bridge function:

- provider account and customer display names, profile identifiers, avatars,
  and provider account IDs;
- chat messages, message timestamps, message IDs, supported media links, and
  outgoing attachment bytes;
- provider-page activity needed to detect supported chat events; and
- the user's device label, installation ID, provider connection health,
  bridge configuration, consent record, sync cursor, local delivery
  queue, and safe operational logs.

The extension uses this data only to sync supported chat events, avoid sending
duplicates, show status to the user, and send user-authorized commands through
the open provider chat.

## Where data goes

Chat data is sent only to the HTTPS or WSS destination server explicitly
configured by the user. The extension signs its requests with the locally
stored HMAC secret. It does not send that secret to the configured server as
message data.

If the user adds an optional `logs_url`, the extension also sends sanitized
operational logs to that configured HTTPS destination in signed batches.
After account setup is initialized, the installation-local **Forward Log** switch
(default on) enables best-effort background uploads. It can be turned off in
Settings without deleting local diagnostics. **Submit logs** sends a one-time
batch of retained eligible logs even when automatic forwarding is off. Uploads
yield to messaging and recovery; unavailable networks, retention limits, or a
closed browser can prevent delivery. Verbose debug logs remain local.
These logs describe extension lifecycle, provider readiness, sync progress,
queue counts, delivery status, errors, provider account identifiers (including
LINE IDs beginning with `@`), message and conversation identifiers, recovery
request IDs, and numeric provider routing identifiers needed for diagnostics.
These identifiers remain visible in local logs, support exports, and optional
log uploads so support can correlate operations across accounts and attempts.
They do not include chat content,
provider credentials, cookies, login tokens, request headers, HMAC secrets,
or full request URLs.

The extension routes chat data to configured destinations rather than a fixed
central collector. The owner of the configured destination controls retention,
access, and privacy practices.

## What the extension does not collect

The extension does not collect provider passwords or browser cookies. LINE
Personal uses its sign-in token and encryption keys locally to communicate with
LINE. The extension does not send those credentials to configured sync
destinations or include them in logs or exports. It does not separately collect browsing
history, location, payment, or health records; chat content may itself contain
information users share in conversations. It does not sell user data, use it for advertising, or use
it for creditworthiness or lending decisions.

## Storage and deletion

The extension stores its configuration, a small temporary delivery queue, and
operational logs in Chrome's local extension storage on the user's device.
LINE Personal sign-in data stays in the extension's database in the Chrome
profile so the connection page can resume after a browser restart. Disconnecting
LINE clears that session. Erasing local data or withdrawing consent clears all
saved LINE Personal sessions.
Operational logs expire after 48 hours. Logs and their optional upload outbox
have a combined budget of up to 4 MiB, reduced further when other extension data
uses Chrome storage. The extension reserves 1 MiB of Chrome's quota for other
operations. Older logs can be removed before 48 hours when the budget is full;
recent warnings/errors receive a reserved share. Repetitive routine detection
chatter is suppressed. Users can delete all local configuration, consent,
queued data, cursors, and logs from the extension settings, or remove the
extension. Queued data is removed after a successful delivery where supported
by the configured destination.

## Consent and choices

The extension requires an explicit checkbox consent before it starts syncing.
Users may decline consent, delete all local extension data, or remove the
extension at any time. Use the extension only with provider accounts and data
the user is authorized to access.

## Provider rules

Omnichat Bridge is not affiliated with or endorsed by Shopee, LINE, or
any other provider. Browser-assisted access may conflict with provider terms
or cause warnings, restrictions, or suspension. The account owner accepts that
risk and is responsible for evaluating the applicable rules and laws.

## Changes and contact

We will update this policy when the extension's data practices change. The
current source and issue tracker are available at
<https://github.com/kaojai-ai/omnichat-bridge>.
