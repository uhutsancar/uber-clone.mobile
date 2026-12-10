import * as Linking from "expo-linking";
import * as SecureStore from "expo-secure-store";

import { fetchAPI } from "@/lib/fetch";

export const tokenCache = {
  async getToken(key: string) {
    try {
      const item = await SecureStore.getItemAsync(key);

      if (item) {
        console.log(`${key} was used.`);
      } else {
        console.log(`No values stored under key: ${key}`);
      }

      return item;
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
    const { createdSessionId, setActive, signUp } = await startOAuthFlow({
      redirectUrl: Linking.createURL("/(root)/(tabs)/home"),
    });

    if (createdSessionId && setActive) {
      await setActive({ session: createdSessionId });

      if (signUp?.createdUserId) {
        await fetchAPI("/(api)/user", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: `${signUp.firstName ?? ""} ${signUp.lastName ?? ""}`.trim(),
            email: signUp.emailAddress,
            clerkId: signUp.createdUserId,
          }),
        });
      }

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
    console.error("Google OAuth error:", error);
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
