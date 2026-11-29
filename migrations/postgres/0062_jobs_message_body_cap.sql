-- The native queue's table admits what its transport admits.
--
-- 0026 capped jobs.messages.body at Cloudflare Queues' 128 KB, while the
-- transport that writes it (src/pg-queue.ts, NATIVE_QUEUE_MESSAGE_MAX_BYTES)
-- accepts 1 MiB so that one indivisible sync group fits in one message. The two
-- disagreed: the sync-batch packer, told the cap was 1 MiB, sent
-- nominator-positions' largest coldkey (1,338 positions, 228 KB on 2026-11-27)
-- whole, and the table refused the row the transport had accepted. The route
-- answered 502 on every pass and the producer backed off a day at a time.
--
-- Relaxing a check: every stored row already satisfies the new bound.
ALTER TABLE jobs.messages DROP CONSTRAINT messages_body_check;
ALTER TABLE jobs.messages
  ADD CONSTRAINT messages_body_check CHECK (octet_length(body) <= 1048576);
