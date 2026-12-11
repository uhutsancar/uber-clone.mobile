import { forwardRef, useState } from "react";
import { Pressable, TextInput, type TextInputInstance, type TextInputProps, View } from "react-native";

import { font, radius, useTheme } from "@/lib/theme";

import Icon, { type IconName } from "./Icon";
import Text from "./Text";

export interface TextFieldProps extends TextInputProps {
  label: string;
  icon?: IconName;
  /** Shown under the field in the danger colour; replaces the hint. */
  error?: string | null;
  hint?: string | null;
  /** Password field with a show/hide control. */
  password?: boolean;
  showPasswordLabel?: string;
  hidePasswordLabel?: string;
}

const TextField = forwardRef<TextInputInstance, TextFieldProps>(
  ({ label, icon, error, hint, password, showPasswordLabel, hidePasswordLabel, onFocus, onBlur, editable = true, style, ...props }, ref) => {
    const { c } = useTheme();
    const [focused, setFocused] = useState(false);
    const [hidden, setHidden] = useState(true);

    const borderColor = error ? c.danger : focused ? c.ink : c.border;

    return (
      <View style={{ width: "100%" }}>
        <Text variant="label" tone="muted" style={{ marginBottom: 8 }} nativeID={`${label}-label`}>
          {label}
        </Text>
        <View
          style={{
            minHeight: 54,
            flexDirection: "row",
            alignItems: "center",
            borderRadius: radius.md,
            // Constant width: focus changes only the colour, so nothing shifts.
            borderWidth: 1.5,
            borderColor,
            backgroundColor: editable ? c.surface : c.sunken,
            paddingLeft: icon ? 14 : 16,
          }}
        >
          {icon ? <Icon name={icon} size={20} color={focused ? c.ink : c.inkSubtle} /> : null}
          <TextInput
            ref={ref}
            {...props}
            editable={editable}
            accessibilityLabel={label}
            accessibilityLabelledBy={`${label}-label`}
            secureTextEntry={password ? hidden : props.secureTextEntry}
            placeholderTextColor={c.inkSubtle}
            selectionColor={`${c.brand}40`}
            selectionHandleColor={c.brand}
            cursorColor={c.brand}
            maxFontSizeMultiplier={1.4}
            onFocus={(event) => {
              setFocused(true);
              onFocus?.(event);
            }}
            onBlur={(event) => {
              setFocused(false);
              onBlur?.(event);
            }}
            style={[
              {
                flex: 1,
                minHeight: 50,
                paddingHorizontal: icon ? 10 : 0,
                paddingRight: password ? 4 : 16,
                color: c.ink,
                fontFamily: font.medium,
                fontSize: 16,
              },
              style,
            ]}
          />
          {password ? (
            <Pressable
              onPress={() => setHidden((value) => !value)}
              accessibilityRole="button"
              accessibilityLabel={hidden ? showPasswordLabel : hidePasswordLabel}
              hitSlop={4}
              style={{ width: 48, height: 50, alignItems: "center", justifyContent: "center" }}
            >
              <Icon name={hidden ? "eye-outline" : "eye-off-outline"} size={20} color={c.inkMuted} />
            </Pressable>
          ) : null}
        </View>
        {error || hint ? (
          <Text
            variant="caption"
            tone={error ? "danger" : "muted"}
            style={{ marginTop: 6 }}
            accessibilityLiveRegion={error ? "polite" : "none"}
          >
            {error || hint}
          </Text>
        ) : null}
      </View>
    );
  },
);

TextField.displayName = "TextField";

export default TextField;
