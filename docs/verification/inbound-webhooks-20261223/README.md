# Inbound webhook reliability: offline Spock runs (2026-12-23)

Original base: `3a63daf`; final causal-witness/strengthened-prefix verification base: `6b43433` (includes the integrator's queued-payload correction). Isolated branch: `test/webhook-spock`.
Models: [`specs/inbound_webhooks.spock`](../../../specs/inbound_webhooks.spock).
Native DST configuration: [`specs-dst/inbound_webhooks.spock`](../../../specs-dst/inbound_webhooks.spock).
No deployment, live callback, external traffic, security probing, or cryptographic checking.

## Tools and exact commands

Actual installed CLI: `/Users/leostera/.cargo/bin/spock`, **0.18.0**. It is not on this session's default PATH. The existing project dependency is **0.15.0**; no dependency versions were changed.

From the repository root:

```sh
SPOCK=/Users/leostera/.cargo/bin/spock
$SPOCK --version
$SPOCK check specs/inbound_webhooks.spock --local --no-config --no-cache --exact \
  --workers 1 --max-memory 1G --max-distinct 100000 --json
$SPOCK check specs-dst/inbound_webhooks.spock --root . --model ingress_dst \
  --local --no-config --no-cache --exact --workers 1 --max-memory 1G \
  --max-distinct 100000 --json
$SPOCK test specs-dst/inbound_webhooks.spock --root . --mode=dst \
  --test ingress_sqlite_dst --local --json
```

The spelling `--mode=dst` is accepted by the actual 0.18 CLI; the test block also declares `mode = dst;`. All checks are local. The model checks use finite exhaustive BFS, not bounded SMT, induction, random simulation, a fabricated Spock implementation, or a replacement checker. The distinct-state budget is a stop-on-error safety bound; none was hit.

Compatibility command actually run with the already installed pinned binary:

```sh
../test-webhook-reliability/node_modules/.bin/spock --version # spock 0.15.0
../test-webhook-reliability/node_modules/.bin/spock check \
  specs/inbound_webhooks.spock --no-cache --workers 1 --json
# In a normally installed checkout the equivalent is pnpm exec spock check ...
```

Latest reports: `models-0.18.0-causal-restart.jsonl`, `models-0.15.0-causal-restart.jsonl`, and `dst-model-0.18.0-causal-restart.jsonl`. Both versions grade all **16 models** as expected, with no unchecked properties. These include four unrestricted safety models, three separate causally ordered restart-witness models, and nine expected invariant violations. Prior `models-*.jsonl`/`provenance.json` artifacts remain intact as historical runs; their restart witnesses were weaker and are superseded by the causal-witness reports.

### Compatibility boundaries encountered

- The installed 0.15 parser rejects quoted `entry` strings in 0.18 test blocks, so the DST config is **outside** recursively checked `specs/`. Model transitions are imported, not copied.
- Reachability uses named predicates rather than 0.18-only `fn(s) { ... }` expression syntax, allowing the same model source to pass 0.15.
- Finite models are named `*_bounded`, not `*_safe`, so the existing `spock prove specs --filter safe` does not accidentally select finite branching-reachability checks.
- All global constants are explicitly bound: leaving an unrelated constant unbound made the CLI select induction, which is not finite model checking and cannot establish the reachability properties.
- Native DST validates traces, not branching temporal properties. Its imported runtime model therefore retains invariants/step properties but has no branching properties. Reachability remains separately checked exhaustively.
- The native Bun runtime imports the entry's `run(ctx)` export. It is not a standalone subprocess reading argv/environment variables. Imported action names use the `hooks::IngressState::` prefix.

## Exhaustive model results

| Model | Distinct states | Generated | Depth | Non-vacuous reachable scenarios |
|---|---:|---:|---:|---|
| `ingress_bounded` | 297 | 899 | 13 | overlapping requests, rollback/retry, restart then dedup, expiry/reaccept |
| `delivery_bounded` | 1176 | 2867 | 13 | repeated callback after ack failure with restart, alarm recovery, gap-conservative cursor, subscription expiry |
| `replay_bounded` | 8 | 20 | 3 | full replay, truncated old cursor, exact retained boundary |
| `history_bounded` | 34 | 68 | 8 | replay eviction with pending queue, evicted payload delivered after restart |

All four unrestricted safety models pass with their original distinct/generated/depth counts unchanged. The complete 16-model reports contain **13 successful shortest reachability witnesses**. Restart reachability is checked in three separate bounded models, using witness-only restart guards; an early empty restart cannot satisfy them:

| Restart-witness model | Distinct/generated/depth | Shortest causal trace after init |
|---|---|---|
| `ingress_restart_witness` | 261/723/13 | begin, durable commit, **restart**, begin, duplicate commit |
| `delivery_restart_witness` | 833/1699/14 | arm, receipt 1, failed ack, **restart**, receipt 2, successful ack |
| `history_restart_witness` | 23/41/8 | publish ×3 (oldest publicly evicted but pending payload retained), **restart**, drain oldest |

The witness guards do **not** replace or constrain general safety exploration. Saved NDJSON traces are in `witnesses/`; `causal-restart-witness-review.json` records the actual before/after-restart states. Ingress has one committed event and retained dedup before reopening; delivery has one external receipt, a failed ack and pending event 1 before reopening; history has an evicted replay row and still-pending payload before reopening. This is bounded abstract persistence evidence, not a power-loss proof.

Nine additional models must fail their named invariant and do, demonstrating that the checks are capable of rejecting the relevant broken behavior:

| Expected violation | Shortest states (including init) |
|---|---:|
| stale pre-transaction dedup check | 5 |
| partial transaction rollback | 3 |
| false lifetime exactly-once ingress claim | 6 |
| dropping a queue item on failed ack | 4 |
| callback cursor skips an older pending event | 3 |
| false exactly-once external callback claim | 5 |
| silent replay gap | 3 |
| replay eviction removes a still-pending payload | 4 |
| replay eviction silently drops delivery when drained | 5 |

Direct replay files are in `counterexamples/`; `counterexample-replays-causal-restart.log` records all nine actual replays against the revised model source, each ending in the intended invariant violation (exit **12**, not a parser/driver error). For example:

```sh
$SPOCK trace specs/inbound_webhooks.spock \
  docs/verification/inbound-webhooks-20261223/counterexamples/bug_history_eviction_silently_drops_delivery.ndjson \
  --model bug_history_eviction_silently_drops_delivery --no-daemon --json
# expected exit 12: HistoryState::accepted_delivery_not_lost, line 5
```

## Model scope and semantic boundaries

- **Ingress:** two overlapping request slots, one source-scoped delivery ID, at most two accepted events across one retention expiry, one restart. The SQLite transaction is the atomic linearization point. Its replay log, legacy queue, SEP queue, and dedup key commit/roll back together. Asynchronous preparation is outside that point.
- **Delivery:** one subscription, two pending sequence numbers, at most two receiver acceptances per event, one restart. Callback acceptance is separate from durable acknowledgement. Retries may repeat a callback; ingress dedup does not imply exactly-once callbacks. A serialized worker batch may select a later event when an earlier event is not due; its advertised cursor must not skip the gap.
- **Alarms:** failure changes scheduling, not durable queues. Recovery is reachable, not promised under a scheduler that always fails. Subscription expiry is an explicit policy termination, modeled between calls.
- **Replay:** two matching retained records, cursors 0/1, one oldest-row eviction. Poll returns retained records after the cursor and signals truncation for a missing prefix. This is not callback acknowledgement and does not mutate delivery obligations.
- **History/queue boundary:** three accepted events with public replay cap two, one subscriber. The real regression uses 1001 events/cap 1000. Replay eviction must not remove payload availability for a pending callback. `payload_available` abstracts either retained/pinned backing data or a private durable payload copy; it does not dictate a storage design. Missing shared payload is not an allowed terminal outcome.

No unbounded proof, unlimited capacity claim, fairness-based eventual-delivery guarantee, cross-batch mutual exclusion proof, full Cloudflare runtime simulation, or real network behavior is claimed. Delivery/replay/history are model checks plus the independent functional conformance suite; only ingress is currently connected to native Spock DST.

## Implementation-backed DST

The peer-owned entry `packages/mcpfs-server/test/inbound-webhook-dst.ts` calls real production `publishIncomingWebhook` with file-backed SQLite, actual SQL transactions, both subscription queues, and database close/reopen. Only request-phase/history flags are adapter-owned; durable counts/retained state are observed from SQLite.

Every seed starts with a mandatory overlap/rollback/retry/restart/dedup/expiry/reaccept prefix. Both requests that observed the dedup key absent complete their commits **before** reopening; the second commit must deduplicate. A separate rollback/retry is retained. The suffix varies enabled requests. Transaction faults throw after an actual legacy queue insert, SEP queue insert, or dedup insert, then execute SQLite rollback. Retention has no standalone production API, so the `expire` observation executes the exact production cleanup `DELETE` at its cutoff; subsequent admissions still call production code. No live fetch occurs; callback verification uses an in-memory response fixture.

Actual 0.18 native Bun DST passes **8 seeds (0–7) × 32 steps**, strict coverage **5/5 actions, 11/11 fields**, with no missing coverage. See `ingress-dst-stale-snapshot-8x32.json`. Explicit seed **0** replay also passes with the same strict coverage (`ingress-dst-stale-snapshot-seed0-replay.json`). `provenance-causal-restart.json` identifies the revised model/adapter source blobs and production base. Earlier `ingress-dst-8x32.json` and `ingress-dst-seed0-replay.json` are preserved historical results, before the stronger stale-snapshot prefix. Replay:


```sh
$SPOCK test specs-dst/inbound_webhooks.spock --root . --mode=dst \
  --test ingress_sqlite_dst --local --seed 0 --steps 32 --json
```

Bun was `1.4.4`, Node was `v26.13.0`. The initial imported-config run exposed only a namespace error (seed 0, bare `IngressState::begin` versus imported `hooks::IngressState::begin`); the peer-owned adapter correction fixed it before the recorded passing runs. The independent functional suite reproduced the public history-loss defect before the integrator's correction; the safe history model does not claim the original `3a63daf` baseline already preserved pending payloads.
