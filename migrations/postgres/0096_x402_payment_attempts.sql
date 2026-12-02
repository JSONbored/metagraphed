-- The x402 payment-attempt journal (docs/x402-payments.md): one row per signed
-- payment this deployment has verified, written before the payment is
-- submitted for settlement and claimed once when the paid work may run.
--
-- A signed transfer is identified by what its signature covers, not by the
-- JSON around it (src/x402-identity.ts): on an EVM network the payer and the
-- authorization nonce, on Solana the signed message. `identity_key` is the
-- SHA-256 of that identity with its network and asset; `request_fingerprint`
-- the SHA-256 of the exact method, URL and body bytes the payment was
-- presented with. Both are lowercase hex.
--
--   pending   verified and bound to one request; the facilitator URL and the
--             exact envelope are kept so an ambiguous settlement (a timeout, a
--             lost reply) is retried with the same bytes against the same
--             facilitator, and never re-quoted or re-signed.
--   consumed  settled and claimed by exactly one execution of that request.
--             The envelope is discarded and the facilitator's receipt kept,
--             permanently: deleting a consumed row would let the same signed
--             payment buy the work again.
--
-- A payment presented with another request is refused against its binding
-- (409), and a consumed one answers its saved receipt instead of the work.
-- Nothing here holds a key or can move funds: every row is a payer's own
-- signed authorization, which only the facilitator can submit.
--
-- The table starts empty and nothing here fills it. The application that
-- writes it refuses to start until its login holds every relation it declares
-- (src/native-source-manifest.ts), so the grant comes with the deployment's own
-- grants and not from this file.
SET LOCAL lock_timeout = '10s';

CREATE TABLE app.x402_payment_attempts (
  identity_key text COLLATE "C" PRIMARY KEY
    CHECK (identity_key ~ '^[0-9a-f]{64}$'),
  request_fingerprint text COLLATE "C" NOT NULL
    CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
  facilitator_url text NOT NULL
    CHECK (facilitator_url ~ '^https?://' AND char_length(facilitator_url) <= 2048),
  envelope text,
  payer text NOT NULL CHECK (char_length(payer) <= 128),
  state text COLLATE "C" NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'consumed')),
  receipt text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (state = 'pending' AND envelope IS NOT NULL AND receipt IS NULL)
    OR (state = 'consumed' AND envelope IS NULL AND receipt IS NOT NULL)
  ),
  CHECK (updated_at >= created_at)
);
