import { describe, it, expect, vi } from 'vitest';
import { createUsageRecorder } from '../src/services/usageRecorder.js';

// A fake Mongoose model: we only need insertMany.
const fakeModel = (impl = async () => {}) => ({ insertMany: vi.fn(impl) });

describe('usage recorder (write-behind)', () => {
  it('does not write on record(); writes the batch on flush()', async () => {
    const model = fakeModel();
    const rec = createUsageRecorder({ model, flushIntervalMs: 60_000 });
    rec.record({ n: 1 });
    rec.record({ n: 2 });
    expect(model.insertMany).not.toHaveBeenCalled();
    await rec.flush();
    expect(model.insertMany).toHaveBeenCalledTimes(1);
    expect(model.insertMany.mock.calls[0][0]).toEqual([{ n: 1 }, { n: 2 }]);
    expect(model.insertMany.mock.calls[0][1]).toEqual({ ordered: false, lean: true });
    await rec.stop();
  });

  it('flushes early once maxBatch rows are waiting', async () => {
    const model = fakeModel();
    const rec = createUsageRecorder({ model, flushIntervalMs: 60_000, maxBatch: 3 });
    rec.record({}); rec.record({});
    expect(model.insertMany).not.toHaveBeenCalled();
    rec.record({});
    await vi.waitFor(() => expect(model.insertMany).toHaveBeenCalledTimes(1));
    await rec.stop();
  });

  it('flushes on a timer', async () => {
    const model = fakeModel();
    const rec = createUsageRecorder({ model, flushIntervalMs: 20 });
    rec.record({ n: 1 });
    await vi.waitFor(() => expect(model.insertMany).toHaveBeenCalled());
    await rec.stop();
  });

  it('keeps rows and retries when the database fails', async () => {
    let fail = true;
    const model = fakeModel(async () => { if (fail) throw new Error('mongo down'); });
    const rec = createUsageRecorder({ model, flushIntervalMs: 60_000 });
    rec.record({ n: 1 });
    await rec.flush();
    expect(rec.size()).toBe(1); // still queued
    fail = false;
    await rec.flush();
    expect(rec.size()).toBe(0);
    expect(model.insertMany).toHaveBeenCalledTimes(2);
    await rec.stop();
  });

  it('caps the queue so a long outage cannot exhaust memory (drops oldest)', async () => {
    const model = fakeModel(async () => { throw new Error('down'); });
    const rec = createUsageRecorder({ model, flushIntervalMs: 60_000, maxBatch: 1000, maxQueue: 3 });
    for (let n = 1; n <= 5; n++) rec.record({ n });
    expect(rec.size()).toBe(3);
    model.insertMany.mockImplementation(async () => {});
    await rec.flush();
    expect(model.insertMany.mock.calls.at(-1)[0]).toEqual([{ n: 3 }, { n: 4 }, { n: 5 }]);
    await rec.stop();
  });

  it('never runs two flushes at once', async () => {
    let release;
    const model = fakeModel(() => new Promise((r) => { release = r; }));
    const rec = createUsageRecorder({ model, flushIntervalMs: 60_000 });
    rec.record({});
    const a = rec.flush();
    const b = rec.flush();
    release();
    await Promise.all([a, b]);
    expect(model.insertMany).toHaveBeenCalledTimes(1);
    await rec.stop();
  });

  it('stop() writes whatever is left', async () => {
    const model = fakeModel();
    const rec = createUsageRecorder({ model, flushIntervalMs: 60_000 });
    rec.record({ last: true });
    await rec.stop();
    expect(model.insertMany).toHaveBeenCalledWith([{ last: true }], { ordered: false, lean: true });
  });
});
