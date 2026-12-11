import { isClerkAPIResponseError } from "@clerk/clerk-expo";
import * as Linking from "expo-linking";
import * as SecureStore from "expo-secure-store";

/**
 * Clerk's own answers (wrong password, invalid code, account exists, …) are
 * shown to the user in an alert; only unexpected failures are logged, as a
 * warning and without the error object's request details.
 */
export const logUnexpectedAuthError = (context: string, error: unknown) => {
  if (isClerkAPIResponseError(error)) return;
  console.warn(`${context}:`, error instanceof Error ? error.message : String(error));
};

export const tokenCache = {
  async getToken(key: string) {
    try {
      return await SecureStore.getItemAsync(key);
    } catch (error) {
      console.error("SecureStore get item error:", error);
      await SecureStore.deleteItemAsync(key);
      return null;
    }
  },
  async saveToken(key: string, value: string) {
    try {
      return await SecureStore.setItemAsync(key, value);
    } catch (error) {
      console.error("SecureStore save item error:", error);
      return;
    }
  },
};

export const googleOAuth = async (startOAuthFlow: any) => {
  try {
    const { createdSessionId, setActive } = await startOAuthFlow({
      redirectUrl: Linking.createURL("/(root)/(tabs)/home"),
    });

    if (createdSessionId && setActive) {
      // New users are projected from Clerk's signed webhook (Faz 3 identity).
      await setActive({ session: createdSessionId });

      return {
        success: true,
        code: "success",
        message: "You have successfully signed in with Google",
      };
    }

    return {
      success: false,
      message: "An error occurred while signing in with Google",
    };
  } catch (error: any) {
    logUnexpectedAuthError("Google OAuth error", error);
    const clerkError = error?.errors?.[0];

    return {
      success: false,
      code: clerkError?.code ?? error?.code,
      message:
        clerkError?.longMessage ??
        clerkError?.message ??
        error?.message ??
        "Google sign in failed.",
    };
  }
};

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Clerk's own message for the first error, else our fallback. */
export const clerkMessage = (error: any, fallback: string): string =>
  error?.errors?.[0]?.longMessage || error?.errors?.[0]?.message || fallback;
