// lib-ok: What a voice or typed session saves on finish or exit, pure so "typing never writes progress" is tested.
import type { SessionAttemptData } from '@/lib/api/analytics';
import type { SavedVerse } from '@/lib/storage';
import { calculateFinalScore, calculatePartialScore, type AlignmentWord, type Chunk, type Difficulty } from '@/lib/study-chunks';
import { sessionTypingMs } from '@/lib/typing/clock';
import { planTyping, typedAlignment } from '@/lib/typing/judge';

export type StudyMode = 'voice' | 'typing';

interface SessionSaveInput {
  mode: StudyMode;
  ending: 'finish' | 'exit';
  verse: Pick<SavedVerse, 'book' | 'chapter' | 'verseStart' | 'verseEnd' | 'version' | 'text'>;
  difficulty: Difficulty;
  chunkSize: number;
  chunks: Chunk[];
  /** Scored alignment per finished chunk. */
  alignments: Map<number, AlignmentWord[]>;
  recordingDurationMs: number;
  /** Typed only: the time of every finished attempt, retries included. */
  typedAttemptsMs: readonly number[];
}

interface SessionSave {
  progress: { score: number; fullSession: boolean } | null;
  attempt: SessionAttemptData | null;
}

export function planSessionSave(input: SessionSaveInput): SessionSave {
  const { mode, ending, verse, difficulty, chunkSize, chunks, alignments } = input;
  if (ending === 'exit' && alignments.size === 0) return { progress: null, attempt: null };

  const wordCount = verse.text ? verse.text.split(/\s+/).filter(Boolean).length : undefined;
  const attempt = {
    book: verse.book,
    chapter: verse.chapter,
    verseStart: verse.verseStart,
    verseEnd: verse.verseEnd,
    version: verse.version,
    difficulty,
    chunkSize,
  };

  if (mode === 'typing') {
    // Unfinished chunks count every word to type as missing; the row's accuracy is stored, never read.
    const pooled = new Map(alignments);
    chunks.forEach((chunk, i) => {
      if (!pooled.has(i)) pooled.set(i, typedAlignment(planTyping(chunk.text).words, []));
    });
    return {
      progress: null,
      attempt: {
        ...attempt,
        accuracy: calculateFinalScore(pooled),
        wordCount,
        mode: 'typing',
        typingDurationMs: sessionTypingMs(input.typedAttemptsMs, wordCount ?? 0),
      },
    };
  }

  const score = ending === 'finish'
    ? calculateFinalScore(alignments)
    : calculatePartialScore(chunks, new Set(alignments.keys()), alignments);
  return {
    progress: { score, fullSession: ending === 'finish' },
    attempt: { ...attempt, accuracy: score, recordingDurationMs: input.recordingDurationMs, wordCount },
  };
}
