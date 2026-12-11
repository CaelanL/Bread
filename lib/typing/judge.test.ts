// lib-ok: Locks first-letter judging: keys, neighbors, punctuation, digits and the scorer hand-off.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tokenize } from '@/lib/align';
import { calculateChunkScore, parseVerseIntoChunks } from '@/lib/study-chunks';
import type { SavedVerse } from '@/lib/storage';
import { acceptInput, displayPieces, judge, NEIGHBORS, planTyping, typedAlignment, type Outcome } from './judge';

const letters = (text: string) => planTyping(text).words.map((w) => w.letter).join('');

describe('judge', () => {
  it('takes the right letter and refuses a far one', () => {
    assert.equal(judge('g', 'g'), 'right');
    assert.equal(judge('g', 'p'), 'wrong');
  });

  it('forgives each same-row neighbor, and only those', () => {
    assert.equal(judge('g', 'f'), 'neighbor');
    assert.equal(judge('g', 'h'), 'neighbor');
    assert.equal(judge('g', 't'), 'wrong');
    assert.equal(judge('g', 'b'), 'wrong');
    assert.equal(judge('e', 'w'), 'neighbor');
    assert.equal(judge('e', 'r'), 'neighbor');
    assert.equal(judge('x', 'z'), 'neighbor');
    assert.equal(judge('x', 'c'), 'neighbor');
    assert.equal(judge('x', 's'), 'wrong');
  });

  it('gives row-end keys the touching key above or below', () => {
    const extras: [string, string][] = [['q', 'a'], ['p', 'l'], ['a', 'q'], ['l', 'p'], ['z', 'a'], ['m', 'k']];
    for (const [expected, typed] of extras) assert.equal(judge(expected, typed), 'neighbor', `${typed} for ${expected}`);
    assert.equal(judge('a', 'w'), 'wrong');
    assert.equal(judge('q', 's'), 'wrong');
    assert.equal(judge('p', 'k'), 'wrong');
    assert.equal(judge('l', 'o'), 'wrong');
    assert.equal(judge('z', 's'), 'wrong');
    assert.equal(judge('m', 'j'), 'wrong');
  });

  it('spells out the whole key map', () => {
    assert.deepEqual(NEIGHBORS, {
      q: 'qwa', w: 'qwe', e: 'wer', r: 'ert', t: 'rty', y: 'tyu', u: 'yui', i: 'uio', o: 'iop', p: 'opl',
      a: 'asq', s: 'asd', d: 'sdf', f: 'dfg', g: 'fgh', h: 'ghj', j: 'hjk', k: 'jkl', l: 'klp',
      z: 'zxa', x: 'zxc', c: 'xcv', v: 'cvb', b: 'vbn', n: 'bnm', m: 'nmk',
    });
  });
});

describe('acceptInput', () => {
  it('takes one letter in either case', () => {
    assert.equal(acceptInput('g'), 'g');
    assert.equal(acceptInput('G'), 'g');
    assert.equal(acceptInput('É'), 'e');
  });

  it('ignores paste, dictation, digits, space and symbols', () => {
    for (const key of ['ab', '', '1', ' ', '.', 'Enter', 'Backspace', 'the']) assert.equal(acceptInput(key), null, key);
  });
});

describe('planTyping', () => {
  it('takes the first letter past quotes, apostrophes and punctuation', () => {
    assert.equal(letters('“The LORD is my shepherd; I shall not want.”'), 'tlimsisnw');
    assert.equal(letters('\'Tis so'), 'ts');
    assert.equal(letters('Élie came'), 'ec');
  });

  it('keeps a hyphenated word whole and splits words joined by a dash', () => {
    assert.equal(letters('Beth-lehem of Judah'), 'boj');
    const plan = planTyping('the world—and all');
    assert.equal(letters('the world—and all'), 'twaa');
    assert.deepEqual(plan.words.map((w) => w.display), [0, 1, 1, 2]);
  });

  it('fills in a bare dash, digit words and verse numbers', () => {
    const plan = planTyping('and — 144,000 sealed, 3 times on the 10th day');
    assert.equal(plan.words.map((w) => w.letter).join(''), 'astotd');
    assert.equal(plan.skipped, 3);
    assert.deepEqual(plan.revealAt, [1, 1, 1, 2, 2, 3, 4, 5, 5, 6]);
  });

  it('shows a leading word that fills in from the start', () => {
    assert.deepEqual(planTyping('3 men stood').revealAt, [0, 1, 2]);
  });

  it('maps a verse number on the first display word to the word itself', () => {
    const verse = {
      id: 'v', book: 'Psalms', chapter: 23, verseStart: 1, verseEnd: 2, version: 'KJV',
      text: 'The LORD is my shepherd; He maketh me', verses: { 1: 'The LORD is my shepherd;', 2: 'He maketh me' },
    } as unknown as SavedVerse;
    const [chunk] = parseVerseIntoChunks(verse, 'easy', 2);
    const plan = planTyping(chunk.text);
    assert.equal(chunk.displayWords[0].text, '¹The');
    assert.equal(chunk.displayWords[5].text, '²He');
    assert.deepEqual([plan.words[0].display, plan.words[0].letter], [0, 't']);
    assert.deepEqual([plan.words[5].display, plan.words[5].letter], [5, 'h']);
    assert.equal(plan.revealAt.length, chunk.displayWords.length);
  });
});

describe('displayPieces', () => {
  const plan = planTyping('the world—and all');
  const shown = (outcomes: Outcome[]) =>
    displayPieces(plan, outcomes, false, 1, 'world—and').map((p) => [p.text, p.revealed, p.wrong, p.next]);

  it('shows and colors each word joined by a dash on its own', () => {
    assert.deepEqual(shown(['right']), [['world—', false, false, true], ['and', false, false, false]]);
    assert.deepEqual(shown(['right', 'right']), [['world—', true, false, false], ['and', false, false, true]]);
    assert.deepEqual(shown(['right', 'right', 'wrong']), [['world—', true, false, false], ['and', true, true, false]]);
    assert.deepEqual(shown(['right', 'wrong', 'neighbor']), [['world—', true, true, false], ['and', true, false, false]]);
  });

  it('keeps a verse number with its word and a word with no letter to type whole', () => {
    const numbered = planTyping('He maketh me');
    assert.deepEqual(displayPieces(numbered, [], false, 0, '²He').map((p) => p.text), ['²He']);
    const dashed = planTyping('and — sealed');
    assert.deepEqual(displayPieces(dashed, ['right'], false, 1, '—').map((p) => [p.text, p.revealed]), [['—', true]]);
  });

  it('shows the whole word when finished', () => {
    assert.ok(displayPieces(plan, [], true, 1, 'world—and').every((p) => p.revealed && !p.next));
  });
});

describe('typedAlignment', () => {
  it('scores right and neighbor as correct, wrong and unreached as missing, with nothing added', () => {
    const plan = planTyping('one two three four five six seven eight nine');
    const outcomes: Outcome[] = ['right', 'right', 'neighbor', 'right', 'right', 'right', 'right', 'right', 'wrong'];
    const alignment = typedAlignment(plan.words, outcomes);
    assert.equal(calculateChunkScore(alignment), 89);
    assert.equal(alignment.filter((w) => w.status === 'added').length, 0);
    assert.equal(alignment[8].status, 'missing');
    assert.equal(typedAlignment(plan.words, []).every((w) => w.status === 'missing'), true);
  });
});

describe('every bundled KJV verse', () => {
  const kjv: Record<string, string> = JSON.parse(readFileSync(join(__dirname, '../../assets/bible/kjv-1769.json'), 'utf8'));

  it('has a word to type, accounts for every word, and lines up with its display words', () => {
    for (const [reference, text] of Object.entries(kjv)) {
      const plan = planTyping(text);
      assert.ok(plan.words.length > 0, `${reference} has nothing to type`);
      assert.equal(plan.words.length + plan.skipped, tokenize(text).length, reference);
      assert.equal(plan.revealAt.length, text.split(/\s+/).filter(Boolean).length, reference);
    }
  });

  it('splits every display word into one piece per typed word', () => {
    for (const [reference, text] of Object.entries(kjv)) {
      const plan = planTyping(text);
      text.split(/\s+/).filter(Boolean).forEach((token, d) => {
        const words = plan.revealAt[d] - (d > 0 ? plan.revealAt[d - 1] : 0);
        const pieces = displayPieces(plan, [], false, d, token);
        assert.equal(pieces.length, Math.max(1, words), `${reference}: ${d}`);
        assert.equal(pieces.map((p) => p.text).join(''), token, reference);
      });
    }
  });
});
