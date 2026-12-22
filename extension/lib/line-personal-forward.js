// Preserve provider order across concurrent preparation. Batch-capable workers
// acknowledge the entire page. An incomplete ACK leaves the entire poll replayable.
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

// A persistent Chrome profile can pair a new page with a previous worker.
// Its latest_cursor only proves capture for a single message.
export async function capturePage(messages, { send, signal, batchAck }) {
  if (batchAck) {
    const result = await send(messages);
    if (result?.ok && result.accepted == null) throw new Error("QUEUE_PROTOCOL_MISMATCH");
    return result;
  }
  let pending;
  for (const message of messages) {
    signal.throwIfAborted();
    const result = await send([message]);
    const accepted = result?.accepted == null
      ? result?.latest_cursor?.message_id === message.id && Boolean(message.id)
      : result.accepted === 1;
    if (!result?.ok || !accepted) throw new Error("MESSAGE_QUEUE_UNAVAILABLE");
    pending = result.pending;
  }
  return { ok: true, accepted: messages.length, pending };
}
