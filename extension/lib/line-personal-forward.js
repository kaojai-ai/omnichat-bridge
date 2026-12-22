// Preserve provider order across concurrent preparation. Only one queue write
// per poll/history page. An incomplete ACK leaves the entire poll replayable.
export async function forwardMessages(raw, { prepare, enqueue, signal, progress }) {
  const messages = [];
  for (let i = 0; i < raw.length; i += 4) {
    signal.throwIfAborted();
    const group = await Promise.all(raw.slice(i, i + 4).map(async item => {
      const message = await prepare(item);
      progress?.();
      return message;
    }));
    signal.throwIfAborted();
    // The caller has already excluded non-message operations. A missing
    // normalized message must never shorten the expected acknowledgement.
    if (group.some(message => !message)) throw new Error("MESSAGE_NORMALIZATION_FAILED");
    messages.push(...group);
  }
  signal.throwIfAborted();
  if (!messages.length) return 0;
  const result = await enqueue(messages);
  if (!result?.ok || result.accepted !== messages.length) throw new Error("MESSAGE_QUEUE_UNAVAILABLE");
  return messages.length;
}
