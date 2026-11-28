---
name: omnichat-bridge-setup
description: Install, configure, and verify Omnichat Bridge in Chrome for LINE Personal, Shopee Seller Chat, or LINE Official Account. Use for guided setup and troubleshooting on a workstation, cloud desktop, VPS, or VM with any compatible unified inbox.
---

# Set up Omnichat Bridge

Do the setup in the user's browser when you have control. Ask only for decisions or actions you cannot take, such as choosing an unknown host or account, approving data transfer, signing in, or scanning a QR. Ask for one action at a time. Use the user's language and keep each update to one or two short sentences. For example, “Chrome is ready. Open LINE on your phone so we can connect it.”

Show a cropped screenshot in chat at the main checkpoints: Bridge installed, the next screen the user needs to act on, and the final connection or test result. Use the live desktop when available. Crop or redact customer data, configuration, and credentials. Use the private viewer or an approved private handoff for live QR/PIN material. If you cannot capture the screen, name the button and where it appears.

## Prepare the browser

1. Reuse the user's existing interactive Chrome profile if appropriate. Otherwise, give each user their own persistent profile and private viewer. Inspect the host OS, architecture, desktop access, browser, and process lifecycle. A workstation or managed cloud desktop may already have everything. On a Linux VPS or agent VM without a desktop, install only what's missing: supported Chrome and its OS libraries, a virtual display with a window manager, and a private viewer. Use an unprivileged user and the host's user-level autostart or service manager if the browser must stay running after sign-out. Keep Chrome sandboxed. Use the platform's private viewer or authenticated access to a private socket. Check whether a managed VM sleeps or is discarded before promising continuous forwarding.
2. Install the signed Chrome Web Store extension from the [official project](https://github.com/kaojai-ai/omnichat-bridge). If it lacks the requested feature, check the upstream release and setup notes. When an approved source build is needed, use a reviewed revision, Git, the Node version and pnpm version specified by that revision, and its lockfile. Follow upstream build instructions and load the generated folder through **Extensions → Developer mode → Load unpacked**. Keep that folder and profile stable. Verify the provider is available before asking the user to sign in.
3. Show the extension's data-transfer notice and wait for the user's consent. Approve only the provider and server origins needed for that setup. Pick the requested provider below. If the user asked for general setup without choosing, start with LINE Personal.

## Choose the unified inbox

Ask only if the destination is unclear: “Which unified inbox app do you use for your chats? If you run your own server, what is its name or URL?” In Thai: “คุณใช้แอปรวมแชทอะไรอยู่ครับ? ถ้าใช้เซิร์ฟเวอร์ของตัวเอง ขอชื่อหรือ URL ได้เลยครับ”

- **KaoJai.ai** uses the [KaoJai preset](references/kaojai.md).
- **Another inbox** needs a configuration from its Omnichat Bridge integration. Find the provider's official setup instructions and help the user download or copy the config for the matching channel and account. If the app's support is unclear, verify it before giving setup steps.
- **Self-hosted** requires a server that implements the Bridge contract. Use the server owner's configuration or the project's [configuration and contract docs](https://github.com/kaojai-ai/omnichat-bridge#expected-configuration). A server URL alone is insufficient. If the destination cannot issue a compatible config, report that forwarding is blocked.

For a new LINE Personal account, choose the inbox now, then pair LINE before obtaining or importing the config. The inbox needs the verified account ID shown after pairing. The inbox app is where messages go. LINE Personal, Shopee, and LINE OA are the channels.

## LINE Personal

1. Open **LINE Personal** from the Bridge provider selector. If missing, check whether the installed build supports it and whether the upstream instructions call for enabling hidden features via the footer heart. Keep the LINE connection tab open throughout. If moving an existing session, prepare the new browser and identify the destination inbox first and tell the user that pairing can end the old session.
2. With the phone ready, choose **Connect LINE**, allow the LINE hosts, and show the QR privately. Prompt the user to scan it in LINE and approve. Watch the same tab for a PIN and surface it promptly through the private handoff. If the code expires, start a new attempt when the user is ready.
3. Read the detected account ID. **Connected locally** means the phone login worked. Now obtain or reuse the destination's version 3 configuration for that exact channel and account. If you cannot access it, ask the user to import the config directly or use an approved secret handoff. Keep config and signing secrets out of screenshots, chat, logs, and reusable files.
4. Open Bridge **Settings** separately so the connection tab stays open. Import the config and approve the matching server origins. Return to the connection tab and confirm **Connected** and that it uses the configured server. If it still says **Connected locally**, check the account ID, provider, and saved config before attempting another login.
5. Verify a fresh text arrives in the intended Inbox and a reply reaches LINE. Use a controlled test conversation and ask the user to send or receive the test when needed. Only send externally with authorization. Show the redacted result and report exactly what was verified. If no round trip was possible, say “Connected. Test message not verified.”
6. Leave Chrome and the LINE tab open. On a remote host, confirm they survive viewer disconnect when practical. A browser restart or extension reload can require pairing again even with a persistent profile.

## Shopee Seller Chat

Open Seller Chat as the intended shop. Obtain and import that shop's configuration from the destination inbox. Confirm the detected Shop ID, then choose **Sync messages** if needed. Keep Seller Chat open. Verify that a controlled test arrives in the destination inbox and check replies if supported.

## LINE Official Account

Open LINE Official Account Manager and the matching account's chat in Chrome. Obtain the inbox configuration for that OA and the requested feature. In Bridge, select **LINE Official Account**, import the config, approve the required origins, and confirm the detected account. Keep the provider tab open if needed. Verify the requested feature in the destination inbox, such as loading the OA's sticker collections. Check forwarding or replies when supported for that integration.
