// TLS certificate state for probed surfaces (#11069).
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import type { PeerCertificate } from "node:tls";
import { describe, test } from "vitest";
import {
  inspectTlsHosts,
  nodeTlsInspector,
  TLS_RECHECK_MS,
  tlsHostKey,
  tlsStateFrom,
  type TlsState,
} from "../src/tls-inspect.ts";

const NOW = Date.parse("2026-12-02T00:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

function certificate(
  overrides: Partial<PeerCertificate> = {},
): PeerCertificate {
  return {
    subject: { CN: "api.example.org" },
    issuer: { C: "US", O: "Let's Encrypt", CN: "R11" },
    subjectaltname: "DNS:api.example.org, DNS:www.example.org",
    valid_from: "Oct  1 00:00:00 2026 GMT",
    valid_to: "Dec 11 12:00:00 2026 GMT",
    ...overrides,
  } as unknown as PeerCertificate;
}

function state(overrides: Partial<TlsState> = {}): TlsState {
  return {
    not_after: "2026-12-11T12:00:00.000Z",
    expires_in_days: 9,
    issuer: "Let's Encrypt",
    san_match: true,
    self_signed: false,
    authorized: true,
    protocol: "TLSv1.3",
    cipher: "TLS_AES_256_GCM_SHA384",
    checked_at: new Date(NOW).toISOString(),
    ...overrides,
  };
}

describe("tlsHostKey", () => {
  test("names the host and port of an HTTPS or WSS URL", () => {
    assert.equal(
      tlsHostKey("https://API.example.org/v1"),
      "api.example.org:443",
    );
    assert.equal(
      tlsHostKey("wss://node.example.org:9944"),
      "node.example.org:9944",
    );
    assert.equal(tlsHostKey("https://[2001:db8::1]:8443/"), "2001:db8::1:8443");
  });

  test("has no key for plain HTTP or an unparseable URL", () => {
    assert.equal(tlsHostKey("http://api.example.org"), null);
    assert.equal(tlsHostKey("ws://node.example.org"), null);
    assert.equal(tlsHostKey("not a url"), null);
    assert.equal(tlsHostKey(undefined), null);
  });
});

describe("tlsStateFrom", () => {
  test("reads expiry, issuer, name match and the session", () => {
    const read = tlsStateFrom(
      "api.example.org",
      {
        certificate: certificate(),
        authorized: true,
        protocol: "TLSv1.3",
        cipher: "TLS_AES_256_GCM_SHA384",
      },
      NOW,
    );
    assert.deepEqual(read, state());
  });

  test("a name the certificate does not cover is not a match", () => {
    const read = tlsStateFrom(
      "other.example.net",
      {
        certificate: certificate(),
        authorized: false,
        protocol: null,
        cipher: null,
      },
      NOW,
    );
    assert.equal(read?.san_match, false);
  });

  test("a certificate that is its own issuer is self-signed", () => {
    const self = { CN: "api.example.org" };
    const read = tlsStateFrom(
      "api.example.org",
      {
        certificate: certificate({ subject: self, issuer: self } as never),
        authorized: false,
        protocol: "TLSv1.2",
        cipher: null,
      },
      NOW,
    );
    assert.equal(read?.self_signed, true);
    assert.equal(read?.issuer, "api.example.org");
  });

  test("an expired certificate counts negative days rather than zero", () => {
    const read = tlsStateFrom(
      "api.example.org",
      {
        certificate: certificate({ valid_to: "Nov 30 00:00:00 2026 GMT" }),
        authorized: false,
        protocol: null,
        cipher: null,
      },
      NOW,
    );
    assert.equal(read?.expires_in_days, -2);
  });

  test("no certificate, or no readable expiry, is null rather than a zeroed state", () => {
    const session = { authorized: false, protocol: null, cipher: null };
    assert.equal(
      tlsStateFrom("h", { ...session, certificate: null }, NOW),
      null,
    );
    assert.equal(
      tlsStateFrom(
        "h",
        { ...session, certificate: certificate({ valid_to: "" }) },
        NOW,
      ),
      null,
    );
    assert.equal(
      tlsStateFrom(
        "h",
        { ...session, certificate: certificate({ valid_to: "garbage" }) },
        NOW,
      ),
      null,
    );
  });
});

describe("inspectTlsHosts", () => {
  test("one handshake per host, none for plain HTTP", async () => {
    const asked: string[] = [];
    const result = await inspectTlsHosts(
      [
        "https://a.example.org/x",
        "https://a.example.org/y",
        "http://b.example.org",
        "wss://c.example.org:9944",
      ],
      {
        prior: new Map(),
        inspect: async (key) => {
          asked.push(key);
          return state();
        },
        now: NOW,
      },
    );
    assert.deepEqual(asked.sort(), ["a.example.org:443", "c.example.org:9944"]);
    assert.deepEqual([...result.keys()].sort(), asked);
  });

  test("reuses a reading younger than the recheck window, with today's day count", async () => {
    const asked: string[] = [];
    const kept = state({ checked_at: new Date(NOW - DAY / 8).toISOString() });
    const stale = state({
      checked_at: new Date(NOW - TLS_RECHECK_MS).toISOString(),
    });
    const result = await inspectTlsHosts(
      ["https://kept.example.org", "https://stale.example.org"],
      {
        prior: new Map([
          ["kept.example.org:443", { ...kept, expires_in_days: 40 }],
          ["stale.example.org:443", stale],
        ]),
        inspect: async (key) => {
          asked.push(key);
          return state({ issuer: "fresh" });
        },
        now: NOW,
      },
    );
    assert.deepEqual(asked, ["stale.example.org:443"]);
    assert.equal(result.get("kept.example.org:443")?.expires_in_days, 9);
    assert.equal(result.get("stale.example.org:443")?.issuer, "fresh");
  });

  test("a host the SSRF guard refuses is not dialled", async () => {
    const asked: string[] = [];
    const result = await inspectTlsHosts(["https://10.0.0.1/"], {
      prior: new Map(),
      inspect: async (key) => {
        asked.push(key);
        return state();
      },
      isUnsafe: () => true,
      now: NOW,
    });
    assert.deepEqual(asked, []);
    assert.equal(result.get("10.0.0.1:443"), null);
  });

  test("a throwing inspector is a null reading, never a failed sweep", async () => {
    const result = await inspectTlsHosts(["https://a.example.org"], {
      prior: new Map(),
      inspect: async () => {
        throw new Error("boom");
      },
      now: NOW,
    });
    assert.equal(result.get("a.example.org:443"), null);
  });

  test("never runs more handshakes at once than its concurrency", async () => {
    let active = 0;
    let peak = 0;
    const urls = Array.from(
      { length: 12 },
      (_, i) => `https://h${i}.example.org`,
    );
    await inspectTlsHosts(urls, {
      prior: new Map(),
      inspect: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active -= 1;
        return null;
      },
      now: NOW,
      concurrency: 3,
    });
    assert.equal(peak, 3);
  });
});

describe("nodeTlsInspector", () => {
  test("a refused connection is null, promptly", async () => {
    // A port that was just listening and is now closed refuses at once.
    const server = createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as { port: number };
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const read = await nodeTlsInspector({ timeoutMs: 2_000 })(
      `127.0.0.1:${port}`,
    );
    assert.equal(read, null);
  });

  test("a peer that never completes a handshake times out to null", async () => {
    // The server accepts and never answers. Its side of each connection is
    // held here and destroyed before close: a socket nobody reads never sees
    // the client's FIN, and server.close() waits for every open connection.
    const accepted = new Set<Socket>();
    const server = createServer((socket) => {
      accepted.add(socket);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as { port: number };
    try {
      const started = Date.now();
      const read = await nodeTlsInspector({ timeoutMs: 50 })(
        `127.0.0.1:${port}`,
      );
      assert.equal(read, null);
      assert.ok(Date.now() - started < 5_000, "the deadline, not a hang");
    } finally {
      for (const socket of accepted) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("a malformed key is null without dialling", async () => {
    assert.equal(await nodeTlsInspector()("no-port"), null);
  });
});
