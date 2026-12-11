import { IconSymbol } from '@/components/ui/icon-symbol';
import { Colors, Radius, Shadows } from '@/constants/theme';
import { useColorScheme } from '@/hooks/use-color-scheme';
import type { StudyMode } from '@/lib/storage';
import * as Haptics from 'expo-haptics';
import { Pressable, StyleSheet, View } from 'react-native';

const MODES = [
  { mode: 'voice', icon: 'mic.fill', label: 'Voice' },
  { mode: 'typing', icon: 'keyboard', label: 'Typing' },
] as const;

/** Mic or keyboard, beside the Start pill: how this verse is practiced. */
export function ModeSwitch({ value, onChange }: { value: StudyMode; onChange: (mode: StudyMode) => void }) {
  const colors = Colors[useColorScheme() ?? 'light'];
  return (
    <View accessibilityRole="radiogroup" style={[styles.track, { backgroundColor: colors.card }]}>
      {MODES.map(({ mode, icon, label }) => {
        const selected = mode === value;
        return (
          <Pressable
            key={mode}
            testID={`mode-${mode}`}
            accessibilityRole="radio"
            accessibilityLabel={label}
            accessibilityState={{ selected }}
            onPress={() => {
              if (selected) return;
              if (process.env.EXPO_OS === 'ios') void Haptics.selectionAsync();
              onChange(mode);
            }}
            style={[styles.option, selected && { backgroundColor: colors.actionFill }]}
          >
            <IconSymbol name={icon} size={20} color={selected ? colors.white : colors.icon} />
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  track: {
    height: 56,
    borderRadius: Radius.full,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 6,
    gap: 2,
    boxShadow: Shadows.glass,
  },
  option: {
    width: 44,
    height: 44,
    borderRadius: Radius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
