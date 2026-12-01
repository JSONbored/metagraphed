// The hot tier's deepest retained floor, documented where the prune applies it
// (src/chain-detail-prune.ts). A leaf, so the chain-detail writer can read it
// without bundling the prune.
export const ACCOUNT_EVENTS_MIN_RETAINED_BLOCKS = 9_000;
