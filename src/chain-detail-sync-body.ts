import { CHAIN_DETAIL_SYNC_MAX_BODY_BYTES } from "./chain-detail-sync-payload.ts";

const DECODE_SLICE_BYTES = 64 * 1024;

/** A body whose Content-Encoding this reader does not take (415), or whose
 * gzip does not decode (400): never the size refusal a null answer means. */
export class SyncBodyEncodingError extends Error {
  readonly status: 400 | 415;
  constructor(message: string, status: 400 | 415) {
    super(message);
    this.status = status;
  }
}

/** Match Request.text() followed by utf8Bytes(text), rather than imposing a
 * different raw-wire or Content-Length limit. Streaming UTF-8 decoding keeps
 * BOM removal, replacement characters and split code points consistent with
 * the existing admission rule. Null is the unchanged 413 decision.
 *
 * A gzip body (`Content-Encoding: gzip`) is decoded as it streams and the
 * bound counts the DECODED text, so it admits exactly what an identity body
 * does and a decompression bomb stops at the bound. It is what lets one
 * block heavier than the listener's request limit reach this route: #9,535,638
 * posts 7.4 MiB of JSON. */
export async function readChainDetailSyncBody(
  request: Request,
): Promise<string | null> {
  if (request.bodyUsed)
    throw new TypeError("Request body has already been used");
  if (!request.body) return "";
  const declared = request.headers.get("content-encoding") ?? "identity";
  const encoding = declared.trim().toLowerCase();
  if (encoding !== "identity" && encoding !== "gzip")
    throw new SyncBodyEncodingError(
      "content-encoding must be gzip or identity",
      415,
    );
  const gzip = encoding === "gzip";
  const stream = gzip
    ? request.body.pipeThrough(new DecompressionStream("gzip"))
    : request.body;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let bytes = 0;
  let text = "";

  function append(decoded: string): boolean {
    const length = encoder.encode(decoded).byteLength;
    if (length > CHAIN_DETAIL_SYNC_MAX_BODY_BYTES - bytes) return false;
    bytes += length;
    text += decoded;
    return true;
  }

  try {
    for (;;) {
      const next = await reader.read().catch((error: unknown) => {
        if (gzip)
          throw new SyncBodyEncodingError("the gzip body does not decode", 400);
        throw error;
      });
      if (next.done) break;
      // An upstream read can return one very large chunk. Bound our decoding
      // and re-encoding temporaries even in that case; the upstream allocation
      // itself is outside this reader's control.
      for (
        let offset = 0;
        offset < next.value.byteLength;
        offset += DECODE_SLICE_BYTES
      ) {
        const chunk = next.value.subarray(offset, offset + DECODE_SLICE_BYTES);
        if (!append(decoder.decode(chunk, { stream: true }))) return null;
      }
    }
    if (!append(decoder.decode())) return null;
    return text;
  } finally {
    // Refusal must not await a rejecting or non-settling cancellation. Real
    // read errors still propagate; cancellation cannot replace their reason.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
