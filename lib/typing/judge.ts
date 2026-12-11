// lib-ok: First-letter judging for typed practice, pure so every edge case is tested.
import { tokenize } from '@/lib/align';
import type { AlignmentWord } from '@/lib/study-chunks';

export type Outcome = 'right' | 'neighbor' | 'wrong';

/** One word to type: its first letter, and the display word it sits in. */
export interface TypedWord {
  word: string;
  letter: string;
  display: number;
}

export interface TypingPlan {
  words: TypedWord[];
  /** Per display word: how many typed words are judged before it shows. */
  revealAt: number[];
  /** Words that fill in by themselves (digits, letters off the keyboard). */
  skipped: number;
}

const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const ROW_END_EXTRAS: Record<string, string> = { q: 'a', p: 'l', a: 'q', l: 'p', z: 'a', m: 'k' };

/** Accepted keys per expected letter: itself, its same-row neighbors, and the row-end extras. */
export const NEIGHBORS: Record<string, string> = Object.fromEntries(
  ROWS.flatMap((row) =>
    [...row].map((key, i) => [key, (row[i - 1] ?? '') + key + (row[i + 1] ?? '') + (ROW_END_EXTRAS[key] ?? '')]),
  ),
);

function fold(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

/** The first letter or digit of a word, folded, or undefined for punctuation alone. */
function firstSign(word: string): string | undefined {
  return fold(word).match(/[\p{L}\p{N}]/u)?.[0];
}

/**
 * The words of a chunk to type, from `chunk.text` (invariant 4). Each whitespace token is one display
 * word; `tokenize` splits it the way spoken grading does (an em dash makes two words, a hyphen one).
 */
export function planTyping(text: string): TypingPlan {
  const words: TypedWord[] = [];
  const revealAt: number[] = [];
  let skipped = 0;
  text.split(/\s+/).filter(Boolean).forEach((token, display) => {
    for (const { raw } of tokenize(token)) {
      const sign = firstSign(raw);
      if (sign && /^[a-z]$/.test(sign)) words.push({ word: raw, letter: sign, display });
      else skipped++;
    }
    revealAt.push(words.length);
  });
  return { words, revealAt, skipped };
}

/** The letter a key press types, or null for anything that isn't one letter (paste, dictation, digits). */
export function acceptInput(key: string): string | null {
  const folded = fold(key);
  return /^[a-z]$/.test(folded) ? folded : null;
}

export function judge(expected: string, typed: string): Outcome {
  if (typed === expected) return 'right';
  return NEIGHBORS[expected]?.includes(typed) ? 'neighbor' : 'wrong';
}

/** A typed chunk as an alignment for the existing scorer: right or neighbor is correct, the rest missing. */
export function typedAlignment(words: TypedWord[], outcomes: readonly (Outcome | undefined)[]): AlignmentWord[] {
  return words.map(({ word }, i) => {
    const outcome = outcomes[i];
    return outcome && outcome !== 'wrong'
      ? { word, status: 'correct' }
      : { word, status: 'missing', expected: word };
  });
}

/** A piece of a display word holding one typed word (and the punctuation after it), shown and colored on its own. */
export interface Piece {
  text: string;
  revealed: boolean;
  wrong: boolean;
  next: boolean;
}

/**
 * A display word split at each typed word in it, so "world—and" shows "world—" once its w is typed and
 * a wrong a colors only "and". If a word can't be found in the text, the whole word is one piece.
 */
export function displayPieces(
  plan: TypingPlan, outcomes: readonly Outcome[], finished: boolean, display: number, text: string,
): Piece[] {
  const cursor = finished ? plan.words.length : outcomes.length;
  const first = display > 0 ? plan.revealAt[display - 1] : 0;
  const end = plan.revealAt[display];
  const piece = (from: number, to: number, start: number, stop?: number): Piece => ({
    text: text.slice(start, stop),
    revealed: cursor >= to,
    wrong: outcomes.slice(from, to).includes('wrong'),
    next: !finished && cursor >= from && cursor < to,
  });
  if (first === end) return [piece(first, end, 0)];
  const starts = [0];
  let from = 0;
  for (let i = first; i < end; i++) {
    const at = text.indexOf(plan.words[i].word, from);
    if (at < 0) return [piece(first, end, 0)];
    if (i > first) starts.push(at);
    from = at + plan.words[i].word.length;
  }
  return starts.map((start, k) => piece(first + k, first + k + 1, start, starts[k + 1]));
}
