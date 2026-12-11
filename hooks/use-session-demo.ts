import { useEffect, useRef } from 'react';
import type { SharedValue } from 'react-native-reanimated';

import type { useStudySession } from '@/hooks/use-study-session';
import { canDevSignIn } from '@/lib/auth/dev-sign-in';
import type { LiveTranscriptionSession } from '@/lib/transcription/live-session';
import { NEIGHBORS, type TypingPlan } from '@/lib/typing/judge';

// A letter judged wrong (neither the expected letter nor its neighbor), for typed demos.
const wrongFor = (expected: string) => ['q', 'm'].find((c) => c !== expected && !NEIGHBORS[expected]?.includes(c)) ?? 'q';

/**
 * Dev only: puts a session in a board's state without taps, for `npm run sim -- shot` on the open
 * Duo (which Maestro can't tap). `demo` holds words joined by `+`: `rec` draws the recording pill
 * (looks only, nothing records), `done<n>` recites the first n chunks through the real
 * `processRecording` (the first word for word, later ones missing a word) and shows chunk n's result
 * (with `rec`, the chunk after it),
 * `finish` then shows the results page, `closed` starts with the chunk sidebar hidden. Typed sessions
 * take `typed<n>` (types the first n chunks through the real typed path, one wrong letter in each
 * after the first) and `mid` (three letters into the next chunk; `mid<n>` n letters, `mid<n>x` the last one
 * wrong; `peek` reveals the last typed chunk first). Reached through
 * `/dev-session`. Finishing every chunk saves the score to the local database, like a real session.
 */
export function useSessionDemo(
  session: ReturnType<typeof useStudySession>,
  demo: string | undefined,
  waveformLevels: SharedValue<number[]>,
  typed?: { plans: TypingPlan[]; press: (letter: string) => void },
) {
  // Same guard as the route: dev builds against a local database only, since `done` saves scores.
  const allowed = canDevSignIn(__DEV__, process.env.EXPO_PUBLIC_SUPABASE_URL);
  const words = allowed && demo ? demo.split(/[+ ]/) : [];
  const done = Number(words.find((w) => w.startsWith('done'))?.slice(4) ?? 0);
  const typedCount = Number(words.find((w) => w.startsWith('typed'))?.slice(5) ?? 0);
  const midWord = words.map((w) => w.match(/^mid(\d*)(x?)$/)).find(Boolean);
  const mid = !!midWord;
  const midLetters = Number(midWord?.[1] || 3);
  const midWrong = midWord?.[2] === 'x';
  const midSent = useRef(false);
  const finish = words.includes('finish');
  const peek = words.includes('peek');
  const recording = words.includes('rec');
  const sent = useRef(-1);
  const shown = useRef(false);
  const { chunks, completedChunks, loading, processRecording, flatListRef, setCurrentIndex, currentIndex, peekChunk } = session;
  const target = Math.min(typed ? typedCount : done, chunks.length);

  useEffect(() => {
    if (!recording) return;
    waveformLevels.set((levels) => levels.map((_, i) => 0.25 + 0.6 * Math.abs(Math.sin(i * 0.5) * Math.sin(i * 0.13))));
  }, [recording, waveformLevels]);

  useEffect(() => {
    if (loading || target === 0) return;
    const index = completedChunks.size;
    if (index >= target) {
      if (shown.current) return;
      shown.current = true;
      const page = finish && target === chunks.length ? chunks.length : recording || mid ? target : target - 1;
      setCurrentIndex(page);
      flatListRef.current?.scrollToIndex({ index: page, animated: false });
      return;
    }
    if (typed) {
      if (currentIndex !== index) {
        setCurrentIndex(index);
        flatListRef.current?.scrollToIndex({ index, animated: false });
        return;
      }
      if (sent.current === index) return;
      sent.current = index;
      if (peek && index === target - 1) peekChunk(index);
      typed.plans[index].words.forEach((word, i) => typed.press(index > 0 && i === 1 ? wrongFor(word.letter) : word.letter));
      return;
    }
    if (sent.current === index) return;
    sent.current = index;
    const text = chunks[index].text.split(/\s+/);
    const spoken = index === 0 ? text : text.filter((_, i) => i !== Math.floor(text.length / 2));
    const liveSession: LiveTranscriptionSession = {
      state: 'closed',
      model: 'demo',
      feedAudio() {},
      finish: async () => spoken.join(' '),
      abort() {},
    };
    void processRecording({
      index,
      isRetry: false,
      recording: { fileUri: '', durationMs: 4000 },
      liveSession,
      isCurrent: () => true,
    }, false);
  }, [chunks, completedChunks, currentIndex, finish, flatListRef, loading, mid, peek, peekChunk, processRecording, recording, setCurrentIndex, target, typed]);

  // `mid`: letters into the chunk on screen, once the typed chunks before it are done.
  useEffect(() => {
    if (!typed || !mid || loading || midSent.current || completedChunks.size < target || currentIndex !== target) return;
    const plan = typed.plans[target];
    if (!plan) return;
    midSent.current = true;
    plan.words.slice(0, midLetters).forEach((word, i) => typed.press(midWrong && i === midLetters - 1 ? wrongFor(word.letter) : word.letter));
  }, [completedChunks, currentIndex, loading, mid, midLetters, midWrong, target, typed]);

  return { recording, closed: words.includes('closed') };
}
