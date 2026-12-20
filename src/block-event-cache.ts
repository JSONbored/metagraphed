// A replay can add missing account events to an already finalized block.
// Version the entire family of pages together. A read that started before
// the commit can then finish writing only to the old cache key.
export class BlockEventRevisions {
  private readonly revisions = new Map<string, number>();
  private fallback = 0;
  private revision = 0;

  private readonly capacity: number;

  constructor(capacity = 8192) {
    this.capacity = capacity;
  }

  version(ref: string): number {
    const key = ref.toLowerCase().replace(/^0+(?=\d)/, "");
    return this.revisions.get(key) ?? this.fallback;
  }

  repaired(blocks: readonly Record<string, unknown>[]): void {
    const revision = ++this.revision;
    for (const block of blocks) {
      if (this.revisions.size + 2 > this.capacity) {
        // Forgetting a ref must never resurrect its pre-repair pages.
        // Advance the whole namespace even for a batch larger than the cap.
        this.revisions.clear();
        this.fallback = revision;
        return;
      }
      this.revisions.set(String(block.block_number), revision);
      this.revisions.set(String(block.block_hash).toLowerCase(), revision);
    }
  }
}

// The native reader and writer share one process cache. A hosted Cache API
// has no such lifecycle or shared writer and keeps its normal expiry.
export function blockEventRevisions(): BlockEventRevisions | undefined {
  const storage = globalThis as {
    caches?: { default?: { blockEvents?: BlockEventRevisions } };
  };
  return storage.caches?.default?.blockEvents;
}
