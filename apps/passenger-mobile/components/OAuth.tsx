import { useAuth, useOAuth } from "@clerk/clerk-expo";
import { router } from "expo-router";
import { useEffect, useState } from "react";
import { Alert, Image, View } from "react-native";

import Button from "@/components/ui/Button";
import Text from "@/components/ui/Text";
import { icons } from "@/constants";
import { googleOAuth } from "@/lib/auth";
import { useT } from "@/lib/i18n";
import { useTheme } from "@/lib/theme";

const OAuth = () => {
  const { startOAuthFlow } = useOAuth({ strategy: "oauth_google" });
  const { isSignedIn } = useAuth();
  const { c } = useTheme();
  const t = useT();
  const [isProcessing, setIsProcessing] = useState(false);

  // A completed OAuth flow activates the session; this sends the rider in.
  useEffect(() => {
    if (isSignedIn) router.replace("/(root)/(tabs)/home");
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
      if (result.success) return;
      if (result.code === "session_exists") {
        router.replace("/(root)/(tabs)/home");
        return;
      }
      Alert.alert(t.auth.google, result.message || t.common.somethingWrong);
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginVertical: 20 }}>
        <View style={{ height: 1, flex: 1, backgroundColor: c.border }} />
        <Text variant="caption" tone="muted">
          {t.auth.or}
        </Text>
        <View style={{ height: 1, flex: 1, backgroundColor: c.border }} />
      </View>
      <Button
        title={isProcessing ? t.auth.googleConnecting : t.auth.google}
        variant="secondary"
        loading={isProcessing}
        leading={<Image source={icons.google} style={{ width: 20, height: 20 }} resizeMode="contain" />}
        onPress={handleGoogleSignIn}
      />
    </View>
  );
};

export default OAuth;
