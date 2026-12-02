# Native RPC usage retention

The native RPC proxies record one row per proxied request in `app.rpc_requests`
(migration 0082): its time, pool, network, the endpoint and provider that served
it (NULL when none did), the cache disposition, whether it succeeded, and its
attempts, latency in milliseconds and HTTP status as integers.

Rows are pruned by age alone, both pools alike: a call deletes at most 10,000 of
the oldest rows past the configured retention (31 to 93 days), and the
largest window `/api/v1/rpc/usage` serves is 30 days.

## The retired archive

Migrations 0042 and 0043 held the public pool's rows until an exporter had
committed each UTC day to an Iceberg table and recorded a receipt
(`app.rpc_usage_archive_days`, through `app.rpc_usage_record_archive`). No
exporter ever recorded one, so the public pool's rows were never pruned.
Migration 0082 retires that machinery from the serving path: the new table
carries no archive state, and its prune waits on no receipt.

`app.rpc_usage_events`, `app.rpc_usage_archive_days`,
`app.rpc_usage_prune_state` and the functions `app.rpc_usage_day_fingerprint`,
`app.rpc_usage_record_archive` and `app.rpc_usage_prune` stay, unchanged, until
the change that drops them: the previous image still runs against them during
a rollout or a rollback, and a trigger copies its writes into
`app.rpc_requests`.
