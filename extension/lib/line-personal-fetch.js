// LINEJS supplies request-specific deadlines (including 180-second long polls).
// The outer ceiling must allow those requests to finish while keeping Stop
// immediately abortable. It also bounds requests with no upstream deadline.
export function createBrowserFetch(signal, { fetch = globalThis.fetch, timeoutMs = 195_000, maxObsBytes, imageServerUrl, maxImageBytes } = {}) {
  return async (input, init) => {
    signal.throwIfAborted();
    const request = new Request(input, init);
    const origin = new URL(request.url).origin;
    const maxBytes = origin === "https://obs.line-apps.com" ? maxObsBytes
      : imageServerUrl && origin === new URL(imageServerUrl).origin ? maxImageBytes : undefined;
    const response = await fetch(request, {
      signal: AbortSignal.any([request.signal, signal, AbortSignal.timeout(timeoutMs)]),
      ...(maxBytes ? { redirect: "error" } : {}),
    });
    if (!response.ok) {
      const error = new Error("LINE_HTTP_REQUEST_FAILED");
      error.httpStatus = response.status;
      throw error;
    }
    if (maxBytes && response.body) {
      if (Number(response.headers.get("content-length")) > maxBytes) {
        await response.body.cancel();
        throw new Error("LINE_PERSONAL_IMAGE_TOO_LARGE");
      }
      let size = 0;
      const body = response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > maxBytes) throw new Error("LINE_PERSONAL_IMAGE_TOO_LARGE");
          controller.enqueue(chunk);
        },
      }));
      return new Response(body, response);
    }
    return response;
  };
}
