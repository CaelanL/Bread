import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import type { Chunk } from '@/lib/study-chunks';
import type { RecordingState } from '@/lib/transcription/recording-controls';
import type { RecordingScore } from '@/lib/transcription/score-recording';
import { NEW_CLOCK, pause, tick, type ChunkClock } from '@/lib/typing/clock';
import { calculateChunkScore } from '@/lib/study-chunks';
import { judge, planTyping, typedAlignment, type Outcome } from '@/lib/typing/judge';

export interface TypingAttempt {
  index: number;
  isRetry: boolean;
  outcomes: Outcome[];
  clock: ChunkClock;
}

/**
 * Typed practice: the keystrokes and clock of the chunk being typed. A first letter starts an attempt on
 * the current chunk; the last word hands the result to the session (`submitTyped`), so peek, retry and
 * saving are voice's.
 */
export function useTyping({ enabled, chunks, currentIndex, completedChunks, getPeekedChunks, submitTyped }: {
  enabled: boolean;
  chunks: Chunk[];
  currentIndex: number;
  completedChunks: ReadonlySet<number>;
  getPeekedChunks: () => ReadonlySet<number>;
  submitTyped: (index: number, result: RecordingScore, typedMs: number, isPeeked: boolean) => void;
}) {
  const plans = useMemo(() => chunks.map((chunk) => planTyping(chunk.text)), [chunks]);
  const [attempt, setAttempt] = useState<TypingAttempt | null>(null);
  // Keys can arrive faster than renders: the ref is the truth, state only redraws.
  const attemptRef = useRef<TypingAttempt | null>(null);
  const finishedRef = useRef(new Set<number>());
  const update = (next: TypingAttempt | null) => {
    attemptRef.current = next;
    setAttempt(next);
  };

  const press = (letter: string) => {
    let current = attemptRef.current;
    if (!current || current.index !== currentIndex) {
      if (completedChunks.has(currentIndex) || finishedRef.current.has(currentIndex)) return;
      current = { index: currentIndex, isRetry: false, outcomes: [], clock: NEW_CLOCK };
    }
    const { words } = plans[current.index];
    if (current.outcomes.length >= words.length) return;
    const outcomes = [...current.outcomes, judge(words[current.outcomes.length].letter, letter)];
    const clock = tick(current.clock, Date.now());
    if (outcomes.length < words.length) {
      update({ ...current, outcomes, clock });
      return;
    }
    const alignment = typedAlignment(words, outcomes);
    const display = { score: calculateChunkScore(alignment), transcription: '', alignment };
    const isPeeked = getPeekedChunks().has(current.index);
    const missing = typedAlignment(words, []);
    const scored = current.isRetry ? undefined : isPeeked ? { score: 0, transcription: '', alignment: missing } : display;
    if (!current.isRetry) finishedRef.current.add(current.index);
    update(null);
    submitTyped(current.index, { display, scored }, clock.ms, isPeeked);
  };

  const retry = () => update({ index: currentIndex, isRetry: true, outcomes: [], clock: NEW_CLOCK });
  const cancel = useCallback(() => {
    if (attemptRef.current) update(null);
  }, []);

  // Leaving the app closes the open gap, so a lock or an app switch adds at most 20 s.
  useEffect(() => {
    if (!enabled) return;
    const subscription = AppState.addEventListener('change', (state) => {
      const current = attemptRef.current;
      if (state !== 'active' && current) update({ ...current, clock: pause(current.clock, Date.now()) });
    });
    return () => subscription.remove();
  }, [enabled]);

  // The chunk review reads a typed attempt as a take: a retry hides the result, as a voice retry does.
  const reviewState: RecordingState = attempt
    ? { phase: 'recording', index: attempt.index, isRetry: attempt.isRetry }
    : { phase: 'idle' };

  return { plans, attempt, press, retry, cancel, reviewState };
}
