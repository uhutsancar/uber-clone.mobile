import { useAuth, useSignIn } from "@clerk/clerk-expo";
import { Link, router } from "expo-router";
import { useCallback, useState } from "react";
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
import OAuth from "@/components/OAuth";
import { icons, images } from "@/constants";
import { logUnexpectedAuthError } from "@/lib/auth";

const getErrorMessage = (error: any) =>
  error?.errors?.[0]?.longMessage ||
  error?.errors?.[0]?.message ||
  error?.message ||
  "Log in failed. Please try again.";

const SignIn = () => {
  const { signIn, setActive, isLoaded } = useSignIn();
  const { isSignedIn } = useAuth();
  const { width, height } = useWindowDimensions();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [form, setForm] = useState({
    email: "",
    password: "",
  });

  const heroHeight = Math.min(
    250,
    Math.max(190, Math.min(width * 0.58, height * 0.32)),
  );

  const onSignInPress = useCallback(async () => {
    if (isSignedIn) {
      router.replace("/(root)/(tabs)/home");
      return;
    }

    if (!isLoaded || isSubmitting) return;

    setIsSubmitting(true);

    try {
      const signInAttempt = await signIn.create({
        identifier: form.email.trim(),
        password: form.password,
      });

      if (signInAttempt.status === "complete") {
        await setActive({ session: signInAttempt.createdSessionId });
        router.replace("/(root)/(tabs)/home");
      } else {
        Alert.alert("Error", "Log in failed. Please try again.");
      }
    } catch (error: any) {
      logUnexpectedAuthError("Sign in error", error);
      Alert.alert("Error", getErrorMessage(error));
    } finally {
      setIsSubmitting(false);
    }
  }, [form, isLoaded, isSignedIn, isSubmitting, setActive, signIn]);

  return (
    <SafeAreaView className="flex-1 bg-white" edges={["top", "left", "right"]}>
      <KeyboardAvoidingView
        className="flex-1"
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <ScrollView
          className="flex-1"
          contentContainerStyle={{ flexGrow: 1, paddingBottom: 24 }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
          automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
        >
          <View className="flex-1 bg-white">
            <View className="relative w-full" style={{ height: heroHeight }}>
              <Image
                source={images.signUpCar}
                className="h-full w-full"
                resizeMode="cover"
              />
              <Text className="absolute bottom-5 left-5 right-5 text-2xl text-black font-JakartaSemiBold">
                Welcome 👋
              </Text>
            </View>

            <View
              className="w-full self-center p-5"
              style={{ maxWidth: 600 }}
            >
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
                onChangeText={(password) =>
                  setForm((current) => ({ ...current, password }))
                }
                onSubmitEditing={onSignInPress}
                returnKeyType="done"
              />

              <CustomButton
                title={isSubmitting ? "Signing In..." : "Sign In"}
                onPress={onSignInPress}
                disabled={!isLoaded || isSubmitting}
                className={`mt-6 ${!isLoaded || isSubmitting ? "opacity-60" : ""}`}
              />

              <OAuth />

              <Link
                href="/sign-up"
                className="mt-10 text-center text-lg text-general-200"
              >
                {"Don't have an account? "}
                <Text className="text-primary-500">Sign Up</Text>
              </Link>
            </View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
};

export default SignIn;
