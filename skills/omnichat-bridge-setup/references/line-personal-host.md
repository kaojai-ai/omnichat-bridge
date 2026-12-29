# LINE Personal on a dedicated Linux host

## Prepare the browser

Use a dedicated, unprivileged user, a persistent profile, a private display and an authenticated viewer. Use an unpacked-extension-capable Chrome for Testing build with its sandbox enabled. Keep the extension path and profile stable across upgrades. Loading a second copy at a different path can create a different ID with independent login storage.

On Porjai use the system unit `porjai-omnichat-chrome.service` and the private viewer available to `porjai-omnichat-view`. Other profiles may be test profiles. Use the [pairing and inbox guide](line-personal.md) to connect the correct account. **Connected locally** still needs matching inbox configuration.

## Upgrade an existing Porjai service

The [provisioning script](../../../scripts/provision-line-personal.sh) targets this existing systemd service, its user `porjai-omnichat` and its extension path `/opt/porjai-omnichat/extension`. It requires Bash, Python 3, coreutils, diffutils and systemd with mount namespace support. Use reviewed source on a trusted host. From the repository root run the following as the development user.

```bash
pnpm install --frozen-lockfile
pnpm build
bash scripts/provision-line-personal.sh check tmp/extension
bash scripts/provision-line-personal.sh status
```

The service must already be enabled at boot. Inspect existing drop-ins for conflicting mounts or forced LINE URLs before switching. Pause polling with **Pause sync** if needed. Closing a tab alone does not persist a pause. During an agreed restart window run the command below. It restarts all tabs in the dedicated browser.

```bash
sudo bash scripts/provision-line-personal.sh install tmp/extension
```

The script stages a root-owned copy under /opt and installs a service-only read-only bind mount at the existing extension path. It sets restart on exit with a five-second delay. It leaves the original extension and profile in place. It checks the mounted background script and attempts rollback on activation failure. Check the loaded version in chrome://extensions after restart. For a subsequent upgrade, use install again with the new build. A failed activation restores the previous managed mount. To return to the original base service, run the following in a restart window. Earlier base builds may automatically resume a saved login even if polling was paused in a newer version. Disabled builds remain on disk for inspection.

```bash
sudo bash scripts/provision-line-personal.sh rollback
```

For another Linux host, provision an equivalent supervised service with a fixed profile and extension path. Use the same systemd restart policy. The extension owns opening the saved session at startup and on the minute alarm. A hardcoded startup URL is unnecessary.

## Enable and verify recovery

1. In the dedicated profile open Bridge → LINE Personal. Confirm the account and server, finish initialization and grant LINE access. Select **Recover provider tabs automatically**. This preference covers other configured providers too. Open each existing setup session once after upgrading so Bridge records its verified account. Legacy setup sessions can be inferred only with one configured LINE account.
2. Verify the authorized log destination and set **Forward Log** to **INFO** in settings. This includes installation-wide diagnostics. Keep exports private. The monitor requires local consent, initialized server settings, enabled account and recovery opt-in. It never grants permissions or scans a QR.
3. Check the latest successful poll on the page. The latest batch time and pending count describe capture, not confirmed server delivery. With another blank tab open, close the LINE tab. Within approximately one alarm period expect a background tab, then a successful poll. Verify `personal_missing`, `personal_opened` and the first `personal_healthy` or `personal_catching_up` with the same request_id in Logs and at the log receiver. Verify a controlled inbound message and reply with the account owner.
4. Select **Pause sync** and wait for Paused before closing the page. The pause applies to both setup and account tabs for the verified LINE account. The saved checkpoint and sign-in survive restarts. Already queued messages can still drain. Verify no automatic reopen for two alarm cycles. To resume, reopen the same LINE page and choose **Reconnect LINE**. **Delete local account** erases that session and checkpoint.
5. With recovery enabled, 220 seconds of repeated failures or a non-advancing message revision triggers a reload attempt. One slow page with ongoing preparation gets up to ten minutes. Retries do not extend this deadline. Missing page heartbeats get a four-minute grace period after detection. Repairs back off from one to 30 minutes. Avoid duplicate tabs. Resolve `personal_attention` or `personal_login_required` privately in the viewer. A revoked login requires phone approval.

## Diagnose delays and silence

Use request_id to group recovery events. Compare poll_age_ms, capture_age_ms, capture_ms, batch_size and pending_at_capture with delivery failures. A full provider page with messages older than one minute is a catch-up hint. Quiet inboxes can have old messages and fresh polls. Recent history covers up to ten conversations with 25 messages each. Ongoing polling resumes from the saved revision. Both paths use ordered batch capture, with up to four preparations per page in parallel. Missing normalized messages and failed or incomplete queue acknowledgements leave the poll checkpoint unchanged. Repeated normalization failures require investigation of the affected provider event. Do not advance the checkpoint manually.

From 1.0.35 a quiet 180-second sync timeout triggers a LINE profile check. A matching account keeps replies available while the next poll uses the same checkpoint. `personal_idle` confirms sign-in only. Verify incoming traffic with a completed poll and a controlled message. Unattended sessions skip the reload prompt.

Healthy, idle and catching-up sessions emit INFO approximately every five minutes. Configure an independent receiver alert for missing heartbeats (for example 15 minutes during scheduled operation), sustained catch-up or repeated repair failures. Suppress alerts for planned pauses. A stopped host cannot send its own outage log. Check service status and the private journal with `journalctl -u porjai-omnichat-chrome.service --since '30 minutes ago'`. Never share QR codes, PINs, signing secrets or raw customer data.

## Detect a mixed-version upgrade

A login can succeed while an older background worker keeps returning a single cursor for a whole page. Repeated delivery of the same page with no successful poll is the signature. Inspect the poll time, latest message timestamp, and delivery logs together. Keep the saved session and checkpoint. For older unpacked builds, enable Developer mode in the dedicated Chrome profile, reload the trusted Bridge from chrome://extensions and reopen LINE Personal. Check for an advancing poll and a drained pending queue.

From 1.0.30 the built manifest points to a worker URL specific to the release. The page uses bulk capture when the worker advertises batch acknowledgements. With a legacy worker the same pipeline verifies individual acknowledgements. A missing advertised count produces queue_protocol_mismatch. Search the log receiver by request_id for the failing stage, attempt, reason_code and version. The local queue acknowledges capture before server delivery.
