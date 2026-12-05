// The bridge can redeliver a command after the service worker has restarted.
export function createShopeeReplyReceipts({ read, write, now = Date.now }) {
  const retentionMs = 120_000;
  const uncertain = { ok: false, uncertain: true, retryable: false, dispatch_started: true,
    error: "A previous attempt may already have sent the Shopee reply." };
  let mutations = Promise.resolve();

  function mutate(change) {
    const result = mutations.then(async () => {
      const entries = (await read() ?? []).filter((entry) => entry.expiresAt > now());
      const value = change(entries);
      await write(entries);
      return value;
    });
    mutations = result.catch(() => {});
    return result;
  }

  return async function sendOnce(key, send) {
    let claim;
    try {
      claim = await mutate((entries) => {
        const existing = entries.find((entry) => entry.key === key);
        if (existing) return { result: existing.result ?? uncertain };
        if (entries.length >= 500) throw new Error("Shopee reply receipt store is full.");
        entries.push({ key, expiresAt: now() + retentionMs });
        return { claimed: true };
      });
    } catch {
      return { ok: false, dispatch_started: false, retryable: true, error: "Could not reserve the Shopee reply." };
    }
    if (!claim.claimed) return claim.result;

    // If execution throws or the worker exits, the claim remains uncertain.
    let result;
    try { result = await send(); }
    catch { return uncertain; }
    const receipt = result.ok ? { ok: true, provider_message_id: result.provider_message_id } : {
      ok: false, dispatch_started: result.dispatch_started, error_code: result.error_code,
      uncertain: result.uncertain === true || result.dispatch_started !== false,
      retryable: false, error: "The original Shopee reply did not return a confirmed result.",
    };
    await mutate((entries) => {
      const entry = entries.find((candidate) => candidate.key === key);
      if (entry) entry.result = receipt;
    }).catch(() => {});
    return result;
  };
}
