import { getScoreColor } from '@/components/study/ResultCard';
import { IconSymbol } from '@/components/ui/icon-symbol';
import { Colors, Radius } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { isPerfect, type AlignmentWord } from '@/lib/study-chunks';
import { Pressable, StyleSheet, Text, View } from 'react-native';

/** A typed chunk's result, in a bar above the keyboard: score, Retry and Next (sketch B). */
export function TypingBar({ result, isPeeked, isRetryResult, canRetry, allDone, onRetry, onNext, onExit }: {
  result: { score: number; alignment: AlignmentWord[] };
  isPeeked: boolean;
  isRetryResult: boolean;
  canRetry: boolean;
  allDone: boolean;
  onRetry: () => void;
  onNext: () => void;
  onExit: () => void;
}) {
  const colors = Colors[useColorScheme() ?? 'light'];
  const { score, alignment } = result;
  const label = isPerfect(alignment) ? 'Perfect!' : score >= 90 ? 'Great!' : score >= 65 ? 'Good effort!' : 'Keep Practicing';
  const right = alignment.filter((word) => word.status === 'correct').length;
  // Two short lines, so the bar fits beside Exit, Retry and Results on a 393 pt iPhone.
  // Voice's peek wording; beside Exit, Retry and Results it has about 137 pt, so the short form there.
  const peeked = allDone ? 'Revealed · won\'t count' : 'Revealed — this chunk won\'t count';
  const status = isPeeked ? peeked : isRetryResult ? 'Retry' : label;

  return (
    <View testID="typing-bar" style={[styles.bar, { backgroundColor: colors.cardAlt, borderTopColor: colors.border }]}>
      <View style={styles.summary}>
        <Text style={styles.scoreLine} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}>
          <Text style={[styles.score, { color: getScoreColor(score) }]}>{score}%</Text>
          <Text style={[styles.note, { color: colors.icon }]}>  {right}/{alignment.length} words</Text>
        </Text>
        <Text style={[styles.label, { color: colors.text }]} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.85}>
          {status}
        </Text>
      </View>
      {allDone && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Exit"
          testID="exit-session-button"
          onPress={onExit}
          style={({ pressed }) => [styles.round, { backgroundColor: colors.text }, pressed && styles.pressed]}
        >
          <IconSymbol name="rectangle.portrait.and.arrow.right" size={18} color={colors.background} />
        </Pressable>
      )}
      {canRetry && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Retry"
          testID="retry-button"
          onPress={onRetry}
          style={({ pressed }) => [styles.round, { backgroundColor: colors.fill }, pressed && styles.pressed]}
        >
          <IconSymbol name="arrow.counterclockwise" size={20} color={colors.text} />
        </Pressable>
      )}
      <Pressable
        accessibilityRole="button"
        testID="typing-next"
        onPress={onNext}
        style={({ pressed }) => [styles.next, { backgroundColor: colors.primary }, pressed && styles.pressed]}
      >
        <Text style={[styles.nextText, { color: colors.white }]}>{allDone ? 'Results' : 'Next'}</Text>
        <IconSymbol name="arrow.right" size={18} color={colors.white} />
      </Pressable>
    </View>
  );
}

export const TYPING_BAR_HEIGHT = 68;

const styles = StyleSheet.create({
  bar: {
    height: TYPING_BAR_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  summary: { flex: 1 },
  scoreLine: { fontSize: 15 },
  score: { fontSize: 20, fontWeight: '700' },
  label: { fontSize: 15, fontWeight: '500', marginTop: 1 },
  note: { fontSize: 13 },
  round: { width: 44, height: 44, borderRadius: Radius.full, alignItems: 'center', justifyContent: 'center' },
  next: { height: 44, paddingHorizontal: 18, borderRadius: Radius.full, flexDirection: 'row', alignItems: 'center', gap: 6 },
  nextText: { fontSize: 16, fontWeight: '600' },
  pressed: { opacity: 0.7 },
});
