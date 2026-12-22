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
    messages.push(...group.filter(Boolean));
  }
  signal.throwIfAborted();
  if (!messages.length) return 0;
  const result = await enqueue(messages);
  if (!result?.ok || result.accepted !== messages.length) throw new Error("MESSAGE_QUEUE_UNAVAILABLE");
  return messages.length;
}
