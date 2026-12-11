import { ModeSwitch } from '@/components/study/setup/ModeSwitch';
import { IconSymbol } from '@/components/ui/icon-symbol';
import { Colors, Radius, Shadows } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';
import type { StudyMode } from '@/lib/storage';
import { Pressable, StyleSheet, Text, View } from 'react-native';

/** The practice line's height over the Start row, with typing on. */
export const PRACTICE_LINE_HEIGHT = 26;

/** The docked Start row: the mode switch beside Start, and with typing on the practice line over it. */
export function StartRow({ mode, onPickMode, onStart }: {
  mode: StudyMode;
  onPickMode: (mode: StudyMode) => void;
  onStart: () => void;
}) {
  const colors = Colors[useColorScheme() ?? 'light'];
  const typing = mode === 'typing';
  return (
    <>
      {typing && (
        <Text style={[styles.practiceLine, { color: colors.icon }]}>Practice only · doesn&apos;t change your progress</Text>
      )}
      <View style={styles.row}>
        <ModeSwitch value={mode} onChange={onPickMode} />
        <View style={styles.fill}>
          <StartButton onPress={onStart} typing={typing} />
        </View>
      </View>
    </>
  );
}

/** The bronze "Start session" capsule docked at the bottom of study setup; "Start typing" for typed practice. */
export function StartButton({ onPress, typing }: { onPress: () => void; typing?: boolean }) {
  const colors = Colors[useColorScheme() ?? 'light'];
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [styles.button, { backgroundColor: colors.actionFill }, pressed && styles.pressed]}
    >
      <Text style={[styles.text, { color: colors.white }]}>{typing ? 'Start typing' : 'Start session'}</Text>
      <IconSymbol name="arrow.right" size={18} color={colors.white} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    height: 56,
    borderRadius: Radius.full,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    boxShadow: Shadows.action,
  },
  pressed: { opacity: 0.85 },
  text: { fontSize: 17, fontWeight: '600' },
  row: { flexDirection: 'row', gap: 10 },
  fill: { flex: 1 },
  practiceLine: { fontSize: 13, lineHeight: 18, textAlign: 'center', marginBottom: PRACTICE_LINE_HEIGHT - 18 },
});
