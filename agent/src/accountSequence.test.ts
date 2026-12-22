/**
 * Unit tests for AccountSequenceQueue — Issue #997.
 *
 * Run with:
 *   ts-node --transpile-only src/accountSequence.test.ts
 *
 * Covers:
 *  - FIFO ordering under sequential and concurrent callers
 *  - Cancellation of a middle waiter preserves order of surviving waiters
 *  - Cancelled waiter consumes no sequence number
 *  - Cancelling the head waiter (after it has been granted) is a no-op
 *  - Double-cancel is a no-op
 *  - release() on an idle queue logs a warning and does not throw
 *  - Queue depth tracking
 */

import { AccountSequenceQueue, CancelledError } from './accountSequence';

// ── Minimal test harness (matches the pattern used across this module) ────────

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string): void {
  if (!condition) {
    console.error(`  FAIL: ${message}`);
    failed++;
    throw new Error(message);
  }
  console.log(`  PASS: ${message}`);
  passed++;
}

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  console.log(`\n[TEST] ${name}`);
  try {
    await fn();
  } catch {
    // Individual assertion errors are already logged by assert().
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Collect the settled order of resolved sequence numbers. */
function makeCollector() {
  const order: bigint[] = [];
  return {
    record: (seq: bigint) => order.push(seq),
    get order() {
      return order;
    },
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

await test('single caller gets sequence 1 immediately', async () => {
  const q = new AccountSequenceQueue({ initialSequence: 0n });
  const ticket = q.enqueue();
  const seq = await ticket.promise;

  assert(seq === 1n, `expected sequence 1n, got ${seq}`);
  assert(q.queueDepth === 0, 'queue should be empty while caller holds the lock');
  q.release();
  assert(q.currentSequence === 1n, 'currentSequence should be 1n after one grant');
});

await test('two sequential callers receive incrementing sequence numbers', async () => {
  const q = new AccountSequenceQueue({ initialSequence: 10n });

  const t1 = q.enqueue();
  const seq1 = await t1.promise;
  assert(seq1 === 11n, `first seq should be 11n, got ${seq1}`);
  q.release();

  const t2 = q.enqueue();
  const seq2 = await t2.promise;
  assert(seq2 === 12n, `second seq should be 12n, got ${seq2}`);
  q.release();
});

await test('FIFO: three concurrent waiters are granted in order', async () => {
  const q = new AccountSequenceQueue({ initialSequence: 0n });
  const collector = makeCollector();

  // Enqueue all three before any release — only the first is granted immediately.
  const t1 = q.enqueue();
  const t2 = q.enqueue();
  const t3 = q.enqueue();

  assert(q.queueDepth === 2, `pending depth should be 2, got ${q.queueDepth}`);

  // Wire up side-effect capture before we release.
  const done1 = t1.promise.then((seq) => {
    collector.record(seq);
    q.release();
  });
  const done2 = t2.promise.then((seq) => {
    collector.record(seq);
    q.release();
  });
  const done3 = t3.promise.then((seq) => {
    collector.record(seq);
    q.release();
  });

  // t1 was already granted; awaiting its promise flushes the microtask queue.
  await Promise.all([done1, done2, done3]);

  assert(collector.order.length === 3, 'all three callers should have resolved');
  assert(collector.order[0] === 1n, `first resolved seq should be 1n, got ${collector.order[0]}`);
  assert(collector.order[1] === 2n, `second resolved seq should be 2n, got ${collector.order[1]}`);
  assert(collector.order[2] === 3n, `third resolved seq should be 3n, got ${collector.order[2]}`);
  assert(q.queueDepth === 0, 'queue should be empty after all callers finish');
});

await test('cancelling the middle waiter preserves FIFO order of survivors', async () => {
  const q = new AccountSequenceQueue({ initialSequence: 0n });
  const collector = makeCollector();

  const t1 = q.enqueue(); // granted immediately
  const t2 = q.enqueue(); // pending — will be cancelled
  const t3 = q.enqueue(); // pending — must still receive seq 2 after t2 is cancelled

  assert(q.queueDepth === 2, `pending depth should be 2 before cancel, got ${q.queueDepth}`);

  // Cancel t2 before it is ever granted.
  t2.cancel();
  assert(q.queueDepth === 1, `pending depth should be 1 after cancel, got ${q.queueDepth}`);

  // t2's promise must reject with CancelledError.
  let t2Error: Error | null = null;
  const catchT2 = t2.promise.catch((err: Error) => {
    t2Error = err;
  });

  // Release t1; t3 (not t2) must be next.
  const done1 = t1.promise.then((seq) => {
    collector.record(seq);
    q.release();
  });
  const done3 = t3.promise.then((seq) => {
    collector.record(seq);
    q.release();
  });

  await Promise.all([done1, done3, catchT2]);

  assert(t2Error instanceof CancelledError, 't2 should reject with CancelledError');
  assert(collector.order.length === 2, 'only two callers should have resolved');
  assert(collector.order[0] === 1n, `t1 should get seq 1n, got ${collector.order[0]}`);
  assert(collector.order[1] === 2n, `t3 should get seq 2n (skips cancelled t2), got ${collector.order[1]}`);
});

await test('cancelled waiter consumes no sequence number', async () => {
  const q = new AccountSequenceQueue({ initialSequence: 100n });

  const t1 = q.enqueue(); // granted: seq 101
  const t2 = q.enqueue(); // pending — will be cancelled
  const t3 = q.enqueue(); // pending — should receive seq 102, not 103

  t2.cancel();

  const seq1 = await t1.promise;
  assert(seq1 === 101n, `t1 should get 101n, got ${seq1}`);
  q.release();

  const seq3 = await t3.promise;
  assert(seq3 === 102n, `t3 should get 102n (no seq consumed for t2), got ${seq3}`);
  q.release();

  assert(q.currentSequence === 102n, `final sequence should be 102n, got ${q.currentSequence}`);
});

await test('cancelling the active caller (after grant) is a no-op', async () => {
  const q = new AccountSequenceQueue({ initialSequence: 0n });
  const t1 = q.enqueue(); // granted immediately

  const seq = await t1.promise;
  assert(seq === 1n, `expected 1n, got ${seq}`);

  // Cancel after already granted — must not throw or corrupt the queue.
  t1.cancel();

  q.release();

  // A subsequent caller must still work normally.
  const t2 = q.enqueue();
  const seq2 = await t2.promise;
  assert(seq2 === 2n, `t2 should get 2n after no-op cancel of t1, got ${seq2}`);
  q.release();
});

await test('double-cancel is a no-op and does not throw', async () => {
  const q = new AccountSequenceQueue({ initialSequence: 0n });

  const t1 = q.enqueue(); // granted
  const t2 = q.enqueue(); // pending

  // Cancel t2 twice — second call must not throw or corrupt the queue.
  t2.cancel();
  t2.cancel(); // no-op

  let rejected = false;
  const catchT2 = t2.promise.catch(() => {
    rejected = true;
  });

  q.release(); // releases t1; queue now empty (t2 already removed)
  await catchT2;

  assert(rejected, 't2 promise should have rejected');
  assert(q.queueDepth === 0, 'queue should be empty after double-cancel');
});

await test('release on an idle queue does not throw', async () => {
  const q = new AccountSequenceQueue({ initialSequence: 0n });

  let threw = false;
  try {
    q.release(); // nothing is locked — should warn and return cleanly
  } catch {
    threw = true;
  }

  assert(!threw, 'release() on idle queue must not throw');
  assert(q.currentSequence === 0n, 'sequence must be unchanged after spurious release');
});

await test('cancelling the first waiter (before its grant) hands turn to second', async () => {
  const q = new AccountSequenceQueue({ initialSequence: 0n });

  // Artificially fill the lock so t1 goes into pending.
  const tPrime = q.enqueue(); // granted: seq 1
  const t1 = q.enqueue();    // pending
  const t2 = q.enqueue();    // pending

  t1.cancel(); // remove t1 from pending while tPrime still holds the lock

  const catchT1 = t1.promise.catch((err) => err);

  // Release tPrime — t2 (not t1) must be next.
  const primeDone = tPrime.promise.then(() => q.release());
  const t2Done = t2.promise.then((seq) => {
    q.release();
    return seq;
  });

  const [, t1Result, seq2] = await Promise.all([primeDone, catchT1, t2Done]);

  assert(t1Result instanceof CancelledError, 't1 should be a CancelledError');
  assert(seq2 === 2n, `t2 should receive seq 2n, got ${seq2}`);
});

await test('queueDepth tracks pending waiters correctly', async () => {
  const q = new AccountSequenceQueue({ initialSequence: 0n });

  assert(q.queueDepth === 0, 'depth 0 before any enqueue');

  const t1 = q.enqueue();
  assert(q.queueDepth === 0, 'depth 0 while t1 holds the lock (no pending)');

  const t2 = q.enqueue();
  assert(q.queueDepth === 1, 'depth 1 after t2 enqueued');

  const t3 = q.enqueue();
  assert(q.queueDepth === 2, 'depth 2 after t3 enqueued');

  t2.cancel();
  assert(q.queueDepth === 1, 'depth 1 after t2 cancelled');

  // Drain.
  await t1.promise;
  q.release();
  await t3.promise;
  q.release();

  assert(q.queueDepth === 0, 'depth 0 after all resolved');
});

// ── Summary ───────────────────────────────────────────────────────────────────

console.log(`\n${'─'.repeat(60)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
