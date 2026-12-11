import { getLocales } from "expo-localization";
import * as SecureStore from "expo-secure-store";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export type Language = "tr" | "en";
export type ThemePreference = "system" | "light" | "dark";

interface PreferencesState {
  language: Language;
  /** auto: follows the device region, then the country of the rider's GPS position. user: chosen in Account. */
  languageSource: "auto" | "user";
  theme: ThemePreference;
  setLanguage: (language: Language) => void;
  /** Country (ISO 3166-1 alpha-2) of the rider's current position; changes the language only while it is automatic. */
  applyCountry: (isoCountryCode: string | null | undefined) => void;
  setTheme: (theme: ThemePreference) => void;
}

const languageForRegion = (region: string | null | undefined): Language =>
  region?.toUpperCase() === "TR" ? "tr" : "en";

/** Before any GPS fix: the device region, then its language. */
const deviceLanguage = (): Language => {
  const locale = getLocales()[0];
  if (locale?.regionCode) return languageForRegion(locale.regionCode);
  return locale?.languageCode === "tr" ? "tr" : "en";
};

// Preferences are not secrets; SecureStore is used only because it is already
// a dependency with native storage on both platforms.
const storage = createJSONStorage(() => ({
  getItem: (key: string) => SecureStore.getItemAsync(key),
  setItem: (key: string, value: string) => SecureStore.setItemAsync(key, value),
  removeItem: (key: string) => SecureStore.deleteItemAsync(key),
}));

export const usePreferences = create<PreferencesState>()(
  persist(
    (set, get) => ({
      language: deviceLanguage(),
      languageSource: "auto",
      theme: "system",
      setLanguage: (language) => set({ language, languageSource: "user" }),
      applyCountry: (isoCountryCode) => {
        if (get().languageSource === "user" || !isoCountryCode) return;
        const language = languageForRegion(isoCountryCode);
        if (language !== get().language) set({ language });
      },
      setTheme: (theme) => set({ theme }),
    }),
    {
      name: "ryde.preferences",
      storage,
      partialize: ({ language, languageSource, theme }) => ({ language, languageSource, theme }),
    },
  ),
);
