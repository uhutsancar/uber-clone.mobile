import { LinearGradient } from "expo-linear-gradient";
import { router } from "expo-router";
import { type ReactNode } from "react";
import { Image, useWindowDimensions, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { LogoMark } from "@/components/brand/Logo";
import IconButton from "@/components/ui/IconButton";
import Text from "@/components/ui/Text";
import { images } from "@/constants";
import { useT } from "@/lib/i18n";
import { maxContentWidth, useTheme } from "@/lib/theme";

interface AuthShellProps {
  title: string;
  body: string;
  children: ReactNode;
  onBack?: () => void;
}

/** Photo header that fades into the page, then a form column that stays above the keyboard. */
const AuthShell = ({ title, body, children, onBack }: AuthShellProps) => {
  const { c, scheme } = useTheme();
  const t = useT();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const heroHeight = Math.round(Math.min(260, Math.max(150, height * 0.26)) + insets.top);

  return (
    <View style={{ flex: 1, backgroundColor: c.bg }}>
      <KeyboardAwareScrollView
        // Room for the primary action under the focused field, so the form can be sent without closing the keyboard.
        bottomOffset={96}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ flexGrow: 1, paddingBottom: insets.bottom + 24 }}
      >
        <View style={{ height: heroHeight, width }}>
          <Image source={images.authStreet} style={{ width, height: heroHeight }} resizeMode="cover" accessibilityIgnoresInvertColors />
          <LinearGradient
            colors={[scheme === "dark" ? "rgba(11,13,16,0.35)" : "rgba(11,13,16,0.25)", "rgba(11,13,16,0)", c.bg]}
            locations={[0, 0.4, 1]}
            style={{ position: "absolute", inset: 0 }}
          />
        </View>

        <View style={{ width: "100%", maxWidth: maxContentWidth, alignSelf: "center", paddingHorizontal: 24, marginTop: -28 }}>
          <LogoMark size={44} />
          <Text variant="display" accessibilityRole="header" style={{ marginTop: 18 }}>
            {title}
          </Text>
          <Text variant="body" tone="muted" style={{ marginTop: 8, marginBottom: 28 }}>
            {body}
          </Text>
          {children}
        </View>
      </KeyboardAwareScrollView>

      <IconButton
        icon="arrow-back"
        label={t.common.back}
        onPress={onBack ?? (() => (router.canGoBack() ? router.back() : router.replace("/(auth)/welcome")))}
        style={{ position: "absolute", top: insets.top + 8, left: 16 }}
      />
    </View>
  );
};

export default AuthShell;
