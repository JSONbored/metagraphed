// The archive tier's read side (ADR 0030): indexed history generations served
// by an object store's credential-free HTTP origin (Garage's website endpoint
// on the fleet), presented to the existing readers as the R2 `get` they
// already call. Only `metagraph/indexed-history/` keys route here; every other
// archive key keeps its own store.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

export const HISTORY_ORIGIN_PREFIX = "metagraph/indexed-history/";
/** A manifest or index is at most 32 MiB (the publication bound); a range
 * read is bounded by its caller's budget. Anything larger is refused. */
const MAX_BODY = 32 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

export interface HistoryOriginConfig {
  /** `http://host:port` of the origin. */
  origin: string;
  /** The Host the origin routes the bucket by, when it is not the origin's. */
  host?: string;
  timeoutMs?: number;
}

interface GetOptions {
  range?: { offset: number; length: number };
  onlyIf?: { etagMatches?: string };
}

interface OriginResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function originRequest(
  config: HistoryOriginConfig,
  method: "GET" | "HEAD",
  key: string,
  headers: Record<string, string>,
): Promise<OriginResponse> {
  const url = new URL(config.origin);
  const path = `/${key.split("/").map(encodeURIComponent).join("/")}`;
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        method,
        path,
        headers: config.host ? { ...headers, host: config.host } : headers,
        timeout: config.timeoutMs ?? TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BODY) {
            req.destroy(new Error("History origin body exceeds its budget"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () =>
      req.destroy(new Error("History origin request timed out")),
    );
    req.on("error", reject);
    req.end();
  });
}

function header(response: OriginResponse, name: string): string | undefined {
  const value = response.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** The ETag as R2 reports it: the bare digest, without quotes. */
function bareEtag(response: OriginResponse): string {
  return (header(response, "etag") ?? "").replace(/^W\//, "").replace(/"/g, "");
}

function objectSize(response: OriginResponse): number {
  const range = header(response, "content-range");
  const total = range ? /\/(\d+)$/.exec(range)?.[1] : undefined;
  return Number(total ?? header(response, "content-length") ?? 0);
}

function withBody(
  key: string,
  response: OriginResponse,
  range: GetOptions["range"],
) {
  const bytes = response.body;
  const etag = bareEtag(response);
  const copy = () =>
    bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
  return {
    key,
    etag,
    httpEtag: `"${etag}"`,
    size: objectSize(response),
    range: range
      ? { offset: range.offset, length: bytes.byteLength }
      : undefined,
    get body() {
      return new Response(copy()).body!;
    },
    bodyUsed: false,
    async arrayBuffer() {
      return copy();
    },
    async text() {
      return bytes.toString("utf8");
    },
    async json<T = unknown>() {
      return JSON.parse(bytes.toString("utf8")) as T;
    },
  };
}

/** A read-only R2-shaped bucket over the origin. A missing object is null; a
 * changed one (its ETag no longer the one asked for) carries no body, which
 * the readers already treat as a changed source; any other failure throws. */
export function historyOriginBucket(config: HistoryOriginConfig) {
  return {
    async get(key: string, options: GetOptions = {}) {
      const headers: Record<string, string> = {};
      if (options.range) {
        const { offset, length } = options.range;
        if (
          !Number.isSafeInteger(offset) ||
          !Number.isSafeInteger(length) ||
          offset < 0 ||
          length < 1
        )
          throw new RangeError("Invalid history origin range");
        headers.range = `bytes=${offset}-${offset + length - 1}`;
      }
      if (options.onlyIf?.etagMatches)
        headers["if-match"] = `"${options.onlyIf.etagMatches}"`;
      const response = await originRequest(config, "GET", key, headers);
      if (response.status === 404) return null;
      if (response.status === 412)
        return { key, etag: bareEtag(response), size: objectSize(response) };
      if (response.status !== 200 && response.status !== 206)
        throw new Error(`History origin answered ${response.status}`);
      if (options.range && response.status !== 206)
        throw new Error("History origin ignored a range read");
      if (
        options.onlyIf?.etagMatches &&
        bareEtag(response) !== options.onlyIf.etagMatches
      )
        return { key, etag: bareEtag(response), size: objectSize(response) };
      return withBody(key, response, options.range);
    },
    async head(key: string) {
      const response = await originRequest(config, "HEAD", key, {});
      if (response.status === 404) return null;
      if (response.status !== 200)
        throw new Error(`History origin answered ${response.status}`);
      return { key, etag: bareEtag(response), size: objectSize(response) };
    },
  };
}

type ArchiveBucket = {
  get(key: string, options?: unknown): Promise<unknown>;
  head?(key: string): Promise<unknown>;
};

/** The archive binding with indexed history read from the origin and every
 * other key from the binding it had. History is read-only here: the sealer
 * publishes through the spool, never through this binding. */
export function withHistoryOrigin<T extends ArchiveBucket>(
  base: T,
  origin: ReturnType<typeof historyOriginBucket>,
): T {
  return new Proxy(base, {
    get(target, property, receiver) {
      if (property === "get")
        return (key: string, options?: GetOptions) =>
          key.startsWith(HISTORY_ORIGIN_PREFIX)
            ? origin.get(key, options)
            : target.get(key, options);
      if (property === "head")
        return (key: string) =>
          key.startsWith(HISTORY_ORIGIN_PREFIX)
            ? origin.head(key)
            : target.head?.(key);
      return Reflect.get(target, property, receiver);
    },
  });
}
