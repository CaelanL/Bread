import { acceptInput } from '@/lib/typing/judge';
import { useEffect, useRef } from 'react';
import { AppState, StyleSheet, TextInput, type TextInputInstance } from 'react-native';

/**
 * The hidden field that holds the keyboard up. Each key press is judged on its own, so a paste,
 * dictation or autocomplete (several characters at once) is ignored, and fast typing never merges two
 * letters. The field is emptied after every change.
 */
export function TypingInput({ focused, onLetter, onReturn }: {
  focused: boolean;
  onLetter: (letter: string) => void;
  onReturn: () => void;
}) {
  const ref = useRef<TextInputInstance>(null);

  useEffect(() => {
    if (focused) ref.current?.focus();
    else ref.current?.blur();
    if (!focused) return;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') ref.current?.focus();
    });
    return () => subscription.remove();
  }, [focused]);

  return (
    <TextInput
      ref={ref}
      testID="typing-input"
      style={styles.hidden}
      autoCorrect={false}
      spellCheck={false}
      autoCapitalize="none"
      autoComplete="off"
      textContentType="none"
      returnKeyType="next"
      submitBehavior="submit"
      caretHidden
      onKeyPress={({ nativeEvent }) => {
        const letter = acceptInput(nativeEvent.key);
        if (letter) onLetter(letter);
      }}
      onChangeText={(text) => { if (text) ref.current?.clear(); }}
      onSubmitEditing={onReturn}
      // Anything else that takes focus mid-chunk (a tap the page doesn't handle, a rotation) would leave no keyboard.
      onBlur={() => { if (focused) ref.current?.focus(); }}
    />
  );
}

const styles = StyleSheet.create({
  hidden: { position: 'absolute', width: 1, height: 1, opacity: 0, left: -10, top: -10 },
});
