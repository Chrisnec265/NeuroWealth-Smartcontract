/**
 * Account sequence serialiser — Issue #997.
 *
 * Stellar transactions must carry a sequence number that is exactly
 * `account.sequence + 1`.  Submitting two transactions for the same account
 * concurrently would cause the second to fail with `txBAD_SEQ`.
 *
 * `AccountSequenceQueue` serialises all callers for a given account behind a
 * FIFO queue.  Each caller awaits `enqueue()`, which resolves only once every
 * earlier caller has finished and released its turn.  The resolved value is
 * the next sequence number to use; the caller is responsible for incrementing
 * the account's on-chain sequence number before calling `release()`.
 *
 * ### Cancellation
 *
 * A caller that is still waiting (has not yet received its sequence number)
 * can call `cancel(ticket)` on the `Ticket` returned by `enqueue()`.
 * Cancellation:
 *   - Removes the waiter from the queue without consuming a sequence number.
 *   - Rejects the caller's promise with `CancelledError`.
 *   - Does not affect any earlier or later waiter — FIFO order is preserved.
 *   - Is a no-op if the waiter has already been granted (i.e. it is currently
 *     the active caller) or has already settled.
 */

import logger from './logger';

// ── Error types ───────────────────────────────────────────────────────────────

export class CancelledError extends Error {
  constructor(message = 'Request cancelled while waiting for account sequence') {
    super(message);
    this.name = 'CancelledError';
  }
}

// ── Internal types ────────────────────────────────────────────────────────────

interface Waiter {
  /** Unique monotonic identifier for this waiter. */
  id: number;
  resolve: (seq: bigint) => void;
  reject: (err: Error) => void;
  /** True once the waiter has been given its turn or cancelled/rejected. */
  settled: boolean;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Opaque handle returned by `enqueue()`.
 * Hold it to cancel the request before it starts, or discard it after release.
 */
export interface Ticket {
  /** Unique waiter id within the queue instance. */
  readonly id: number;
  /**
   * Cancel this waiter if it is still pending.
   * Safe to call multiple times; subsequent calls are no-ops.
   */
  cancel(): void;
}

export interface AccountSequenceConfig {
  /** Initial sequence number.  Defaults to `0n`. */
  initialSequence?: bigint;
}

/**
 * FIFO queue that serialises access to a single Stellar account's sequence
 * number.
 *
 * Usage:
 * ```ts
 * const q = new AccountSequenceQueue({ initialSequence: 1234n });
 * const ticket = q.enqueue();
 * const seq = await ticket.promise;
 * try {
 *   await submitTransaction(seq);
 * } finally {
 *   q.release();
 * }
 * ```
 */
export class AccountSequenceQueue {
  private sequence: bigint;
  /** Queue of waiters that have not yet received their turn. */
  private pending: Waiter[] = [];
  /** Whether a caller is currently holding the lock (between enqueue resolve and release). */
  private locked = false;
  private idCounter = 0;

  constructor(config: AccountSequenceConfig = {}) {
    this.sequence = config.initialSequence ?? 0n;
  }

  /**
   * Request a turn in the queue.
   *
   * Returns a `Ticket` with an attached `promise`.  The promise resolves to
   * the next sequence number when this caller reaches the head of the queue.
   * It rejects with `CancelledError` if `ticket.cancel()` is called before
   * the turn arrives.
   */
  enqueue(): Ticket & { promise: Promise<bigint> } {
    const id = ++this.idCounter;
    let resolveWaiter!: (seq: bigint) => void;
    let rejectWaiter!: (err: Error) => void;

    const promise = new Promise<bigint>((res, rej) => {
      resolveWaiter = res;
      rejectWaiter = rej;
    });

    const waiter: Waiter = {
      id,
      resolve: resolveWaiter,
      reject: rejectWaiter,
      settled: false,
    };

    const cancel = () => this._cancel(id);

    const ticket: Ticket & { promise: Promise<bigint> } = { id, cancel, promise };

    if (!this.locked && this.pending.length === 0) {
      // Queue is free — grant immediately.
      this.locked = true;
      waiter.settled = true;
      const seq = ++this.sequence;
      logger.debug({ waiterId: id, seq: seq.toString() }, 'AccountSequenceQueue: immediate grant');
      resolveWaiter(seq);
    } else {
      this.pending.push(waiter);
      logger.debug(
        { waiterId: id, queueDepth: this.pending.length },
        'AccountSequenceQueue: enqueued',
      );
    }

    return ticket;
  }

  /**
   * Release the current turn.  The next non-cancelled waiter in the queue is
   * granted its sequence number.
   *
   * Must be called exactly once after a successful `enqueue()` resolve,
   * whether the work succeeded or failed.
   */
  release(): void {
    if (!this.locked) {
      logger.warn('AccountSequenceQueue: release() called when not locked — ignoring');
      return;
    }

    this.locked = false;
    this._drainToNext();
  }

  /** Current depth of the pending queue (excludes the active caller). */
  get queueDepth(): number {
    return this.pending.length;
  }

  /** The last sequence number that was handed out (0n if none yet). */
  get currentSequence(): bigint {
    return this.sequence;
  }

  // ── Private helpers ─────────────────────────────────────────────────────────

  /**
   * Cancel the waiter identified by `id`.  Skips settled waiters silently
   * so double-cancel calls are safe.
   */
  private _cancel(id: number): void {
    const idx = this.pending.findIndex((w) => w.id === id);
    if (idx === -1) {
      // Either already granted (active caller), already settled, or never existed.
      logger.debug({ waiterId: id }, 'AccountSequenceQueue: cancel no-op (not in pending)');
      return;
    }

    const waiter = this.pending[idx];
    if (waiter.settled) return;

    waiter.settled = true;
    this.pending.splice(idx, 1);
    waiter.reject(new CancelledError());
    logger.debug(
      { waiterId: id, remainingDepth: this.pending.length },
      'AccountSequenceQueue: waiter cancelled',
    );
  }

  /**
   * Advance the queue: skip over any cancelled/settled entries and grant
   * the first live waiter.
   */
  private _drainToNext(): void {
    // Prune any stale settled entries at the head (defensive; cancel removes
    // them inline, but guard against future edge cases).
    while (this.pending.length > 0 && this.pending[0].settled) {
      this.pending.shift();
    }

    if (this.pending.length === 0) {
      // Queue empty — nothing to wake.
      return;
    }

    this.locked = true;
    const next = this.pending.shift()!;
    next.settled = true;
    const seq = ++this.sequence;
    logger.debug(
      { waiterId: next.id, seq: seq.toString() },
      'AccountSequenceQueue: granted to next waiter',
    );
    next.resolve(seq);
  }
}
