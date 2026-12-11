import { router } from "expo-router";
import { type ReactNode } from "react";
import { type StyleProp, View, type ViewStyle } from "react-native";
import { KeyboardAwareScrollView, KeyboardStickyView } from "react-native-keyboard-controller";
import { type Edge, SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";

import { useT } from "@/lib/i18n";
import { maxContentWidth, useTheme } from "@/lib/theme";

import IconButton from "./IconButton";
import Text from "./Text";

interface ScreenProps {
  children: ReactNode;
  /** Large title at the top of the content. */
  title?: string;
  /** Shows a back button above the title. */
  back?: boolean | (() => void);
  /** Scrolls, keeping the focused field above the keyboard. */
  scroll?: boolean;
  /** Pinned under the scroll area (e.g. a primary action); rises with the keyboard. */
  footer?: ReactNode;
  edges?: Edge[];
  contentStyle?: StyleProp<ViewStyle>;
  refreshControl?: React.ReactElement<any>;
}

/** Safe area, theme background, a centred readable column and correct keyboard behaviour on every screen. */
const Screen = ({ children, title, back, scroll = true, footer, edges = ["top", "left", "right"], contentStyle, refreshControl }: ScreenProps) => {
  const { c } = useTheme();
  const t = useT();
  const insets = useSafeAreaInsets();

  const header =
    back || title ? (
      <View style={{ paddingTop: 8 }}>
        {back ? (
          <IconButton
            icon="arrow-back"
            label={t.common.back}
            variant="plain"
            size={44}
            onPress={typeof back === "function" ? back : () => (router.canGoBack() ? router.back() : router.replace("/"))}
            style={{ marginLeft: -2, marginBottom: 12 }}
          />
        ) : null}
        {title ? (
          <Text variant="title" accessibilityRole="header" style={{ marginBottom: 8 }}>
            {title}
          </Text>
        ) : null}
      </View>
    ) : null;

  const column: ViewStyle = { width: "100%", maxWidth: maxContentWidth, alignSelf: "center", paddingHorizontal: 20 };
  const bottomPad = edges.includes("bottom") ? 0 : footer ? 16 : insets.bottom + 24;

  return (
    <SafeAreaView edges={edges} style={{ flex: 1, backgroundColor: c.bg }}>
      {scroll ? (
        <KeyboardAwareScrollView
          bottomOffset={footer ? 96 : 24}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          showsVerticalScrollIndicator={false}
          refreshControl={refreshControl}
          contentContainerStyle={[{ flexGrow: 1, paddingBottom: bottomPad }, column, contentStyle]}
        >
          {header}
          {children}
        </KeyboardAwareScrollView>
      ) : (
        <View style={[{ flex: 1 }, column, contentStyle]}>
          {header}
          {children}
        </View>
      )}
      {footer ? (
        // Rides up with the keyboard; the safe-area gap it would leave under the keyboard is taken back.
        <KeyboardStickyView offset={{ opened: Math.max(insets.bottom, 16) - 12 }}>
          <View style={[column, { paddingTop: 12, paddingBottom: Math.max(insets.bottom, 16), backgroundColor: c.bg }]}>{footer}</View>
        </KeyboardStickyView>
      ) : null}
    </SafeAreaView>
  );
};

export default Screen;
