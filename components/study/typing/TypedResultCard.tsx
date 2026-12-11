import { customEntering, getStatus, getStatusColors, STATUS_CONFIG } from '@/components/study/ResultCard';
import { IconSymbol } from '@/components/ui/icon-symbol';
import { Colors, Motion, Radius } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { isPerfect, type AlignmentWord } from '@/lib/study-chunks';
import { StyleSheet, Text, View } from 'react-native';
import Animated, { FadeOut } from 'react-native-reanimated';

/**
 * A typed chunk's result under its card, in voice's colors and thresholds: the label, the score and
 * "n of m words right". No missed-word list (the misses are red in the card above) and no help or
 * grading report, which explain voice's transcription.
 */
export function TypedResultCard({ score, alignment, isRetry }: {
  score: number;
  alignment: AlignmentWord[];
  isRetry: boolean;
}) {
  const colorScheme = useColorScheme();
  const colors = Colors[colorScheme ?? 'light'];
  const status = getStatus(score);
  const { icon, label } = STATUS_CONFIG[status];
  const statusColors = getStatusColors(status, colorScheme === 'dark');
  const right = alignment.filter((word) => word.status === 'correct').length;

  return (
    <Animated.View
      testID="typing-result-card"
      style={[styles.card, { backgroundColor: statusColors.bg, borderColor: statusColors.border }]}
      entering={customEntering}
      exiting={FadeOut.duration(Motion.exitMs)}
    >
      {isRetry && (
        <View style={styles.retryBanner}>
          <IconSymbol name="arrow.counterclockwise" size={12} color={colors.icon} />
          <Text style={[styles.small, { color: colors.icon }]}>Retries don&apos;t affect your score</Text>
        </View>
      )}
      <View style={styles.header}>
        <View style={styles.statusRow}>
          <IconSymbol name={icon} size={18} color={statusColors.text} />
          <Text style={[styles.label, { color: statusColors.text }]}>
            {status === 'success' && !isPerfect(alignment) ? 'Great!' : label}
          </Text>
        </View>
        <View style={[styles.badge, { backgroundColor: `${statusColors.text}20` }]}>
          <Text style={[styles.badgeText, { color: statusColors.text }]}>{score}%</Text>
        </View>
      </View>
      <Text style={[styles.count, { color: colors.icon }]}>{right} of {alignment.length} words right</Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: Radius.xxl, borderWidth: 1, padding: 16, gap: 8 },
  retryBanner: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  label: { fontSize: 14, fontWeight: '600' },
  badge: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: Radius.lg },
  badgeText: { fontSize: 12, fontWeight: '600' },
  count: { fontSize: 14 },
  small: { fontSize: 12, fontWeight: '500' },
});
