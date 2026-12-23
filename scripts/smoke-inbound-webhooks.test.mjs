import assert from "node:assert/strict";
import { test } from "node:test";
import { createCleanupScope } from "./smoke-inbound-webhooks.mjs";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("normal and signal cleanup share one reverse-order disposal", async () => {
  const scope = createCleanupScope();
  const order = [];
  scope.register(async () => { order.push("worker"); });
  scope.register(async () => { order.push("receiver"); });
  const first = scope.cleanup();
  assert.equal(scope.cleanup(), first);
  await first;
  assert.deepEqual(order, ["receiver", "worker"]);
  assert.throws(() => scope.assertActive(), /stopping/);
  assert.throws(() => scope.register(async () => {}), /stopping/);
});

test("interruption during Worker restart cannot spawn a replacement", async () => {
  const scope = createCleanupScope();
  const stopping = deferred();
  const stopWorker = () => stopping.promise;
  scope.register(stopWorker);
  let replacementSpawned = false;
  const restart = (async () => {
    await stopWorker();
    scope.assertActive(); // Same synchronous pre-spawn guard as startWorker.
    replacementSpawned = true;
  })();
  const interrupted = scope.cleanup();
  const rejectedRestart = assert.rejects(restart, /stopping/);
  stopping.resolve();
  await Promise.all([interrupted, rejectedRestart]);
  assert.equal(replacementSpawned, false);
});

test("cleanup waits for all owned resources", async () => {
  const scope = createCleanupScope();
  const worker = deferred();
  const receiver = deferred();
  scope.register(() => worker.promise);
  scope.register(() => receiver.promise);
  let complete = false;
  const cleanup = scope.cleanup().then(() => { complete = true; });
  worker.resolve();
  await Promise.resolve();
  assert.equal(complete, false);
  receiver.resolve();
  await cleanup;
  assert.equal(complete, true);
});
