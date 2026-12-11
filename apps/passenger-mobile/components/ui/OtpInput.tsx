import { forwardRef, useImperativeHandle, useRef, useState } from "react";
import { Pressable, TextInput, type TextInputInstance, View } from "react-native";

import { font, radius, useTheme } from "@/lib/theme";

import Text from "./Text";

interface OtpInputProps {
  value: string;
  onChangeText: (value: string) => void;
  onComplete?: (value: string) => void;
  length?: number;
  label: string;
  error?: boolean;
}

/** One real text field (paste and SMS/email autofill work) drawn as separate digit boxes. */
const OtpInput = forwardRef<TextInputInstance, OtpInputProps>(({ value, onChangeText, onComplete, length = 6, label, error }, ref) => {
  const { c } = useTheme();
  const [focused, setFocused] = useState(false);
  const input = useRef<TextInputInstance>(null);
  useImperativeHandle(ref, () => input.current as TextInputInstance);

  return (
    <Pressable onPress={() => input.current?.focus()} accessible={false}>
      <View style={{ flexDirection: "row", gap: 8 }}>
        {Array.from({ length }, (_, index) => {
          const char = value[index] ?? "";
          const active = focused && index === Math.min(value.length, length - 1);
          return (
            <View
              key={index}
              style={{
                flex: 1,
                maxWidth: 56,
                aspectRatio: 0.86,
                borderRadius: radius.md,
                borderWidth: 1.5,
                borderColor: error ? c.danger : active ? c.ink : c.border,
                backgroundColor: c.surface,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text variant="title" numeric>
                {char}
              </Text>
            </View>
          );
        })}
      </View>
      <TextInput
        ref={input}
        value={value}
        onChangeText={(text) => {
          const digits = text.replace(/\D/g, "").slice(0, length);
          onChangeText(digits);
          if (digits.length === length) onComplete?.(digits);
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        keyboardType="number-pad"
        textContentType="oneTimeCode"
        autoComplete="one-time-code"
        maxLength={length}
        accessibilityLabel={label}
        caretHidden
        // Covers the boxes so a tap anywhere focuses it; the text itself is invisible.
        style={{ position: "absolute", inset: 0, opacity: 0.011, color: "transparent", fontFamily: font.medium }}
      />
    </Pressable>
  );
});

OtpInput.displayName = "OtpInput";

export default OtpInput;
