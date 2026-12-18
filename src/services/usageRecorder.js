// Writes usage logs OFF the request path, in batches ("write-behind").
//
// Why not just `await UsageLog.create(...)` in the route?
//   1. Latency: the client would wait for an extra DB write on every request.
//   2. Coupling: if Mongo is slow, every chat request becomes slow.
//   3. Throughput: one insertMany of 100 rows is far cheaper than 100 inserts.
//
// Trade-off: rows sit in memory for up to `flushIntervalMs`. If the process
// crashes hard, those rows are lost. For analytics that's acceptable; graceful
// shutdown calls stop(), which flushes what's left. (Budgets in M6 do NOT use
// this path: money checks must be exact and immediate, so they live in Redis.)
import { logger } from '../lib/logger.js';

/**
 * @param {object} opts
 * @param {import('mongoose').Model} opts.model   Mongoose model to insert into
 * @param {number} [opts.flushIntervalMs]          flush at least this often
 * @param {number} [opts.maxBatch]                 flush early when this many rows are waiting
 * @param {number} [opts.maxQueue]                 hard cap on memory: beyond this, drop oldest
 */
export function createUsageRecorder({ model, flushIntervalMs = 1000, maxBatch = 100, maxQueue = 10_000 }) {
  let queue = [];
  let flushing = null; // the in-flight flush promise, so flushes never overlap
  let dropped = 0;

  const timer = setInterval(() => void flush(), flushIntervalMs);
  timer.unref(); // never keep the process alive just for this timer

  function record(entry) {
    queue.push(entry);
    // Bounded queue: if Mongo is down for a long time we must not grow until
    // we run out of memory. Losing old analytics rows beats crashing.
    if (queue.length > maxQueue) {
      queue.shift();
      dropped++;
      if (dropped === 1 || dropped % 1000 === 0) logger.warn('usage queue full, dropping oldest rows', { dropped });
    }
    if (queue.length >= maxBatch) void flush();
  }

  async function flush() {
    if (flushing) return flushing; // join the running flush instead of starting another
    if (queue.length === 0) return;
    const batch = queue;
    queue = [];
    flushing = (async () => {
      try {
        // ordered:false → one bad row doesn't stop the rest from being inserted.
        // lean:true → skip building a full Mongoose document per row. Hydrating and
        // validating 100 documents blocked the event loop for 20-70 ms on every
        // flush, which showed up as latency spikes once a second under load.
        // The rows are built with correct types by trackUsage, so nothing is lost.
        await model.insertMany(batch, { ordered: false, lean: true });
      } catch (err) {
        // Put the batch back (at the front) to retry on the next tick, within the cap.
        queue = batch.concat(queue).slice(-maxQueue);
        logger.warn('usage flush failed, will retry', { rows: batch.length, name: err.name });
      } finally {
        flushing = null;
      }
    })();
    return flushing;
  }

  /** Stop the timer and write whatever is left (called on graceful shutdown). */
  async function stop() {
    clearInterval(timer);
    await flush();
    if (queue.length) await flush(); // rows that arrived during the last flush
  }

  return { record, flush, stop, size: () => queue.length };
}
