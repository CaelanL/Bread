import { IconSymbol } from '@/components/ui/icon-symbol';
import { Colors, Radius, withAlpha } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { maskDisplayWords, type Chunk, type Difficulty, type HideMode } from '@/lib/study-chunks';
import { displayPieces, type Outcome, type TypingPlan } from '@/lib/typing/judge';
import { Fragment, useEffect, useRef } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View, type ScrollViewInstance } from 'react-native';

/**
 * A chunk being typed. Easy: every word in gray, turning black or red as it's judged. Medium: the
 * frozen blanks, each filled in its own box, so nothing moves. Hard: an empty card, words appear as
 * typed, with a caret. The next word is underlined in bronze, a wrong one in red.
 */
export function TypingCard({
  chunk, plan, outcomes, finished, difficulty, hideMode, maskSeed, verseLabel, visibilityIcon, onToggleVisibility, large = false,
}: {
  chunk: Chunk;
  plan: TypingPlan;
  outcomes: readonly Outcome[];
  /** Every word judged: the whole chunk shows, whatever its hide mode. */
  finished: boolean;
  difficulty: Difficulty;
  hideMode?: HideMode;
  /** Easy's "some" mask, as voice draws it. */
  maskSeed: number;
  verseLabel: string;
  visibilityIcon: 'eye' | 'eye.slash';
  onToggleVisibility?: () => void;
  large?: boolean;
}) {
  const colors = Colors[useColorScheme() ?? 'light'];
  const { fontScale } = useWindowDimensions();
  const scrollRef = useRef<ScrollViewInstance>(null);
  const wordY = useRef<number[]>([]);

  const cursor = finished ? plan.words.length : outcomes.length;
  const shown = finished || hideMode === 'show';
  const empty = !shown && (difficulty === 'hard' || hideMode === 'all');
  const words = !finished && hideMode === 'some' ? maskDisplayWords(chunk.displayWords, 'some', maskSeed) : chunk.displayWords;
  const next = finished ? -1 : plan.words[cursor]?.display ?? -1;

  // Keep the next word in view as a long chunk is typed.
  useEffect(() => {
    if (empty) return;
    const y = wordY.current[next];
    if (y !== undefined) scrollRef.current?.scrollTo({ y: Math.max(0, y - LINE), animated: true });
  }, [empty, next]);

  return (
    <View style={[styles.card, { backgroundColor: colors.card, borderColor: withAlpha(colors.tint, 0.25) }]}>
      <View style={[styles.badge, { backgroundColor: colors.primaryLight }]}>
        <IconSymbol name="book.fill" size={14} color={colors.primary} />
        <Text style={[styles.badgeText, { color: colors.primary }]}>{verseLabel}</Text>
      </View>

      <ScrollView
        ref={scrollRef}
        style={styles.scroll}
        onContentSizeChange={() => { if (empty) scrollRef.current?.scrollToEnd({ animated: true }); }}
        keyboardShouldPersistTaps="always"
      >
        <View testID="typing-card-text" style={styles.words}>
          {words.map((word, d) => {
            const pieces = displayPieces(plan, outcomes, finished, d, word.text);
            const filled = pieces.every((p) => p.revealed) && chunk.displayWords[d].isBlank;
            // Each piece wraps on its own, so on Hard a shown "Christ—" stays put and "by" can start the next line.
            return (
              <Fragment key={d}>
                {pieces.map((piece, k) => {
                  if (empty && !piece.revealed) return null;
                  const last = k === pieces.length - 1;
                  const blank = !piece.revealed && word.isBlank && !shown;
                  const color = piece.revealed
                    ? piece.wrong ? colors.error : colors.text
                    : blank ? 'transparent' : withAlpha(colors.text, 0.32);
                  const line = piece.wrong && piece.revealed ? colors.error
                    : piece.next ? colors.tint
                    : blank || (piece.revealed && chunk.displayWords[d].isBlank && difficulty === 'medium') ? withAlpha(colors.text, piece.revealed ? 0.15 : 0.4)
                    : undefined;
                  return (
                    <View
                      key={k}
                      testID={last && filled ? 'typing-word-filled' : undefined}
                      style={last && { marginRight: (large ? 7 : 5) * fontScale }}
                      onLayout={k === 0 ? (e) => { wordY.current[d] = e.nativeEvent.layout.y; } : undefined}
                    >
                      <Text style={[styles.word, large && styles.wordLarge, word.isBlank && difficulty === 'medium' && styles.blankWord, { color }]}>
                        {piece.text}
                      </Text>
                      {line && <View pointerEvents="none" style={[styles.line, piece.next && styles.lineNext, { backgroundColor: line }]} />}
                    </View>
                  );
                })}
              </Fragment>
            );
          })}
          {empty && <View testID="typing-caret" style={[styles.caret, large && styles.caretLarge, { backgroundColor: colors.tint }]} />}
        </View>
      </ScrollView>

      {onToggleVisibility && (
        <Pressable onPress={onToggleVisibility} hitSlop={10} style={styles.eye} accessibilityLabel={visibilityIcon === 'eye' ? 'Hide words' : 'Show words'}>
          <IconSymbol name={visibilityIcon} size={20} color={colors.icon} />
        </Pressable>
      )}
    </View>
  );
}

const LINE = 30;

const styles = StyleSheet.create({
  card: { flexShrink: 1, borderRadius: Radius.xxl, borderWidth: 1, padding: 20, boxShadow: '0px 2px 8px rgba(0,0,0,0.1)' },
  badge: {
    flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 6,
    paddingHorizontal: 12, paddingVertical: 6, borderRadius: Radius.xxxl, marginBottom: 16,
  },
  badgeText: { fontSize: 14, fontWeight: '600' },
  scroll: { flexGrow: 0, flexShrink: 1 },
  words: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', paddingBottom: 4 },
  word: { fontSize: 19, lineHeight: LINE },
  wordLarge: { fontSize: 25, lineHeight: 40 },
  blankWord: { fontWeight: '600' },
  line: { position: 'absolute', left: 0, right: 0, bottom: 1, height: 1 },
  lineNext: { height: 2 },
  caret: { width: 2, height: 22, marginLeft: 1 },
  caretLarge: { height: 30 },
  eye: { position: 'absolute', top: 16, right: 16, padding: 4 },
});
