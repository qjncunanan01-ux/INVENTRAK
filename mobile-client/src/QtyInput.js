import { useEffect, useState } from 'react';
import { StyleSheet, TextInput } from 'react-native';
import { useThemeColors } from './theme-context';

// Quantity box for the cart and checkout steppers. − and + step by one; tap
// the number to type an exact count, so a bulk buyer can enter 50, 100 or
// more in one go instead of tapping + that many times. The screen owns the
// stock, purchase-limit and 10,000-unit rules: onChange(next) returns the
// count now in the cart (it may be lower than typed) or null when refused,
// and the field shows that count.
export default function QtyInput({ value, onChange, label = 'Quantity', style }) {
  const { colors } = useThemeColors();
  const [text, setText] = useState(String(value));

  // Follow the cart whenever the count changes from outside (the + and −
  // buttons or a stock refresh).
  useEffect(() => {
    setText(String(value));
  }, [value]);

  const handleChangeText = (raw) => {
    const digits = raw.replace(/[^0-9]/g, '').slice(0, 5);
    if (digits === '') {
      setText('');
      return;
    }
    const next = Number(digits);
    // 0 is not a quantity: use Remove to take an item out of the cart. Keep
    // the typed digits so the buyer can fix them; blur restores the count.
    if (next < 1) {
      setText(digits);
      return;
    }
    if (next === value) {
      setText(String(value));
      return;
    }
    const applied = onChange(next);
    setText(String(applied == null ? value : applied));
  };

  return (
    <TextInput
      value={text}
      onChangeText={handleChangeText}
      onBlur={() => setText(String(value))}
      keyboardType="number-pad"
      selectTextOnFocus
      maxLength={5}
      accessibilityLabel={label}
      accessibilityHint="Tap to type an exact quantity, for example 50 or 100"
      style={[styles.input, { color: colors.textPrimary }, style]}
    />
  );
}

const styles = StyleSheet.create({
  input: {
    fontSize: 14,
    fontWeight: '700',
    paddingHorizontal: 2,
    paddingVertical: 4,
    textAlign: 'center',
    // A fixed width for 5 digits (10,000): on web an unstyled input takes the
    // browser's default width and squeezes the product text beside it.
    width: 54,
  },
});
