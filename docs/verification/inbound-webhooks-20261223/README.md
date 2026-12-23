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

## Final clean combined integration verification

Checked code HEAD: **`07a4a2cb94ce68e25fa64c0fdda9959d09c5a349`**, branch `test/webhook-spock-dst-integration`, clean and unchanged before/after. All gates below ran **sequentially**, exit **0** overall. Subsequent commits add evidence/documentation only, not another claimed execution on a different HEAD. See [`integration-provenance.json`](integration-provenance.json), [`integration-sequential-validation.log`](integration-sequential-validation.log) and [`integration-offline-acceptance.log`](integration-offline-acceptance.log).

| Gate | Result |
|---|---|
| Pinned Spock 0.15 full `check specs` | **149/149** expectations matched; no unchecked scope |
| Pinned Spock 0.15 existing `prove specs --filter safe` | **33/33 proved**; no unchecked scope |
| Spock 0.18 exhaustive webhook models | **16/16** expectations; seven expected-ok models, nine expected invariant violations, 13 reachability witnesses |
| Spock 0.18 imported native-DST model | **1/1** expected-ok |
| **Actual Spock native Bun DST** | **8 seeds (0–7) × 32 steps**, strict **5/5 actions, 11/11 fields**, no missing coverage |
| Actual Spock seed **0** replay | **PASS**, same strict coverage |
| Counterexample replays | All **9** fail the intended invariant (exit **12**), not a driver/parser error |
| Existing process-lifecycle contracts | **3/3 PASS** |
| Complete `node scripts/offline-acceptance.mjs` | **61** runner contracts; Worker/web/groceries typechecks; **541 root / 155 groceries / 10 Maps PASS** |

Exact principal commands, from repository root:

```sh
node_modules/.bin/spock check specs --workers 2 --no-config --no-cache --json
node_modules/.bin/spock prove specs --filter safe --workers 2 --no-cache --json
/Users/leostera/.cargo/bin/spock test specs-dst/inbound_webhooks.spock --root . \
  --mode=dst --test ingress_sqlite_dst --seed-start 0 --seeds 8 --steps 32 --local --json
node --test scripts/smoke-inbound-webhooks.test.mjs
node scripts/offline-acceptance.mjs
```

The ordinary offline bundle is **not Spock DST**. Historical clean acceptance on `3a63daf` passed 511 root / 155 groceries / 10 Maps plus 61 runner contracts, but did not invoke `spock check`, `prove` or `test`. That baseline selected **zero** native DST tests; zero-test exit 0 was not accepted as evidence. The repository's pinned Spock 0.15 rejects `spock test` (exit 2); the explicitly named, already-installed 0.18 runner was used without changing dependencies. An initial combined validation attempt stopped on an unsupported 0.15 `prove --no-config` flag (exit 2); the invocation was corrected without source changes. All preparatory logs remain under `/tmp/mcpfs-webhook-dst-integration-20261223/`, including `attempt1-*`.

### Confirmed defect and independent review

Independent file-backed SQLite regression at `cddb0c7`: **four failures / 22 passes**, preserved in [`integration-reliability-red.log`](integration-reliability-red.log). Both delivery engines silently lost pending callbacks after either the 1,000-row replay cap or seven-day age pruning removed their shared payload. Each regression now passes through replay pruning, database reopen, callback 503, another reopen and successful retry, while public replay remains bounded.

The minimal production correction uses a private shared payload table for referenced events **about to leave** public replay. It captures existing queued payloads before pruning, indexes queue references, preserves ownership across both engines, and collects private payloads only after all queue references disappear. Mixed nonmonotone timestamps follow the same age-then-row pruning order. Missing payloads already pruned before upgrade are **unrecoverable**; retained terminal diagnostics replace silent queue deletion. No production data was inspected or modified. Queue spool storage can exceed the public replay cap; no throughput or unlimited-capacity claim is made.

`mac_studio:0dbf702d-177f-475b-9765-3bbe6006fc2a` authored and validated the native DST driver, and independently approved final production `a1c8d98`, causal model `161eeb6`, configuration/notes and causal witness traces. `mac_studio:0a54f4eb-edd3-47a4-a0c2-86e0d0afd943` independently reviewed driver `41ed10b`/`6b43433` and ran strict DST plus seed-0 replay. Driver-author validation is distinct from independent driver review. The combined root suite includes **30** new functional cases: upgrade backfill, shared ownership/cleanup, unrecoverable-gap diagnostics, mixed-age pruning and six handwritten schedules with seeds `[1, 17, 3415, 0x5eed, 0xc0ffee, 0xdecafbad]` × 128 commands. Those Vitest schedules are distinct from the actual Spock DST reports [`integration-dst-8x32.json`](integration-dst-8x32.json) and [`integration-dst-seed0.json`](integration-dst-seed0.json).

Historical raw artifacts are preserved. Native DST remains **ingress-only**; delivery/replay/history have finite model checks and independent functional conformance, not native DST. No power-loss, fairness-liveness, full Cloudflare-runtime, live-provider, security-probing, release, deployment or external-launch approval is claimed.
