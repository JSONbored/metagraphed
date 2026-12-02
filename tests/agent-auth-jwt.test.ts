// The Auth.md assertion signer (src/agent-auth-jwt.ts): what a deployment key
// must look like to load, the assertions it signs, every assertion it refuses,
// and the one-entry cache in front of it.
import assert from "node:assert/strict";
import { afterEach, beforeAll, beforeEach, describe, test, vi } from "vitest";
import {
  AGENT_AUTH_ASSERTION_TTL_SECONDS,
  loadAgentAuthSigner,
  loadCachedAgentAuthSigner,
  type AgentAuthSigner,
} from "../src/agent-auth-jwt.ts";
import { resetModuleState } from "../src/module-state-registry.ts";

type Jwk = Record<string, unknown>;

interface Key {
  pair: CryptoKeyPair;
  jwk: Jwk;
  secret: string;
  kid: string;
}

const ISSUER = "https://api.metagraph.sh";
const TYP = "oauth-id-jag+jwt";
const IAT = 1_800_000_000;
const EXP = IAT + AGENT_AUTH_ASSERTION_TTL_SECONDS;
const NOW = IAT + 60;
const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;
const encoder = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let raw = "";
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function b64json(value: unknown): string {
  return b64url(encoder.encode(JSON.stringify(value)));
}

function fromB64url(value: string): Uint8Array {
  const raw = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

function decodeJson(part: string): unknown {
  return JSON.parse(new TextDecoder().decode(fromB64url(part)));
}

/** The same bytes spelled with non-zero trailing bits in the last character:
 * a lenient decoder reads it as the canonical value. */
function nonCanonical(value: string): string {
  const last = ALPHABET.indexOf(value.at(-1) ?? "");
  return value.slice(0, -1) + ALPHABET[last ^ 1];
}

function without(object: Jwk, key: string): Jwk {
  const copy = { ...object };
  delete copy[key];
  return copy;
}

async function thumbprint(jwk: Jwk): Promise<string> {
  const members = { crv: "P-256", kty: "EC", x: jwk.x, y: jwk.y };
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(JSON.stringify(members)),
  );
  return b64url(new Uint8Array(digest));
}

async function generateKey(): Promise<Key> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey(
    "jwk",
    pair.privateKey,
  )) as JsonWebKey;
  const jwk: Jwk = { ...exported };
  const kid = await thumbprint(jwk);
  return { pair, jwk, secret: JSON.stringify(jwk), kid };
}

function header(key: Key, extra: Jwk = {}): Jwk {
  return { alg: "ES256", typ: TYP, kid: key.kid, ...extra };
}

function claims(extra: Jwk = {}): Jwk {
  return {
    iss: ISSUER,
    aud: ISSUER,
    sub: "reg_1",
    jti: "jti_1",
    iat: IAT,
    exp: EXP,
    ...extra,
  };
}

/** A compact JWS over any header and claims, signed by `key`'s private half,
 * so a refusal is the verifier's claim check and not a bad signature. */
async function forge(key: Key, head: Jwk, body: Jwk): Promise<string> {
  const input = `${b64json(head)}.${b64json(body)}`;
  const signature = await crypto.subtle.sign(
    SIGN,
    key.pair.privateKey,
    encoder.encode(input),
  );
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

const loadJwk = (jwk: Jwk, issuer = ISSUER) =>
  loadAgentAuthSigner(JSON.stringify(jwk), issuer);

const cached = (secret: string | undefined, issuer = ISSUER) =>
  loadCachedAgentAuthSigner(secret, issuer);

let primary: Key;
let other: Key;
let signer: AgentAuthSigner;

beforeAll(async () => {
  primary = await generateKey();
  other = await generateKey();
  const loaded = await loadAgentAuthSigner(primary.secret, ISSUER);
  assert.ok(loaded, "a freshly generated P-256 key loads");
  signer = loaded;
});

beforeEach(() => {
  resetModuleState();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("loadAgentAuthSigner", () => {
  test("signs an assertion that verifies to its claims", async () => {
    const token = await signer.sign("reg_1", IAT, EXP);
    assert.deepEqual(await signer.verify(token, NOW), {
      registrationId: "reg_1",
      issuedAt: IAT,
      expiresAt: EXP,
    });
    const [head, body, signature] = token.split(".");
    assert.deepEqual(decodeJson(head), {
      alg: "ES256",
      typ: TYP,
      kid: primary.kid,
    });
    const { jti, ...payload } = decodeJson(body) as Jwk;
    assert.match(String(jti), /^jti_[0-9a-f-]{36}$/);
    assert.deepEqual(payload, {
      iss: ISSUER,
      aud: ISSUER,
      sub: "reg_1",
      iat: IAT,
      exp: EXP,
    });
    assert.equal(fromB64url(signature).length, 64);
    const again = await signer.sign("reg_1", IAT, EXP);
    assert.notEqual(again, token, "every assertion carries its own jti");
  });

  test("a forged token with valid claims verifies (the control)", async () => {
    const token = await forge(primary, header(primary), claims());
    assert.deepEqual(await signer.verify(token, NOW), {
      registrationId: "reg_1",
      issuedAt: IAT,
      expiresAt: EXP,
    });
  });

  test("jwks publishes only the public half, as a copy", async () => {
    const expected = {
      keys: [
        {
          kty: "EC",
          crv: "P-256",
          x: primary.jwk.x,
          y: primary.jwk.y,
          alg: "ES256",
          use: "sig",
          key_ops: ["verify"],
          kid: primary.kid,
        },
      ],
    };
    const published = signer.jwks();
    assert.deepEqual(published, expected);
    assert.equal("d" in published.keys[0], false);
    const [key] = published.keys;
    key.key_ops?.push("sign");
    key.x = "changed";
    published.keys.push({ kty: "oct", kid: "another" });
    assert.deepEqual(signer.jwks(), expected);
    const token = await signer.sign("reg_1", IAT, EXP);
    assert.notEqual(await signer.verify(token, NOW), null);
  });

  test("accepts the key with or without its optional members", async () => {
    const bare = without(without(primary.jwk, "key_ops"), "ext");
    const accepted: Jwk[] = [
      primary.jwk,
      bare,
      { ...bare, alg: "ES256", use: "sig", kid: primary.kid },
      { ...bare, key_ops: ["sign"], ext: false },
    ];
    for (const jwk of accepted) {
      const loaded = await loadJwk(jwk);
      assert.ok(loaded, JSON.stringify(Object.keys(jwk)));
      assert.equal(loaded.jwks().keys[0].kid, primary.kid);
    }
  });

  test("refuses a missing, empty or oversized secret", async () => {
    assert.equal(await loadAgentAuthSigner(undefined, ISSUER), null);
    assert.equal(await loadAgentAuthSigner("", ISSUER), null);
    const atLimit = primary.secret.padEnd(4096, " ");
    assert.ok(await loadAgentAuthSigner(atLimit, ISSUER));
    const over = primary.secret.padEnd(4097, " ");
    assert.equal(await loadAgentAuthSigner(over, ISSUER), null);
  });

  test("refuses an issuer that is not an https origin", async () => {
    const issuers = [
      "http://api.metagraph.sh",
      "https://api.metagraph.sh/",
      "https://api.metagraph.sh/oauth",
      "https://user@api.metagraph.sh",
      "api.metagraph.sh",
      "",
    ];
    for (const issuer of issuers) {
      assert.equal(
        await loadAgentAuthSigner(primary.secret, issuer),
        null,
        issuer,
      );
    }
  });

  test("refuses a secret that is not a JSON object", async () => {
    for (const secret of ["{not json", "[]", "null", '"EC"', "42"]) {
      assert.equal(await loadAgentAuthSigner(secret, ISSUER), null, secret);
    }
  });

  test("refuses every malformed key member", async () => {
    const x = String(primary.jwk.x);
    const d = String(primary.jwk.d);
    const short = b64url(crypto.getRandomValues(new Uint8Array(31)));
    const long = b64url(crypto.getRandomValues(new Uint8Array(33)));
    // The control: these spell the very same bytes, so only the spelling
    // can be what is refused.
    assert.deepEqual(fromB64url(nonCanonical(x)), fromB64url(x));
    assert.deepEqual(fromB64url(nonCanonical(d)), fromB64url(d));
    const cases: [string, Jwk][] = [
      ["kty", { ...primary.jwk, kty: "RSA" }],
      ["crv", { ...primary.jwk, crv: "P-384" }],
      ["no x", without(primary.jwk, "x")],
      ["no y", without(primary.jwk, "y")],
      ["no d", without(primary.jwk, "d")],
      ["numeric x", { ...primary.jwk, x: 42 }],
      ["short x", { ...primary.jwk, x: short }],
      ["long y", { ...primary.jwk, y: long }],
      ["short d", { ...primary.jwk, d: short }],
      ["long d", { ...primary.jwk, d: long }],
      ["padded x", { ...primary.jwk, x: `${x}=` }],
      ["base64 alphabet x", { ...primary.jwk, x: `+${x.slice(1)}` }],
      ["non-canonical x", { ...primary.jwk, x: nonCanonical(x) }],
      ["non-canonical d", { ...primary.jwk, d: nonCanonical(d) }],
      ["alg", { ...primary.jwk, alg: "ES384" }],
      ["use", { ...primary.jwk, use: "enc" }],
      ["ext", { ...primary.jwk, ext: "true" }],
      ["key_ops string", { ...primary.jwk, key_ops: "sign" }],
      ["key_ops verify", { ...primary.jwk, key_ops: ["verify"] }],
      ["key_ops both", { ...primary.jwk, key_ops: ["sign", "verify"] }],
      ["key_ops empty", { ...primary.jwk, key_ops: [] }],
      ["kid of another key", { ...primary.jwk, kid: other.kid }],
      ["empty kid", { ...primary.jwk, kid: "" }],
    ];
    for (const [label, jwk] of cases) {
      assert.equal(await loadJwk(jwk), null, label);
    }
  });

  test("refuses a private scalar from another key", async () => {
    assert.equal(await loadJwk({ ...primary.jwk, d: other.jwk.d }), null);
  });

  test("sign refuses an invalid id or time window", async () => {
    const refusals: [string, number, number][] = [
      ["bad id", IAT, EXP],
      ["", IAT, EXP],
      ["x".repeat(129), IAT, EXP],
      ["reg.1", IAT, EXP],
      ["reg_1", IAT, IAT + AGENT_AUTH_ASSERTION_TTL_SECONDS + 1],
      ["reg_1", IAT, IAT],
      ["reg_1", IAT, IAT - 1],
      ["reg_1", 0, 60],
      ["reg_1", IAT + 0.5, EXP],
      ["reg_1", IAT, Number.NaN],
    ];
    for (const [id, issuedAt, expiresAt] of refusals) {
      await assert.rejects(
        signer.sign(id, issuedAt, expiresAt),
        /Invalid agent assertion claims/,
        `${id} ${issuedAt} ${expiresAt}`,
      );
    }
    const longest = await signer.sign("x".repeat(128), IAT, IAT + 1);
    assert.equal(longest.split(".").length, 3);
  });
});

describe("verify", () => {
  test("refuses a non-string, oversized or misshapen token", async () => {
    const token = await signer.sign("reg_1", IAT, EXP);
    const [head, body, signature] = token.split(".");
    assert.equal(await signer.verify(42 as unknown as string, NOW), null);
    assert.equal(await signer.verify("a".repeat(8193), NOW), null);
    const misshapen = [
      `${head}.${body}`,
      `${token}.${signature}`,
      `${head}..${signature}`,
      `${head}.${body}.`,
      "",
    ];
    for (const value of misshapen) {
      assert.equal(await signer.verify(value, NOW), null, value);
    }
  });

  test("refuses a tampered payload or signature", async () => {
    const token = await signer.sign("reg_1", IAT, EXP);
    const [head, body, signature] = token.split(".");
    const payload = b64json(claims({ sub: "reg_2" }));
    assert.equal(
      await signer.verify(`${head}.${payload}.${signature}`, NOW),
      null,
    );
    const first = signature[0] === "A" ? "B" : "A";
    const flipped = `${head}.${body}.${first}${signature.slice(1)}`;
    assert.equal(await signer.verify(flipped, NOW), null);
    // The same signature bytes, spelled differently, are another bearer
    // string for one assertion.
    const respelled = `${head}.${body}.${nonCanonical(signature)}`;
    assert.equal(await signer.verify(respelled, NOW), null);
    const padded = `${head}.${body}.${signature}=`;
    assert.equal(await signer.verify(padded, NOW), null);
    assert.notEqual(await signer.verify(token, NOW), null);
  });

  test("refuses a header that is not exactly this key's", async () => {
    const headers: Jwk[] = [
      header(primary, { jku: "https://evil.example/jwks" }),
      header(primary, { typ: "JWT" }),
      header(primary, { alg: "ES384" }),
      header(primary, { alg: "none" }),
      header(primary, { kid: other.kid }),
      without(header(primary), "kid"),
      without(header(primary), "typ"),
    ];
    for (const forged of headers) {
      const token = await forge(primary, forged, claims());
      assert.equal(
        await signer.verify(token, NOW),
        null,
        JSON.stringify(forged),
      );
    }
  });

  test("refuses claims for another issuer or audience", async () => {
    const refused: Jwk[] = [
      claims({ iss: "https://evil.example" }),
      claims({ aud: "https://evil.example" }),
      claims({ iss: `${ISSUER}/` }),
      claims({ aud: [ISSUER] }),
      without(claims(), "aud"),
      claims({ sub: "bad sub" }),
      claims({ sub: 7 }),
      claims({ jti: "" }),
      without(claims(), "jti"),
      claims({ iat: IAT + 0.5 }),
      claims({ iat: String(IAT) }),
      claims({ exp: IAT + AGENT_AUTH_ASSERTION_TTL_SECONDS + 1 }),
      claims({ exp: IAT }),
    ];
    for (const body of refused) {
      const token = await forge(primary, header(primary), body);
      assert.equal(await signer.verify(token, NOW), null, JSON.stringify(body));
    }
  });

  test("refuses an assertion outside its window", async () => {
    const token = await signer.sign("reg_1", IAT, EXP);
    assert.notEqual(await signer.verify(token, IAT), null);
    assert.notEqual(await signer.verify(token, EXP - 1), null);
    assert.equal(await signer.verify(token, IAT - 1), null, "iat in future");
    assert.equal(await signer.verify(token, EXP), null, "expired");
    const invalidNows = [Number.NaN, IAT + 0.5, -1, Number.POSITIVE_INFINITY];
    for (const now of invalidNows) {
      assert.equal(await signer.verify(token, now), null, String(now));
    }
  });

  test("refuses an assertion signed by another key", async () => {
    const otherSigner = await loadAgentAuthSigner(other.secret, ISSUER);
    assert.ok(otherSigner);
    const theirs = await otherSigner.sign("reg_1", IAT, EXP);
    assert.notEqual(await otherSigner.verify(theirs, NOW), null);
    assert.equal(await signer.verify(theirs, NOW), null);
    // Claiming this key's kid does not make another key's signature verify.
    const borrowed = await forge(other, header(primary), claims());
    assert.equal(await signer.verify(borrowed, NOW), null);
  });

  test("refuses an assertion issued for another issuer", async () => {
    const elsewhere = await loadAgentAuthSigner(
      primary.secret,
      "https://example.com",
    );
    assert.ok(elsewhere);
    const token = await signer.sign("reg_1", IAT, EXP);
    assert.equal(await elsewhere.verify(token, NOW), null);
  });
});

describe("loadCachedAgentAuthSigner", () => {
  test("returns one signer for an unchanged configuration", async () => {
    const [first, concurrent] = await Promise.all([
      cached(primary.secret),
      cached(primary.secret),
    ]);
    assert.ok(first);
    assert.equal(concurrent, first);
    assert.equal(await cached(primary.secret), first);
  });

  test("replaces the signer when the configuration changes", async () => {
    const first = await cached(primary.secret);
    assert.ok(first);
    const second = await cached(other.secret);
    assert.ok(second);
    assert.notEqual(second, first);
    assert.equal(second.jwks().keys[0].kid, other.kid);
    assert.equal(await cached(other.secret), second);
    const elsewhere = await cached(other.secret, "https://example.com");
    assert.ok(elsewhere);
    assert.notEqual(elsewhere, second);
    // One entry: the first configuration is loaded again, not remembered.
    const again = await cached(primary.secret);
    assert.ok(again);
    assert.notEqual(again, first);
    assert.equal(again.jwks().keys[0].kid, primary.kid);
  });

  test("an invalid secret answers null and is not cached", async () => {
    assert.equal(await cached(undefined), null);
    const digest = vi.spyOn(crypto.subtle, "digest");
    const wrongKid = JSON.stringify({ ...primary.jwk, kid: other.kid });
    assert.equal(await cached(wrongKid), null);
    assert.equal(await cached(wrongKid), null);
    // Each call reached the key check again: the failure was not remembered.
    assert.equal(digest.mock.calls.length, 2);
  });

  test("a transient crypto failure is retried", async () => {
    const importKey = vi.spyOn(crypto.subtle, "importKey");
    importKey.mockRejectedValueOnce(new Error("transient"));
    assert.equal(await cached(primary.secret), null);
    const recovered = await cached(primary.secret);
    assert.ok(recovered);
    assert.equal(await cached(primary.secret), recovered);
  });

  test("a stale failed load leaves the newer signer cached", async () => {
    const stale = cached(JSON.stringify({ ...primary.jwk, kid: other.kid }));
    const current = await cached(primary.secret);
    assert.equal(await stale, null);
    assert.ok(current);
    assert.equal(await cached(primary.secret), current);
  });
});
