import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { FlatList } from 'react-native';
import * as Haptics from 'expo-haptics';
import { router } from 'expo-router';
import { type SavedVerse, type Difficulty as StorageDifficulty, type StudyMode } from '@/lib/storage';
import { findVerse, useAppStore, useHydrated } from '@/lib/store';
import { getVerseText, peekVerseText } from '@/lib/api/bible';
import {
  type Chunk,
  type Difficulty,
  type ResultsPageItem,
  parseVerseIntoChunks,
  calculateFinalScore,
  createResultsPageItem,
} from '@/lib/study-chunks';
import { processRecording as processRecordingApi, logSessionAttempt } from '@/lib/api';
import { planSessionSave } from '@/lib/session-save';
import { showErrorToast } from '@/lib/toast';
import { getChunkReview, saveChunkResult, scoredAlignments, type ChunkResults } from '@/lib/transcription/chunk-results';
import type { RecordingState, RecordingSubmission } from '@/lib/transcription/recording-controls';
import { scoreRecording, type RecordingScore } from '@/lib/transcription/score-recording';

interface UseStudySessionOptions {
  verseId: string;
  difficulty: Difficulty;
  chunkSize: number;
  mode: StudyMode;
}

interface UseStudySessionReturn {
  // Data
  verse: SavedVerse | null;
  chunks: Chunk[];
  loading: boolean;
  /** Why the session couldn't open, shown with a way back. */
  loadError: string | null;
  currentIndex: number;
  completedChunks: Set<number>;
  showResults: boolean;

  getChunkReview: (index: number, recording: RecordingState) => ReturnType<typeof getChunkReview>;

  // Peek (reveal) state — a peeked chunk scores 0 (Medium/Hard only)
  getPeekedChunks: () => ReadonlySet<number>;
  peekChunk: (index: number) => void;
  sessionSeed: number;

  // Computed
  allChunksCompleted: boolean;
  listData: (Chunk | ResultsPageItem)[];
  finalScore: number;

  // Actions
  setCurrentIndex: (index: number) => void;
  goToNext: () => void;
  goToResults: () => void;
  viewResults: () => void;
  done: () => void;
  saveAndExit: () => void;

  // Recording result handler
  processRecording: (submission: RecordingSubmission, isPeeked: boolean) => Promise<void>;
  submitTyped: (index: number, result: RecordingScore, typedMs: number, isPeeked: boolean) => void;
  /** Typed: every finished attempt's time so far (the dev readout). */
  getTypedAttemptsMs: () => readonly number[];

  // Refs
  flatListRef: React.RefObject<FlatList | null>;
}

function sessionFromMemory(verseId: string, difficulty: Difficulty, chunkSize: number) {
  const state = useAppStore.getState();
  const found = state.hydrated ? findVerse(state, verseId) : undefined;
  const inMemory = found && peekVerseText(found);
  if (!inMemory) return null;
  const verse = { ...found, text: inMemory.text, verses: inMemory.verses };
  const seed = Math.floor(Math.random() * 2);
  return { verse, seed, chunks: parseVerseIntoChunks(verse, difficulty, chunkSize, seed) };
}

export function useStudySession({
  verseId,
  difficulty,
  chunkSize,
  mode,
}: UseStudySessionOptions): UseStudySessionReturn {
  // With the verse and its text already in memory, the first frame shows it, with no loader.
  const [initial] = useState(() => sessionFromMemory(verseId, difficulty, chunkSize));
  const [verse, setVerse] = useState<SavedVerse | null>(initial?.verse ?? null);
  const [loading, setLoading] = useState(!initial);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [chunks, setChunks] = useState<Chunk[]>(initial?.chunks ?? []);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [chunkResults, setChunkResults] = useState<ChunkResults>(new Map());
  const [showResults, setShowResults] = useState(false);
  const [totalRecordingDurationMs, setTotalRecordingDurationMs] = useState(0);
  const [sessionSeed, setSessionSeed] = useState(initial?.seed ?? 0);

  const flatListRef = useRef<FlatList>(null);
  const peekedChunksRef = useRef<ReadonlySet<number>>(new Set());
  const savedAttemptRef = useRef(false);
  // Typed: the time of every finished attempt, retries included.
  const typedAttemptsRef = useRef<number[]>([]);

  const hydrated = useHydrated();
  // What the chunks were built for, so a seeded first frame isn't rebuilt (masks stay frozen).
  const loadedFor = useRef(initial ? `${verseId}|${difficulty}|${chunkSize}` : null);

  // Load once the store has the library. The store, not a refetch, so a mastered verse
  // removed from every collection opens here just as it does on the setup screen.
  useEffect(() => {
    if (!hydrated) return;
    const key = `${verseId}|${difficulty}|${chunkSize}`;
    if (loadedFor.current === key) return;
    loadedFor.current = key;
    async function loadVerse() {
      const found = findVerse(useAppStore.getState(), verseId);
      if (!found) {
        setLoadError('This verse is no longer in your library.');
        setLoading(false);
        return;
      }
      try {
        let verseWithText = found;
        if (!found.text || !found.verses) {
          const { text, verses: keyedVerses } = await getVerseText(found);
          verseWithText = { ...found, text, verses: keyedVerses };
        }
        setVerse(verseWithText);
        const seed = Math.floor(Math.random() * 2);
        setSessionSeed(seed);
        setChunks(parseVerseIntoChunks(verseWithText, difficulty, chunkSize, seed));
      } catch (e) {
        console.error('[STUDY] Failed to load verse text:', e);
        setLoadError("Couldn't load this verse. Check your connection and try again.");
      }
      setLoading(false);
    }
    loadVerse();
  }, [hydrated, verseId, difficulty, chunkSize]);

  // Computed values
  const completedChunks = useMemo(() => new Set(chunkResults.keys()), [chunkResults]);
  const allChunksCompleted = completedChunks.size === chunks.length && chunks.length > 0;

  const listData: (Chunk | ResultsPageItem)[] = allChunksCompleted
    ? [...chunks, createResultsPageItem()]
    : chunks;

  const finalScore = calculateFinalScore(scoredAlignments(chunkResults));
  const readChunkReview = (index: number, recording: RecordingState) =>
    getChunkReview(chunkResults, index, currentIndex, chunks.length, recording);

  const getPeekedChunks = useCallback(() => peekedChunksRef.current, []);
  const getTypedAttemptsMs = useCallback(() => typedAttemptsRef.current, []);

  // Replace the set so submit can retain the exact reveal state at the tap.
  const peekChunk = useCallback((index: number) => {
    peekedChunksRef.current = new Set([...peekedChunksRef.current, index]);
  }, []);

  // Runs what planSessionSave decided: both writes fire-and-forget, so neither blocks the screen.
  const persist = useCallback(({ progress, attempt }: ReturnType<typeof planSessionSave>) => {
    if (progress) {
      useAppStore.getState()
        .updateVerseProgress(verseId, difficulty as StorageDifficulty, progress.score, progress.fullSession)
        .catch((e) => {
          console.error('[STUDY] Failed to update progress:', e);
          showErrorToast('Failed to save your progress.');
        });
    }
    if (attempt) {
      logSessionAttempt(attempt).catch((e) => {
        console.error('[STUDY] Failed to log attempt:', e);
        // A typed session's only write is this row (voice already toasts a failed progress save).
        if (attempt.mode === 'typing') showErrorToast('Failed to save your practice.');
      });
    }
  }, [verseId, difficulty]);

  const saveBase = useCallback((sessionVerse: SavedVerse) => ({
    mode, verse: sessionVerse, difficulty, chunkSize, chunks, typedAttemptsMs: typedAttemptsRef.current,
  }), [mode, difficulty, chunkSize, chunks]);

  // A chunk's result, from either mode: stored, a pass felt, and the session saved once every chunk has one.
  const applyResult = useCallback((index: number, result: RecordingScore, isPeeked: boolean, recordingDurationMs: number) => {
    const nextResults = saveChunkResult(chunkResults, index, result, isPeeked);
    setChunkResults(nextResults);
    if (result.scored && !isPeeked && result.display.score >= 90 && process.env.EXPO_OS === 'ios') {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }

    if (result.scored && nextResults.size === chunks.length && !savedAttemptRef.current) {
      savedAttemptRef.current = true;
      if (verse) {
        persist(planSessionSave({
          ...saveBase(verse),
          ending: 'finish',
          alignments: scoredAlignments(nextResults),
          recordingDurationMs,
        }));
      }
      setShowResults(true);
    }
  }, [chunks, chunkResults, verse, persist, saveBase]);

  const processRecording = useCallback(async (
    { index, isRetry, recording, liveSession, isCurrent }: RecordingSubmission,
    isPeeked: boolean
  ) => {
    const text = chunks[index].text;
    const durationMs = recording.durationMs ?? 0;
    const uri = recording.compression?.compressedFileUri ?? recording.fileUri;

    const result = await scoreRecording({
      text,
      durationMs,
      isRetry,
      isPeeked,
      liveSession,
      isCurrent,
      async transcribeFile() {
        if (!uri) throw new Error('No recording URI');
        const { cleanedTranscription, model } = await processRecordingApi(uri, durationMs, text);
        return { transcription: cleanedTranscription, model };
      },
    });
    if (!result || !isCurrent()) return;

    // Count only recitations that produced a transcript and were kept.
    setTotalRecordingDurationMs((prev) => prev + durationMs);
    applyResult(index, result, isPeeked, totalRecordingDurationMs + durationMs);
  }, [chunks, totalRecordingDurationMs, applyResult]);

  // A typed attempt is finished. Its time counts, retries included; voice's recording time stays 0.
  const submitTyped = useCallback((index: number, result: RecordingScore, typedMs: number, isPeeked: boolean) => {
    typedAttemptsRef.current.push(typedMs);
    applyResult(index, result, isPeeked, 0);
  }, [applyResult]);

  // Navigation actions
  const goToNext = useCallback(() => {
    // Find next incomplete chunk
    for (let i = 0; i < chunks.length; i++) {
      if (!completedChunks.has(i)) {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        setCurrentIndex(i);
        flatListRef.current?.scrollToIndex({ index: i, animated: true });
        return;
      }
    }
    // All done - go to results
    setShowResults(true);
    flatListRef.current?.scrollToIndex({ index: chunks.length, animated: true });
  }, [chunks, completedChunks]);

  const goToResults = useCallback(() => {
    setShowResults(true);
    flatListRef.current?.scrollToIndex({ index: chunks.length, animated: true });
  }, [chunks.length]);

  const viewResults = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    flatListRef.current?.scrollToIndex({ index: 0, animated: true });
    setCurrentIndex(0);
  }, []);

  const done = useCallback(() => {
    router.back();
  }, []);

  const saveAndExit = useCallback(() => {
    // A finished session saved already; an exit saves a partial only with a finished chunk.
    if (!savedAttemptRef.current && !allChunksCompleted && verse) {
      savedAttemptRef.current = true;
      // Fire-and-forget: the Supabase round-trip must not block dismissal
      // (awaiting it here froze the X button for the full network latency).
      // A failure toasts; the toast is mounted at the root, so it shows after dismissal.
      persist(planSessionSave({
        ...saveBase(verse),
        ending: 'exit',
        alignments: scoredAlignments(chunkResults),
        recordingDurationMs: totalRecordingDurationMs,
      }));
    }

    router.back();
  }, [allChunksCompleted, verse, chunkResults, totalRecordingDurationMs, persist, saveBase]);

  return {
    verse,
    chunks,
    loading,
    loadError,
    currentIndex,
    completedChunks,
    showResults,
    getChunkReview: readChunkReview,
    getPeekedChunks,
    peekChunk,
    sessionSeed,
    allChunksCompleted,
    listData,
    finalScore,
    setCurrentIndex,
    goToNext,
    goToResults,
    viewResults,
    done,
    saveAndExit,
    processRecording,
    submitTyped,
    getTypedAttemptsMs,
    flatListRef,
  };
}
