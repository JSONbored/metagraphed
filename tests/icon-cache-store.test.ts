import assert from "node:assert/strict";
import { test } from "vitest";
import { iconCacheStore, MAX_ICON_BYTES } from "../src/icon-cache-store.ts";

test("icons retain exact bytes, metadata and shared negatives in the generated-artifact store", async () => {
  // The store port as the ops store implements it: exact JSON text per key.
  const rows = new Map<string, string>();
  const artifacts = {
    async get(key: string) {
      const payload = rows.get(key);
      return payload === undefined ? null : (JSON.parse(payload) as unknown);
    },
    async put(key: string, payload: string) {
      rows.set(key, payload);
    },
  };
  {
    const store = iconCacheStore(artifacts)!;
    const key = "icon-cache/example.com/64";
    assert.equal(await store.get(key), null);
    const backing = Uint8Array.from({ length: 1024 }, (_, i) => i % 256);
    const image = backing.subarray(17, 917);
    const metadata = {
      httpMetadata: { contentType: "image/x-icon", cacheControl: "immutable" },
    };
    await store.put(key, image, metadata);
    const first = await iconCacheStore(artifacts)!.get(key);
    assert.deepEqual(new Uint8Array(first!.body), image);
    assert.equal(first!.size, image.byteLength);
    assert.deepEqual(first!.httpMetadata, metadata.httpMetadata);
    assert.equal(first!.customMetadata, undefined);
    const maximum = new Uint8Array(MAX_ICON_BYTES).fill(255);
    await store.put(key, maximum.buffer, metadata);
    assert.deepEqual(new Uint8Array((await store.get(key))!.body), maximum);
    await assert.rejects(
      store.put(key, new Uint8Array(MAX_ICON_BYTES + 1), {}),
    );
    assert.deepEqual(new Uint8Array((await store.get(key))!.body), maximum);
    const negative = { negative: "transient", negative_at: "1790480000000" };
    await store.put(key, new Uint8Array(0), { customMetadata: negative });
    const second = await iconCacheStore(artifacts)!.get(key);
    assert.equal(second!.size, 0);
    assert.equal(second!.body.byteLength, 0);
    assert.deepEqual(second!.customMetadata, negative);
    assert.equal(second!.httpMetadata, undefined);
    assert.equal(rows.size, 1);

    const overwrite = (value: unknown) => rows.set(key, JSON.stringify(value));
    for (const value of [
      {},
      { data: 123 },
      { data: Buffer.alloc(MAX_ICON_BYTES + 3).toString("base64") },
      { data: Buffer.alloc(MAX_ICON_BYTES + 1).toString("base64") },
    ]) {
      overwrite(value);
      assert.equal(await store.get(key), null);
    }
    overwrite({ data: "%" });
    await assert.rejects(store.get(key));
  }
  assert.equal(iconCacheStore(undefined), undefined);
});
