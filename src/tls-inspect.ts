// TLS certificate state for the operational surfaces we probe (#11069).
//
// `fetch` gives no handle on the TLS layer, so the HTTP probe can say a surface
// answered but not that its certificate expires tomorrow -- a surface is `live`
// today and `timeout` the day after, with nothing useful in between. This opens
// one handshake per distinct HTTPS host (620 surfaces resolve to about 124) and
// reads the peer certificate: expiry, issuer, whether a name on it covers the
// host, whether it is self-signed, and what the session negotiated.
//
// Absent is null, never zero: a surface that is not HTTPS, or whose handshake
// did not complete, carries `tls: null`, never a zeroed certificate.
//
// The handshake is the same traffic the prober already sends to these hosts,
// and it runs at most once per host per TLS_RECHECK_MS -- an expiry date moves
// on the scale of days, so re-reading it every fifteen minutes would only add
// connections.
import { checkServerIdentity, connect, type PeerCertificate } from "node:tls";
import { sanitizeChainText } from "../scripts/lib/formatting.ts";

export const TLS_RECHECK_MS = 6 * 60 * 60 * 1000;
export const TLS_HANDSHAKE_TIMEOUT_MS = 5_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The longest issuer name served; a CA's O or CN is far shorter. */
export const TLS_ISSUER_MAX_CHARS = 128;

/**
 * A certificate's issuer name as served text. The peer chooses it -- and is
 * read under `rejectUnauthorized: false`, so a self-signed certificate can say
 * anything -- and it reaches the REST and MCP health output, so it gets the
 * injection scrub every other chain-text field gets, control characters as
 * spaces, collapsed whitespace and a length bound.
 */
function servedIssuer(value: string): string | null {
  // Control characters become spaces without a control-char regexp (eslint
  // no-control-regex), the way src/feeds.ts strips them.
  const visible = Array.from(sanitizeChainText(value).text as string, (ch) => {
    const code = ch.codePointAt(0) as number;
    return code < 32 || code === 127 ? " " : ch;
  }).join("");
  const scrubbed = visible
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, TLS_ISSUER_MAX_CHARS)
    .trim();
  return scrubbed || null;
}

/** What one handshake established about a host's certificate. */
export interface TlsState {
  /** The certificate's notAfter, ISO-8601. */
  not_after: string;
  /** Whole days until notAfter at check time; negative once it has passed. */
  expires_in_days: number;
  /** The issuer's organisation or common name, as the certificate states it. */
  issuer: string | null;
  /** Whether a name on the certificate covers the host we dialled. */
  san_match: boolean;
  /** Whether the certificate is its own issuer. */
  self_signed: boolean;
  /** Whether the chain verified against the runtime's trust store. */
  authorized: boolean;
  /** The negotiated protocol, e.g. TLSv1.3. */
  protocol: string | null;
  /** The negotiated cipher suite name. */
  cipher: string | null;
  /** When this state was read, ISO-8601. */
  checked_at: string;
}

/** The `host:port` a URL's TLS session is with, or null when it has none. */
export function tlsHostKey(url: unknown): string | null {
  let parsed: URL;
  try {
    parsed = new URL(String(url));
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "wss:") return null;
  // https: and wss: are special schemes, so a parsed URL always has a host.
  const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  return `${host}:${parsed.port || "443"}`;
}

function splitHostKey(key: string): { host: string; port: number } {
  const at = key.lastIndexOf(":");
  return { host: key.slice(0, at), port: Number(key.slice(at + 1)) };
}

function nameOf(entity: Record<string, unknown> | undefined): string | null {
  if (!entity) return null;
  for (const field of ["O", "CN"]) {
    const value = entity[field];
    const text = Array.isArray(value) ? value[0] : value;
    if (typeof text === "string" && text.trim()) return servedIssuer(text);
  }
  return null;
}

function sameEntity(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined,
): boolean {
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The facts read off one completed handshake, as a TlsState. Pure, so every
 * arm is testable without a socket. */
export function tlsStateFrom(
  host: string,
  session: {
    certificate: PeerCertificate | null | undefined;
    authorized: boolean;
    protocol: string | null;
    cipher: string | null;
  },
  now: number,
): TlsState | null {
  const certificate = session.certificate;
  if (!certificate || !certificate.valid_to) return null;
  const notAfter = Date.parse(certificate.valid_to);
  if (!Number.isFinite(notAfter)) return null;
  const subject = certificate.subject as Record<string, unknown> | undefined;
  const issuer = certificate.issuer as Record<string, unknown> | undefined;
  return {
    not_after: new Date(notAfter).toISOString(),
    expires_in_days: Math.floor((notAfter - now) / DAY_MS),
    issuer: nameOf(issuer),
    san_match: checkServerIdentity(host, certificate) === undefined,
    self_signed: sameEntity(subject, issuer),
    authorized: session.authorized,
    protocol: session.protocol,
    cipher: session.cipher,
    checked_at: new Date(now).toISOString(),
  };
}

export type TlsInspector = (hostKey: string) => Promise<TlsState | null>;

/** Arms a deadline that calls `fire` after `ms`; returns its cancel. */
type ArmDeadline = (fire: () => void, ms: number) => () => void;

const armTimeout: ArmDeadline = (fire, ms) => {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
};

/**
 * One handshake with `host:port`, or null when it does not complete in time.
 *
 * Verification is read, not enforced: `rejectUnauthorized: false` so an
 * expired or self-signed certificate is still READ and reported, which is the
 * whole point. Nothing is sent after the handshake; the socket is destroyed as
 * soon as the certificate is in hand.
 */
export function nodeTlsInspector({
  now = () => Date.now(),
  timeoutMs = TLS_HANDSHAKE_TIMEOUT_MS,
  connectTls = connect,
  armDeadline = armTimeout,
}: {
  now?: () => number;
  timeoutMs?: number;
  /** node:tls connect; replaced only by tests, to drive each socket event. */
  connectTls?: typeof connect;
  /**
   * The handshake deadline; replaced only by tests, so a test of the
   * deadline fires it itself instead of waiting on a wall-clock timer that a
   * loaded shared test worker may not run in time.
   */
  armDeadline?: ArmDeadline;
} = {}): TlsInspector {
  return (hostKey) =>
    new Promise((resolve) => {
      const { host, port } = splitHostKey(hostKey);
      if (!host || !Number.isInteger(port)) {
        resolve(null);
        return;
      }
      let settled = false;
      let cancelDeadline = () => {};
      const finish = (value: TlsState | null) => {
        if (settled) return;
        settled = true;
        cancelDeadline();
        socket.destroy();
        resolve(value);
      };
      const socket = connectTls({
        host,
        port,
        servername: /^[\d.]+$|:/.test(host) ? undefined : host,
        rejectUnauthorized: false,
        ALPNProtocols: ["http/1.1"],
      });
      cancelDeadline = armDeadline(() => finish(null), timeoutMs);
      socket.once("secureConnect", () => {
        try {
          finish(
            tlsStateFrom(
              host,
              {
                certificate: socket.getPeerCertificate(),
                authorized: socket.authorized,
                protocol: socket.getProtocol(),
                cipher: socket.getCipher()?.name ?? null,
              },
              now(),
            ),
          );
        } catch {
          finish(null);
        }
      });
      socket.once("error", () => finish(null));
    });
}

/**
 * The TLS state for every HTTPS host among `urls`, reusing a prior reading
 * younger than TLS_RECHECK_MS and inspecting the rest under `concurrency`.
 *
 * `isUnsafe` is the prober's own SSRF guard: a host it would refuse to probe
 * is not dialled here either.
 */
export async function inspectTlsHosts(
  urls: unknown[],
  {
    prior,
    inspect,
    isUnsafe,
    now,
    concurrency = 8,
  }: {
    prior: Map<string, TlsState>;
    inspect: TlsInspector;
    isUnsafe?: (url: string) => boolean | Promise<boolean>;
    now: number;
    concurrency?: number;
  },
): Promise<Map<string, TlsState | null>> {
  const byHost = new Map<string, string>();
  for (const url of urls) {
    const key = tlsHostKey(url);
    if (key && !byHost.has(key)) byHost.set(key, String(url));
  }
  const result = new Map<string, TlsState | null>();
  const due: Array<[string, string]> = [];
  for (const [key, url] of byHost) {
    const kept = prior.get(key);
    const age = kept ? now - Date.parse(kept.checked_at) : Infinity;
    // A kept reading's day count is re-derived for this sweep, so it never
    // reads up to TLS_RECHECK_MS stale.
    if (kept && age >= 0 && age < TLS_RECHECK_MS)
      result.set(key, {
        ...kept,
        expires_in_days: Math.floor(
          (Date.parse(kept.not_after) - now) / DAY_MS,
        ),
      });
    else due.push([key, url]);
  }
  let next = 0;
  const worker = async () => {
    while (next < due.length) {
      const [key, url] = due[next++]!;
      try {
        if (isUnsafe && (await isUnsafe(url))) {
          result.set(key, null);
          continue;
        }
        result.set(key, await inspect(key));
      } catch {
        result.set(key, null);
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, due.length) }, worker),
  );
  return result;
}

/**
 * The inspector a sweep uses: the caller's override when it names one (null
 * turns inspection off), none when the probe itself is overridden -- a test
 * sweep's surfaces are fixtures, never hosts to dial -- and otherwise a real
 * node:tls inspector.
 */
export function selectTlsInspector(
  override: TlsInspector | null | undefined,
  probeOverridden: boolean,
  now: () => number,
): TlsInspector | null {
  if (override !== undefined) return override;
  return probeOverridden ? null : nodeTlsInspector({ now });
}
