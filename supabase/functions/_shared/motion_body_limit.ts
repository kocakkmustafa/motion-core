// Request-body ceiling for the public Motion edge endpoints (OST-199).
//
// The body is read as a stream and the read stops at the first byte over the
// ceiling, so an oversized or endless body costs neither memory nor parsing.
// The ceiling counts bytes, not characters. The caller answers 413
// (payloadTooLarge) when this returns null.

/** Reads the body as UTF-8 text; null when it is larger than `maxBytes`. */
export async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<string | null> {
  const declared = request.headers.get("Content-Length");
  if (
    declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes
  ) {
    await request.body?.cancel();
    return null;
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

export function payloadTooLarge(): Response {
  return Response.json({ error: "payload_too_large" }, { status: 413 });
}
