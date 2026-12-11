import * as SystemUI from "expo-system-ui";
import { createContext, type ReactNode, useContext, useEffect, useMemo } from "react";
import { StatusBar, type TextStyle, useColorScheme } from "react-native";

import { usePreferences } from "@/store/preferences";

/** Semantic colours. Components read these, never raw hex values. */
const light = {
  bg: "#F6F6F3",
  surface: "#FFFFFF",
  surfaceAlt: "#EFEFEA",
  sunken: "#EDEDE8",
  ink: "#0F1115",
  inkMuted: "#5C6370",
  inkSubtle: "#80868F",
  border: "#E5E5E0",
  borderStrong: "#D0D0C9",
  brand: "#2350D6",
  brandPressed: "#1B40AE",
  brandSoft: "#E7ECFB",
  onBrand: "#FFFFFF",
  success: "#1E8A5A",
  successSoft: "#E2F2E9",
  danger: "#C4402F",
  dangerSoft: "#FAE8E4",
  warning: "#9A6213",
  warningSoft: "#FAF0DD",
  overlay: "rgba(15, 17, 21, 0.45)",
  shadow: "#0F1115",
  route: "#0F1115",
};

const dark: typeof light = {
  bg: "#0B0D10",
  surface: "#15181D",
  surfaceAlt: "#1C2027",
  sunken: "#101317",
  ink: "#F1F2F4",
  inkMuted: "#A0A6B1",
  inkSubtle: "#767D88",
  border: "#262B33",
  borderStrong: "#353B45",
  brand: "#7B93FF",
  brandPressed: "#93A7FF",
  brandSoft: "#1D2440",
  onBrand: "#0B0D10",
  success: "#4CC38A",
  successSoft: "#12281E",
  danger: "#F0806F",
  dangerSoft: "#2E1714",
  warning: "#E0A54B",
  warningSoft: "#2B2112",
  overlay: "rgba(0, 0, 0, 0.6)",
  shadow: "#000000",
  route: "#F1F2F4",
};

export type Palette = typeof light;
export type Scheme = "light" | "dark";

export const font = {
  regular: "Jakarta",
  medium: "Jakarta-Medium",
  semibold: "Jakarta-SemiBold",
  bold: "Jakarta-Bold",
  extrabold: "Jakarta-ExtraBold",
} as const;

/** One type scale for the whole app. */
export const type = {
  display: { fontFamily: font.extrabold, fontSize: 32, lineHeight: 38, letterSpacing: -0.8 },
  title: { fontFamily: font.bold, fontSize: 24, lineHeight: 30, letterSpacing: -0.4 },
  headline: { fontFamily: font.bold, fontSize: 18, lineHeight: 24, letterSpacing: -0.2 },
  body: { fontFamily: font.medium, fontSize: 16, lineHeight: 22 },
  bodyStrong: { fontFamily: font.semibold, fontSize: 16, lineHeight: 22 },
  callout: { fontFamily: font.medium, fontSize: 15, lineHeight: 20 },
  label: { fontFamily: font.semibold, fontSize: 14, lineHeight: 18 },
  caption: { fontFamily: font.medium, fontSize: 13, lineHeight: 18 },
  micro: { fontFamily: font.semibold, fontSize: 11, lineHeight: 14, letterSpacing: 0.2 },
} satisfies Record<string, TextStyle>;

export type TypeVariant = keyof typeof type;

export const radius = { sm: 10, md: 14, lg: 16, xl: 24, pill: 999 } as const;

/** Widest a column of content gets on tablets and landscape. */
export const maxContentWidth = 560;

interface Theme {
  scheme: Scheme;
  c: Palette;
  /** Soft, offset shadow for floating surfaces (map controls, sheets). */
  elevation: (level: 1 | 2) => object;
}

const ThemeContext = createContext<Theme | null>(null);

export const ThemeProvider = ({ children }: { children: ReactNode }) => {
  const system = useColorScheme();
  const preference = usePreferences((state) => state.theme);
  const scheme: Scheme = preference === "system" ? (system === "dark" ? "dark" : "light") : preference;

  const value = useMemo<Theme>(() => {
    const c = scheme === "dark" ? dark : light;
    return {
      scheme,
      c,
      elevation: (level) => ({
        shadowColor: c.shadow,
        shadowOffset: { width: 0, height: level === 1 ? 2 : 6 },
        shadowOpacity: scheme === "dark" ? 0.5 : level === 1 ? 0.08 : 0.14,
        shadowRadius: level === 1 ? 6 : 16,
        elevation: level === 1 ? 3 : 10,
      }),
    };
  }, [scheme]);

  useEffect(() => {
    // The root view shows through during transitions and behind the keyboard.
    void SystemUI.setBackgroundColorAsync(value.c.bg);
  }, [value.c.bg]);

  return (
    <ThemeContext.Provider value={value}>
      <StatusBar barStyle={scheme === "dark" ? "light-content" : "dark-content"} />
      {children}
    </ThemeContext.Provider>
  );
};

export const useTheme = () => {
  const theme = useContext(ThemeContext);
  if (!theme) throw new Error("useTheme must be used inside ThemeProvider");
  return theme;
};
