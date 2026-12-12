export const SIGNING_WITNESS_BLOCK = 9_696_050;
export const SIGNING_WITNESS_TIME = 1_796_956_812_000;

export function accountSigningFixture({
  count = 2,
  fail = false,
}: { count?: number; fail?: boolean } = {}) {
  return {
    NATIVE_CHAIN_READ_STORE: {
      store: {
        async query<Row>() {
          if (fail) throw new Error("signer index unavailable");
          return [
            {
              tx_count: count,
              last_tx_block: count > 0 ? SIGNING_WITNESS_BLOCK : null,
              last_tx_at: count > 0 ? SIGNING_WITNESS_TIME : null,
              floor: 9_000_000,
              head: 9_700_000,
            } as unknown as Row,
          ];
        },
      },
    },
  };
}
