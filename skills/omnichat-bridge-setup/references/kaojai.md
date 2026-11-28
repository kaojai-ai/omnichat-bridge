# KaoJai.ai preset

Use this preset when the user chooses KaoJai.ai as their unified inbox. Ask them to sign in or select the intended workspace only when you cannot establish it from the current browser.

## LINE Personal

1. Pair LINE in Omnichat Bridge. On the connection tab, select **Copy account ID** once the account appears.
2. Open [KaoJai Admin → Integrations → LINE Personal](https://admin.kaojai.ai/integrations/line-personal) in a separate tab. Select the intended workspace. If the same account is already listed, use its configuration. If it is missing and the workspace already has another account, choose **Add account**.
3. Paste the ID in **Verified LINE account ID**. Enter the two-letter **Account country** (for example, `TH` for Thailand). The account name is optional. If prompted, show the consent and let the user approve. Select **Connect account**.
4. Choose **Download Omnichat configuration**. In Bridge, open **Settings → Import configuration** and select the downloaded file. If using Admin's copy option, paste into **Configuration** and select **Save configuration**. Approve the requested origins that match the config.
5. Return to the LINE tab. Check that it says **Connected** and uses the configured server. In the same KaoJai workspace, verify a fresh test message arrives in Inbox and a reply reaches LINE, with the user's help or authorization.

The export contains a signing secret. Keep it private and crop configuration and account details from shared screenshots.

## Shopee and LINE OA

- **Shopee** — In KaoJai Admin, open **Integrations → Shopee**, connect the store, and select **Initialize** in the Omnichat Bridge setup. Download the configuration and follow the [Shopee channel steps](shopee.md). [KaoJai Shopee setup](https://blog.kaojai.ai/en/blog/2026/07/secure-shopee-message-forwarding-omnichat/)
- **LINE OA** — Open the matching LINE OA integration in KaoJai Admin and obtain its Bridge configuration for the requested feature. Follow the [LINE OA channel steps](line-oa.md). For stickers, check that the account's collections appear under **[OA] Stickers** in KaoJai Inbox. [KaoJai LINE OA and Shopee guide](https://blog.kaojai.ai/en/blog/2026/07/secure-shopee-message-forwarding-omnichat/)
