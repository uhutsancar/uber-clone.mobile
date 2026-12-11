import { useSignIn } from "@clerk/clerk-expo";
import { router } from "expo-router";
import { useState } from "react";
import {
  Alert,
  Image,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import CustomButton from "@/components/CustomButton";
import InputField from "@/components/InputField";
import { icons, images } from "@/constants";

const errorMessage = (error: unknown) => {
  const clerk = (error as { errors?: { longMessage?: string; message?: string }[] } | null)?.errors?.[0];
  return clerk?.longMessage ?? clerk?.message ?? (error instanceof Error ? error.message : "Sign in failed. Please try again.");
};

/**
 * Drivers sign in with the same account as the rider app. Whether the account
 * may drive is decided by the fleet (driver) service after sign-in, never here.
 */
const SignIn = () => {
  const { signIn, setActive, isLoaded } = useSignIn();
  const { width, height } = useWindowDimensions();
  const [submitting, setSubmitting] = useState(false);
  const [form, setForm] = useState({ email: "", password: "" });
  const heroHeight = Math.min(250, Math.max(190, Math.min(width * 0.58, height * 0.32)));

  const submit = async () => {
    if (!isLoaded || submitting) return;
    setSubmitting(true);
    try {
      const attempt = await signIn.create({ identifier: form.email.trim(), password: form.password });
      if (attempt.status === "complete") {
        await setActive({ session: attempt.createdSessionId });
        router.replace("/(driver)/drive");
      } else {
        Alert.alert("Sign in", "This account needs another sign-in step. Finish it in the rider app first.");
      }
    } catch (error) {
      Alert.alert("Sign in failed", errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-white" edges={["top", "left", "right"]}>
      <KeyboardAvoidingView className="flex-1" behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          className="flex-1"
          contentContainerStyle={{ flexGrow: 1, paddingBottom: 24 }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        >
          <View className="relative w-full" style={{ height: heroHeight }}>
            <Image source={images.signUpCar} className="h-full w-full" resizeMode="cover" />
            <Text className="absolute bottom-5 left-5 right-5 text-2xl text-black font-JakartaSemiBold">
              Ryde Driver
            </Text>
          </View>

          <View className="w-full self-center p-5" style={{ maxWidth: 600 }}>
            <InputField
              label="Email"
              placeholder="Enter email"
              icon={icons.email}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="email"
              textContentType="emailAddress"
              value={form.email}
              onChangeText={(email) => setForm((current) => ({ ...current, email }))}
            />
            <InputField
              label="Password"
              placeholder="Enter password"
              icon={icons.lock}
              secureTextEntry
              autoCapitalize="none"
              autoComplete="password"
              textContentType="password"
              value={form.password}
              onChangeText={(password) => setForm((current) => ({ ...current, password }))}
              onSubmitEditing={submit}
              returnKeyType="done"
            />
            <CustomButton
              title={submitting ? "Signing In..." : "Sign In"}
              onPress={submit}
              disabled={!isLoaded || submitting}
              className="mt-6"
            />
            <Text className="mt-8 text-center text-md text-general-200 font-JakartaRegular">
              Use the account your driver registration was approved for.
            </Text>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
};

export default SignIn;
