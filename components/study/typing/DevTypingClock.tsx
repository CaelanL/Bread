// dev-readout: remove before merge
import { Colors } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';
import { GAP_CAP_MS, sessionTypingMs, type ChunkClock } from '@/lib/typing/clock';
import { useEffect, useState } from 'react';
import { StyleSheet, Text } from 'react-native';

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Development builds only: the typing clock as it runs, for the device check. */
export function DevTypingClock({ clock, getAttemptsMs, wordCount }: {
  clock: ChunkClock | undefined;
  getAttemptsMs: () => readonly number[];
  wordCount: number;
}) {
  const colors = Colors[useColorScheme() ?? 'light'];
  // Read in the timer, not in render: the attempts list grows in place, so a memoized render would miss it.
  const [{ now, total }, setTick] = useState({ now: Date.now(), total: 0 });
  useEffect(() => {
    const timer = setInterval(() => setTick({ now: Date.now(), total: sessionTypingMs(getAttemptsMs(), wordCount) }), 200);
    return () => clearInterval(timer);
  }, [getAttemptsMs, wordCount]);
  const gap = clock?.last != null ? Math.min(Math.max(now - clock.last, 0), GAP_CAP_MS) : 0;
  return (
    <Text testID="dev-typing-clock" style={[styles.line, { color: colors.icon }]}>
      chunk {seconds(clock?.ms ?? 0)} · gap {seconds(gap)}{gap >= GAP_CAP_MS ? ' (cap)' : ''} · session {seconds(total)} of {seconds(wordCount * 5000)}
    </Text>
  );
}

const styles = StyleSheet.create({
  line: { fontSize: 12, textAlign: 'center', fontVariant: ['tabular-nums'], paddingVertical: 4 },
});
