---
name: omnichat-bridge-setup
description: Install, configure, and verify Omnichat Bridge in Chrome for LINE Personal, Shopee Seller Chat, or LINE Official Account. Use for guided setup and troubleshooting on a workstation, cloud desktop, VPS, or VM with any compatible unified inbox.
---

# Set up Omnichat Bridge

Do the setup in the user's browser when you have control. Ask only for decisions or actions you cannot take, such as choosing an unknown host or account, approving data transfer, signing in, or scanning a QR. Ask for one action at a time. Use the user's language and keep each update to one or two short sentences. For example, “Chrome is ready. Open LINE on your phone so we can connect it.”

Show a cropped screenshot in chat at the main checkpoints: Bridge installed, the next screen the user needs to act on, and the final connection or test result. Use the live desktop when available. Crop or redact customer data, configuration, and credentials. Use the private viewer or an approved private handoff for live QR/PIN material. If you cannot capture the screen, name the button and where it appears.

## Choose the channel and inbox

Use any choices already given. If both are missing, ask for both in one short message. Offer only channels supported by the installed or available release. Put LINE Personal first when offering examples.

| Choice | English prompt | คำถามภาษาไทย |
| --- | --- | --- |
| Chat channel | Which chat channel do you want to connect? | ต้องการเชื่อมช่องทางแชทไหนครับ? |
| Unified Inbox Provider | Which unified inbox app should receive the messages? | ใช้ผู้ให้บริการ App รวมแชท เจ้าไหนครับ? |

For the inbox, offer KaoJai.ai, another compatible app, or a self-hosted server. Ask for the name or URL only if needed. Each channel guide covers sign-in, account matching, and testing. The inbox preset covers where to obtain the config. For a new LINE Personal account, pair LINE before obtaining or importing the config because the inbox needs the verified account ID.

### Chat channels

- [LINE Personal](references/line-personal.md)
  For dedicated Linux machines, also read [Host setup and recovery](references/line-personal-host.md).
- [Shopee Seller Chat](references/shopee.md)
- [LINE Official Account](references/line-oa.md)

### Unified inbox providers

- [KaoJai.ai preset](references/kaojai.md)
- **Another inbox** — Check its official Bridge integration docs. Obtain its config for the selected channel and account.
- **Self-hosted** — Use the server owner's config and verify it implements the [Bridge contract](https://github.com/kaojai-ai/omnichat-bridge#expected-configuration). A server URL alone is insufficient.

If the destination cannot issue a compatible config, explain that forwarding is pending. To add another channel or inbox preset, add a reference and link it in the matching list. Keep app-specific config steps in the inbox preset.

## Prepare the browser

1. Reuse the user's existing interactive Chrome profile if appropriate. Otherwise, give each user their own persistent profile and private viewer. Inspect the host OS, architecture, desktop access, browser, and process lifecycle. A workstation or managed cloud desktop may already have everything. On a Linux VPS or agent VM without a desktop, install only what's missing: supported Chrome and its OS libraries, a virtual display with a window manager, and a private viewer. Use an unprivileged user and the host's user-level autostart or service manager if the browser must stay running after sign-out. Keep Chrome sandboxed. Use the platform's private viewer or authenticated access to a private socket. Check whether a managed VM sleeps or is discarded before promising continuous forwarding.
2. Install the signed Chrome Web Store extension from the [official project](https://github.com/kaojai-ai/omnichat-bridge). If it lacks the requested feature, check the upstream release and setup notes. When an approved source build is needed, use a reviewed revision, Git, the Node version and pnpm version specified by that revision, and its lockfile. Follow upstream build instructions and load the generated folder through **Extensions → Developer mode → Load unpacked**. Keep that folder and profile stable. Verify the provider is available before asking the user to sign in.
3. Show the extension's data-transfer notice and wait for the user's consent. Approve only the provider and server origins needed for that setup.
