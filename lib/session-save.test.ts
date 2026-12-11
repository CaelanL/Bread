// lib-ok: Locks what each mode saves: typed sessions never write progress; voice saves exactly as before.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SavedVerse } from '@/lib/storage';
import { calculateFinalScore, calculatePartialScore, parseVerseIntoChunks, type AlignmentWord } from '@/lib/study-chunks';
import { planTyping, typedAlignment } from '@/lib/typing/judge';
import { planSessionSave } from './session-save';

const verse = {
  id: 'v', book: 'Psalms', chapter: 23, verseStart: 1, verseEnd: 2, version: 'KJV',
  text: 'The LORD is my shepherd; I shall not want. He maketh me to lie down',
  verses: { 1: 'The LORD is my shepherd; I shall not want.', 2: 'He maketh me to lie down' },
} as unknown as SavedVerse;
const chunks = parseVerseIntoChunks(verse, 'medium', 1);
const WORDS = 15;

const allRight = (i: number) => {
  const { words } = planTyping(chunks[i].text);
  return typedAlignment(words, words.map(() => 'right' as const));
};
const voiceAlignment = (i: number): AlignmentWord[] =>
  chunks[i].text.split(' ').map((word, w) => ({ word, status: w === 0 ? 'missing' : 'correct' }));

const base = { verse, difficulty: 'medium' as const, chunkSize: 1, chunks, recordingDurationMs: 0, typedAttemptsMs: [] };
const attemptFields = { book: 'Psalms', chapter: 23, verseStart: 1, verseEnd: 2, version: 'KJV', difficulty: 'medium', chunkSize: 1 };

describe('typed sessions', () => {
  it('never plan a progress write, on finish or exit', () => {
    const both = new Map([[0, allRight(0)], [1, allRight(1)]]);
    const finish = planSessionSave({ ...base, mode: 'typing', ending: 'finish', alignments: both, typedAttemptsMs: [4_000, 5_000] });
    const exit = planSessionSave({ ...base, mode: 'typing', ending: 'exit', alignments: new Map([[0, allRight(0)]]), typedAttemptsMs: [4_000] });
    assert.equal(finish.progress, null);
    assert.equal(exit.progress, null);
  });

  it('log one attempt with the typed marker and typing time, and no recording time', () => {
    const { attempt } = planSessionSave({
      ...base, mode: 'typing', ending: 'finish',
      alignments: new Map([[0, allRight(0)], [1, allRight(1)]]), typedAttemptsMs: [4_000, 2_000, 5_000],
    });
    assert.deepEqual(attempt, { ...attemptFields, accuracy: 100, wordCount: WORDS, mode: 'typing', typingDurationMs: 11_000 });
  });

  it('clamp typing time to exactly 5 s per word', () => {
    const { attempt } = planSessionSave({
      ...base, mode: 'typing', ending: 'finish',
      alignments: new Map([[0, allRight(0)], [1, allRight(1)]]), typedAttemptsMs: [60_000, 40_000],
    });
    assert.equal(attempt?.typingDurationMs, WORDS * 5_000);
  });

  it('save a partial on exit with a finished chunk, counting the rest missing', () => {
    const { attempt } = planSessionSave({
      ...base, mode: 'typing', ending: 'exit', alignments: new Map([[0, allRight(0)]]), typedAttemptsMs: [4_000],
    });
    assert.equal(attempt?.accuracy, 60);
    assert.equal(attempt?.typingDurationMs, 4_000);
  });

  it('save nothing on exit with no finished chunk', () => {
    assert.deepEqual(
      planSessionSave({ ...base, mode: 'typing', ending: 'exit', alignments: new Map(), typedAttemptsMs: [] }),
      { progress: null, attempt: null },
    );
  });
});

describe('voice sessions, as before', () => {
  it('finish: full-session progress and the attempt with recording time', () => {
    const alignments = new Map([[0, voiceAlignment(0)], [1, voiceAlignment(1)]]);
    const score = calculateFinalScore(alignments);
    const save = planSessionSave({ ...base, mode: 'voice', ending: 'finish', alignments, recordingDurationMs: 12_345 });
    assert.deepEqual(save.progress, { score, fullSession: true });
    assert.deepEqual(save.attempt, { ...attemptFields, accuracy: score, recordingDurationMs: 12_345, wordCount: WORDS });
  });

  it('exit with a finished chunk: partial progress without the full-session flag', () => {
    const alignments = new Map([[0, voiceAlignment(0)]]);
    const score = calculatePartialScore(chunks, new Set([0]), alignments);
    const save = planSessionSave({ ...base, mode: 'voice', ending: 'exit', alignments, recordingDurationMs: 5_000 });
    assert.deepEqual(save.progress, { score, fullSession: false });
    assert.deepEqual(save.attempt, { ...attemptFields, accuracy: score, recordingDurationMs: 5_000, wordCount: WORDS });
  });

  it('exit with nothing finished: saves nothing', () => {
    assert.deepEqual(
      planSessionSave({ ...base, mode: 'voice', ending: 'exit', alignments: new Map() }),
      { progress: null, attempt: null },
    );
  });
});
