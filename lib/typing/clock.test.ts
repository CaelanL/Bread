// lib-ok: Locks typing time: 20 s per gap, pauses, clock jumps, finished attempts only, the ceiling.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GAP_CAP_MS, NEW_CLOCK, pause, sessionTypingMs, tick, type ChunkClock } from './clock';

const HOUR = 60 * 60 * 1000;
const run = (steps: (['tick' | 'pause', number])[], clock: ChunkClock = NEW_CLOCK) =>
  steps.reduce((c, [step, now]) => (step === 'tick' ? tick(c, now) : pause(c, now)), clock).ms;

describe('chunk clock', () => {
  it('counts nothing before the first letter', () => {
    assert.equal(run([['tick', 50_000]]), 0);
    assert.equal(run([['pause', 10_000], ['tick', 50_000]]), 0);
  });

  it('counts the gaps between letters', () => {
    assert.equal(run([['tick', 0], ['tick', 800], ['tick', 2_000]]), 2_000);
  });

  it('caps a 1-hour gap at 20 s', () => {
    assert.equal(run([['tick', 0], ['tick', HOUR]]), GAP_CAP_MS);
  });

  it('adds at most 20 s for a lock mid-chunk, however long it lasts', () => {
    assert.equal(run([['tick', 0], ['pause', 5_000], ['tick', 10 * 60_000]]), 5_000);
    assert.equal(run([['tick', 0], ['pause', HOUR], ['tick', 2 * HOUR]]), GAP_CAP_MS);
  });

  it('adds at most 20 s for an app switch: pause, back, letter', () => {
    assert.equal(run([['tick', 0], ['tick', 1_000], ['pause', 3_000], ['pause', 60_000], ['tick', 90_000], ['tick', 91_000]]), 4_000);
  });

  it('adds nothing for a clock jump back and at most 20 s for one forward', () => {
    assert.equal(run([['tick', 100_000], ['tick', 0]]), 0);
    assert.equal(run([['tick', 0], ['tick', 3 * HOUR]]), GAP_CAP_MS);
  });

  it('never exceeds (words - 1) × 20 s for a chunk, over random timestamps', () => {
    for (let trial = 0; trial < 500; trial++) {
      const words = 1 + Math.floor(Math.random() * 30);
      let clock = NEW_CLOCK;
      let now = Math.random() * HOUR;
      for (let i = 0; i < words; i++) {
        if (Math.random() < 0.3) clock = pause(clock, now + (Math.random() - 0.3) * HOUR);
        now += (Math.random() - 0.2) * HOUR;
        clock = tick(clock, now);
      }
      assert.ok(clock.ms >= 0 && clock.ms <= (words - 1) * GAP_CAP_MS, `${words} words: ${clock.ms}`);
    }
  });
});

describe('session typing time', () => {
  it('sums finished attempts, retries included; an unfinished attempt is never passed in', () => {
    assert.equal(sessionTypingMs([4_000, 6_000, 3_000], 20), 13_000);
    assert.equal(sessionTypingMs([], 20), 0);
  });

  it('counts nothing on the result card: the next chunk starts at its own first letter', () => {
    const first = run([['tick', 0], ['tick', 2_000]]);
    const second = run([['tick', 60_000], ['tick', 61_000]]);
    assert.equal(sessionTypingMs([first, second], 20), 3_000);
  });

  it('clamps to exactly 5 s per word when over', () => {
    assert.equal(sessionTypingMs([90_000, 40_000], 20), 100_000);
    assert.equal(sessionTypingMs([100_000], 20), 100_000);
    assert.equal(sessionTypingMs([99_999], 20), 99_999);
  });
});
