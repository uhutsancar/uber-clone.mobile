import * as SecureStore from "expo-secure-store";

/** Clerk's session cache in the device keystore. Values are never logged. */
export const tokenCache = {
  async getToken(key: string) {
    try {
      return await SecureStore.getItemAsync(key);
    } catch {
      await SecureStore.deleteItemAsync(key);
      return null;
    }
  },
  async saveToken(key: string, value: string) {
    try {
      await SecureStore.setItemAsync(key, value);
    } catch {
      // A failed save only means signing in again on the next start.
    }
  },
};
