# Typing Mode

Typed practice: the reader types the first letter of each word, and each letter is judged as it's
typed. It runs on Easy, Medium and Hard like voice, counts for the streak and time studied, and never
for mastery. The session screen, chunks, Retry and the results page are voice's
([study-session.md](study-session.md)); this doc covers what differs.

## Where things live

| Layer | File | Role |
|---|---|---|
| Setup switch | `components/study/setup/ModeSwitch.tsx`, `SetupColumn`, `StartButton`, `ProgressCard` | Mic or keyboard, "Start typing", the practice line, the dimmed progress |
| Judging | `lib/typing/judge.ts` | The words to type, accepted keys, the scorer hand-off |
| Clock | `lib/typing/clock.ts` | Typing time per attempt, the session total and its ceiling |
| Saving | `lib/session-save.ts` (`planSessionSave`) | What either mode saves on finish and on X |
| Keystrokes | `hooks/use-typing.ts` (`useTyping`) | The attempt being typed, its clock, Retry |
| Screen | `app/session.tsx`, `components/study/typing/` | `TypingCard`, `TypedResultCard`, `TypingInput` |
| Tests | `lib/typing/*.test.ts`, `lib/session-save.test.ts`, `supabase/tests/typing-mode.test.sql` | |

The session route carries `mode=typing`. With it, the screen never touches the mic, the audio
session or Soniox: the recorder warm-up, live standby and interruption listener return early, and the
recording bar isn't rendered.

## The setup switch

`ModeSwitch` sits beside Start (`mode-voice`, `mode-typing`). The mode is remembered per verse in
`user_verses.last_mode`, beside difficulty and chunk size ([remembered
prefs](study-session.md#remembered-prefs)), so one verse can be saved on typing and another on voice.
Nothing saved reads as voice. Reset Progress leaves it alone. Like the other prefs, `setVerseStudyPrefs`
writes it fire-and-forget with no error shown, so a lost write means voice next time.

## Judging

`planTyping(chunk.text)` lists the words to type. It reads `chunk.text` (invariant 4) one whitespace
token at a time, so a token's index is its `displayWords` index, and runs `tokenize` from
`lib/align.ts` on each, so typed and spoken grading agree on what a word is:

- An em dash, en dash or ellipsis joins two words ("world—and" is two). A hyphen or apostrophe
  doesn't ("Beth-lehem" is one).
- A word's letter is its first letter after folding case and accents, past quotes, apostrophes and
  brackets ("“The" is t, "'Tis" is t, "Élie" is e).
- Fill in by themselves, never counted: punctuation alone (a bare "—"), a word starting with a digit
  ("3", "144,000", "10th"), a word whose letter isn't a–z, and the superscript verse numbers (they are
  only in `displayWords`).

Each typed word shows once it's judged, with the punctuation after it (`displayPieces`), so "world—and"
shows "world—" after its w. A token with nothing to type shows when the word before it is judged
(`revealAt`).

**Keys.** `acceptInput` takes one letter a–z, either case. Anything else is ignored, not judged: digits,
space, symbols, return, and several characters at once (paste, dictation, autocomplete). The input
judges `onKeyPress`, one key per event, so fast typing never merges two letters; the hidden field is
emptied after every change. A tap on the card or the page keeps the keyboard (`keyboardShouldPersistTaps`
`always`), and the field refocuses if anything else blurs it mid-chunk. Autocorrect, spell check, capitalization and suggestions are off.

**Accepted keys** (`NEIGHBORS`): the letter, its left and right neighbor on the same QWERTY row, and
for the row ends the touching key above or below.

| Letter | Accepts | Letter | Accepts | Letter | Accepts |
|---|---|---|---|---|---|
| q | q w **a** | a | a s **q** | z | z x **a** |
| w | q w e | s | a s d | x | z x c |
| e | w e r | d | s d f | c | x c v |
| r | e r t | f | d f g | v | c v b |
| t | r t y | g | f g h | b | v b n |
| y | t y u | h | g h j | n | b n m |
| u | y u i | j | h j k | m | n m **k** |
| i | u i o | k | j k l | | |
| o | i o p | l | k l **p** | | |
| p | o p **l** | | | | |

A neighbor key counts as right and shows black. Anything else is wrong: the word turns red, shows, and
the next word starts. There is no second try.

**Score.** `typedAlignment` turns the outcomes into an alignment: right or neighbor is `correct`, wrong
or not reached is `missing`, nothing is `added`. It goes through the existing `calculateChunkScore` and
`calculateFinalScore`, so the formula is voice's.

## On screen

- **Easy:** every word in gray, turning black or red.
- **Medium:** the chunk's frozen `displayWords` blanks (invariant 5). A word fills its own blank, drawn
  at the word's width from the start, so nothing moves. A filled blank keeps a faint line.
- **Hard:** an empty card with a bronze caret; words appear as they're judged.
- The next word has a bronze underline (a blank's line turns bronze); a wrong word a red one.
- Words joined by a dash show and color on their own (`displayPieces`): "world—and" shows "world—"
  once its w is typed, and a wrong a turns only "and" red. Each piece is drawn at its own width from the
  start and wraps on its own, so on Hard "by" can start the next line while "Christ—" stays put.
- **Peek** reveals and re-hides words as in voice (Medium and Hard show ↔ mask; Easy cycles show, some,
  all), but changes nothing else: the result card and the final score use what was typed, with no taint
  and no note. `handleToggleVisibility` in `app/session.tsx` calls `peekChunk` for voice only.
- **After a chunk,** the keyboard goes down and `TypedResultCard` (`typing-result-card`) shows under
  the typed card, in voice's `ResultCard` colors and thresholds: the label (Perfect!, Great!, Good
  effort!, Keep Practicing), the score, and "8 of 9 words right"; a retry's card adds "Retries don't
  affect your score". No missed-word list (the misses are red in the card above), no help and no grading
  report: both explain voice's transcription. Retry (not on a single chunk; display-only), Next, and Exit
  and See Results on the last chunk are voice's buttons in voice's place. The keyboard comes back on
  Retry and on Next, so a new chunk starts focused; while a chunk is typed there are no buttons, so the
  keyboard sits right under the card. Return does nothing. Swiping is locked from a chunk's first letter
  until its last; a Retry not yet begun is dropped on a swipe.
- The results page (`SessionFinish` with `typed`) shows the score and "Typed practice", with no pass
  line, 90 mark, title or haptic.

## On the open Duo

The session's wide layout ([wide-study.md](../architecture/wide-study.md#study-session)) with the typed card
and its result card. On its side (951 × 669) iOS docks a full-width keyboard (iPad rows, about a third of the
height) across both panes while a chunk is typed, and the card sits in the band above it; with the result,
the keyboard is down and the band and buttons are voice's. Upright (669 × 951) the
session takes the phone layout with a phone-width keyboard. The setup pane with the verse list hidden has the
same switch, practice line and dimmed Your Progress as the phone column (`StartRow`). Rotation, a fold and an
unfold keep the typed words, the clock and the keyboard: one tree, and the input refocuses on any blur.

## Typing time

`lib/typing/clock.ts`, from timestamps only:

- A chunk attempt's clock starts at its first letter, which adds nothing. Each later letter adds the gap
  since the last, at most 20 s (`GAP_CAP_MS`). A clock jump back adds 0.
- Leaving the app (AppState not `active`) adds the open gap up to then, capped, and closes it; the next
  letter starts a new gap from nothing. So a lock, an app switch or a week away adds at most 20 s.
- A chunk of n words is at most (n − 1) × 20 s. Time before the first letter and on the result card
  counts nothing.
- Only finished attempts count, retries included (`sessionTypingMs`), up to the session's save. A Retry
  finished after the save isn't in the row, as for voice's recording time ([session
  attempts](study-session.md#finishing-a-session)).
- **Ceiling:** a session's typing time is at most `word_count × 5 s` (`CEILING_MS_PER_WORD`), the same
  word count the row stores. Over it, the app saves exactly the ceiling, so
  `typing_duration_ms = word_count * 5000` finds those rows; the database refuses anything larger
  (`session_attempts_typing_ceiling`, [data-model.md](../architecture/data-model.md#session_attempts)).

## What a typed session saves

`planSessionSave` (`lib/session-save.ts`):

- Never `progress` or `last_practiced_at`, and never `updateVerseProgress`, so checkmarks, mastered,
  engraved and review dates don't move.
- One `session_attempts` row with `mode = 'typing'`, `typing_duration_ms`, no recording time, and the
  pooled score as `accuracy` (stored, read by nothing). On finish, or on X with at least one finished
  chunk; then the unfinished chunks' words count missing. X with nothing finished, or a swipe-away,
  saves nothing, as for voice. A failed insert shows "Failed to save your practice."
- The streak counts it. Time studied adds its time. Time to Master adds its time before a voice mastery,
  and never takes a typed row as the mastering one ([insights.md](insights.md#time-to-master-a-verse)).

## Browser checks

- `npm run sim -- flow typing-session`: Psalm 23:1-3 on Medium, 1-verse chunks: the switch, "Start
  typing" and the practice line, blanks filling (`typing-word-filled`), a tap on the verse keeping the keyboard, the result card, Retry and its card, Next, a peeked second chunk's card with no "Revealed" note, X after two chunks. Then one typed
  row with typing time inside the ceiling and no recording time, progress and `last_practiced_at`
  unchanged, `last_mode = 'typing'` (`.maestro/scripts/typing-session.js`), and setup still reads "Start
  typing".
- `npm run sim -- flow typing-long`: Romans 8:31-39 as one chunk, taller than the card, typed one letter
  at a time on Hard and Easy: the caret and the next word stay above the keyboard.
- `npm run sim -- flow typing-finish`: Easy, three letters, X (nothing saved); then Hard, All: the caret,
  a peek with no "Revealed" note, the result card with Exit and no Retry, the results page with "Typed practice", the typed score
  (13%, not a peek's 0) and no "passed" or "90% to pass", and one typed row.
- `npm run sim -- shot "/dev-session?s=seed-psalm-23-1-3,medium,1,,typing" --as reader-a`: Medium blanks
  with the keyboard up. The dev sign-in hop keeps only the first query param, so typed sessions open
  through `/dev-session`.
- Words joined by a dash: add Ephesians 2:5 (ESV) to reader-a, then shoot
  `/dev-session?s=<its client id>,hard,1,mid15x,typing`: "Christ—" in black, "by" alone in red; `mid14`
  shows "Christ—" with no "by".
- Real device: lock mid-chunk, switch apps, leave it a minute, finish, and the row's
  `typing_duration_ms` gains at most 20 s for each.

## Decisions

- 2026-12-11 · Typing never counts for mastery, review or engraved; it counts for the streak and time studied · Caelan: practice only.
- 2026-12-11 · First letter only, judged at once, no second try; neighbor keys forgiven by the table above · Modeled on Bible Memory App's mechanic, with the key map spelled out (Caelan, rounds 2 to 4).
- 2026-12-11 · Typed words come from `tokenize`, exported unchanged · Typed and spoken agree on what a word is. Judging one key against one known letter isn't a transcription comparison (invariant 6), so it lives in `lib/typing/`.
- 2026-12-11 · Keys are judged from `onKeyPress`, not the field's text · A change event can carry two fast letters; a key press is always one, and paste or dictation arrive as one multi-character key, which is ignored.
- 2026-12-11 · Words joined by a dash show, color and wrap on their own · Typing a letter moves the card forward, and a wrong second word mustn't redden a right first one (review F13, F18).
- 2026-12-11 · 20 s gap cap, leaving the app closes the gap, a 5 s per word ceiling in the app and the database · Caelan: the gap is insurance for walking away; the ceiling is a catch-all for a timing bug.
- 2026-12-11 · `session_attempts.mode` and `user_verses.last_mode` share `voice | typing`, and voice rows keep writing NULL · A voice save stays what it was (invariant 11).
- 2026-12-11 · Both modes save through one pure `planSessionSave` · "Typing never writes progress" is tested through the path the app runs.
- 2026-12-11 · The practice line sits over the Start row, not under it · Sketch B's place; under it, the row would jump up as the switch is tapped.
- 2026-12-11 · Taps on the typed page keep the keyboard, and the field refocuses on any blur mid-chunk · A tap on the verse dropped the keyboard with swiping locked, so only X brought it back (review F1).
- 2026-12-11 · A failed typed save toasts; voice still toasts only its progress write · A typed session's only write is its attempt row (invariant 10, review F2).
- 2026-12-11 · On wide, while a chunk is typed, the typed card's band runs nearly to the keyboard, not to voice's 130 pt control strip · With the keyboard up, voice's strip cut the card to one line.
- 2026-12-11 · A Retry finished after the session's save adds no typing time · Voice's recording time stops at the write too; one rule for both modes (review F14).
- 2026-12-11 · `last_mode` saves like the other study prefs: fire-and-forget, no rollback, no error · A lost write costs only the default next time; a new error path for it alone isn't worth it (review F15).
- 2026-12-11 · The typed card pads `insets.right`; voice's page doesn't · On the closed Duo's outer display the typed card sits high enough to run under the right-edge status bar, voice's centered card already clears it (review F7).
- 2026-12-11 · Peeking in typing changes only the view: no taint, no "Revealed" note, the typed score stands; voice keeps its penalty · Caelan (R8-1): typing is practice and never counts, so a peek penalty only misleads. Replaces the earlier "peek as in voice" rule and review F10/F16's labels.
- 2026-12-11 · A typed chunk's result is a small card under the typed card, and the keyboard goes down while it shows · Caelan (R9-1): a small card like voice's, not a bar tied to the keyboard. Replaces the result bar above the keyboard.
