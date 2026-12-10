import { useAuth, useOAuth } from "@clerk/clerk-expo";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, Image, Text, View } from "react-native";

import CustomButton from "@/components/CustomButton";
import { icons } from "@/constants";
import { googleOAuth } from "@/lib/auth";

const OAuth = () => {
  const { startOAuthFlow } = useOAuth({ strategy: "oauth_google" });
  const { isSignedIn } = useAuth();
  const [isProcessing, setIsProcessing] = useState(false);

  useEffect(() => {
    if (isSignedIn) {
      router.replace("/(root)/(tabs)/home");
    }
  }, [isSignedIn]);

  const handleGoogleSignIn = async () => {
    if (isSignedIn) {
      router.replace("/(root)/(tabs)/home");
      return;
    }

    if (isProcessing) return;

    setIsProcessing(true);

    try {
      const result = await googleOAuth(startOAuthFlow);

      if (result.success) {
        Alert.alert("Success", "Login successful! Redirecting...");
        return;
      }

      if (result.code === "session_exists") {
        router.replace("/(root)/(tabs)/home");
        return;
      }

      Alert.alert("Error", result.message || "Google sign in failed.");
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <View>
      <View className="mt-4 flex-row items-center justify-center gap-x-3">
        <View className="h-[1px] flex-1 bg-general-100" />
        <Text className="text-lg">Or</Text>
        <View className="h-[1px] flex-1 bg-general-100" />
      </View>

      <CustomButton
        title={isProcessing ? "Connecting..." : "Log In with Google"}
        className={`mt-5 w-full shadow-none ${
          isProcessing ? "opacity-60" : ""
        }`}
        IconLeft={() => (
          <Image
            source={icons.google}
            resizeMode="contain"
            className="mx-2 h-5 w-5"
          />
        )}
        bgVariant="outline"
        textVariant="primary"
        disabled={isProcessing}
        onPress={handleGoogleSignIn}
      />
    </View>
  );
};

export default OAuth;
