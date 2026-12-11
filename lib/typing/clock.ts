// lib-ok: Typing time from keystroke timestamps, pure so the caps are tested.
export const GAP_CAP_MS = 20_000;
export const CEILING_MS_PER_WORD = 5_000;

/** One chunk attempt's clock: starts at its first letter, each gap counts at most 20 s. */
export interface ChunkClock {
  ms: number;
  /** When the open gap began, or null before the first letter and after a pause. */
  last: number | null;
}

export const NEW_CLOCK: ChunkClock = { ms: 0, last: null };

function gap(clock: ChunkClock, now: number): number {
  return clock.last === null ? 0 : Math.min(Math.max(now - clock.last, 0), GAP_CAP_MS);
}

/** A letter was typed. The first one starts the clock and adds nothing. */
export function tick(clock: ChunkClock, now: number): ChunkClock {
  return { ms: clock.ms + gap(clock, now), last: now };
}

/** The app left the foreground: count the open gap up to now and close it. */
export function pause(clock: ChunkClock, now: number): ChunkClock {
  return { ms: clock.ms + gap(clock, now), last: null };
}

/** A session's typing time: finished attempts only, at most 5 s per word. */
export function sessionTypingMs(finishedAttemptsMs: readonly number[], wordCount: number): number {
  const sum = finishedAttemptsMs.reduce((total, ms) => total + ms, 0);
  return Math.min(sum, wordCount * CEILING_MS_PER_WORD);
}
