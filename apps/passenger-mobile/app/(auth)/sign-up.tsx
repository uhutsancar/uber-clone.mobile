import { useAuth, useSignUp } from "@clerk/clerk-expo";
import { Link, router } from "expo-router";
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
import { ReactNativeModal } from "react-native-modal";
import { SafeAreaView } from "react-native-safe-area-context";

import CustomButton from "@/components/CustomButton";
import InputField from "@/components/InputField";
import OAuth from "@/components/OAuth";
import { icons, images } from "@/constants";
import { fetchAPI } from "@/lib/fetch";

const getErrorMessage = (error: any) =>
  error?.errors?.[0]?.longMessage ||
  error?.errors?.[0]?.message ||
  error?.message ||
  "Something went wrong. Please try again.";

const SignUp = () => {
  const { isLoaded, signUp, setActive } = useSignUp();
  const { isSignedIn } = useAuth();
  const { width, height } = useWindowDimensions();
  const [showSuccessModal, setShowSuccessModal] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [form, setForm] = useState({
    name: "",
    email: "",
    password: "",
  });
  const [verification, setVerification] = useState({
    state: "default",
    error: "",
    code: "",
  });

  const heroHeight = Math.min(
    250,
    Math.max(190, Math.min(width * 0.58, height * 0.32)),
  );

  const onSignUpPress = async () => {
    if (isSignedIn) {
      router.replace("/(root)/(tabs)/home");
      return;
    }

    if (!isLoaded || isSubmitting) return;

    setIsSubmitting(true);

    try {
      await signUp.create({
        emailAddress: form.email.trim(),
        password: form.password,
      });
      await signUp.prepareEmailAddressVerification({ strategy: "email_code" });
      setVerification((current) => ({
        ...current,
        error: "",
        state: "pending",
      }));
    } catch (error: any) {
      console.error("Sign up error:", error);
      Alert.alert("Error", getErrorMessage(error));
    } finally {
      setIsSubmitting(false);
    }
  };

  const onPressVerify = async () => {
    if (!isLoaded || isVerifying) return;

    setIsVerifying(true);

    try {
      const completeSignUp = await signUp.attemptEmailAddressVerification({
        code: verification.code.trim(),
      });

      if (completeSignUp.status !== "complete") {
        setVerification((current) => ({
          ...current,
          error: "Verification failed. Please try again.",
          state: "failed",
        }));
        return;
      }

      await fetchAPI("/(api)/user", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: form.name.trim(),
          email: form.email.trim(),
          clerkId: completeSignUp.createdUserId,
        }),
      });
      await setActive({ session: completeSignUp.createdSessionId });
      setVerification((current) => ({
        ...current,
        error: "",
        state: "success",
      }));
    } catch (error: any) {
      console.error("Verification error:", error);
      setVerification((current) => ({
        ...current,
        error: getErrorMessage(error),
        state: "failed",
      }));
    } finally {
      setIsVerifying(false);
    }
  };

  const verificationVisible =
    verification.state === "pending" || verification.state === "failed";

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
                Create Your Account
              </Text>
            </View>

            <View
              className="w-full self-center p-5"
              style={{ maxWidth: 600 }}
            >
              <InputField
                label="Name"
                placeholder="Enter name"
                icon={icons.person}
                autoComplete="name"
                textContentType="name"
                value={form.name}
                onChangeText={(name) => setForm((current) => ({ ...current, name }))}
              />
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
                autoComplete="new-password"
                textContentType="newPassword"
                value={form.password}
                onChangeText={(password) =>
                  setForm((current) => ({ ...current, password }))
                }
                onSubmitEditing={onSignUpPress}
                returnKeyType="done"
              />
              <CustomButton
                title={isSubmitting ? "Creating Account..." : "Sign Up"}
                onPress={onSignUpPress}
                disabled={!isLoaded || isSubmitting}
                className={`mt-6 ${!isLoaded || isSubmitting ? "opacity-60" : ""}`}
              />
              <OAuth />
              <Link
                href="/sign-in"
                className="mt-10 text-center text-lg text-general-200"
              >
                {"Already have an account? "}
                <Text className="text-primary-500">Log In</Text>
              </Link>
            </View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>

      <ReactNativeModal
        isVisible={verificationVisible}
        avoidKeyboard
        onBackdropPress={() =>
          setVerification((current) => ({ ...current, state: "default" }))
        }
        onModalHide={() => {
          if (verification.state === "success") {
            setShowSuccessModal(true);
          }
        }}
        style={{ margin: 20 }}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : undefined}
        >
          <View
            className="w-full self-center rounded-2xl bg-white px-6 py-8"
            style={{ maxWidth: 520 }}
          >
            <Text className="mb-2 text-2xl font-JakartaExtraBold">
              Verification
            </Text>
            <Text className="mb-5 font-Jakarta">
              {"We've sent a verification code to "}
              {form.email}.
            </Text>
            <InputField
              label="Code"
              icon={icons.lock}
              placeholder="123456"
              value={verification.code}
              keyboardType="number-pad"
              textContentType="oneTimeCode"
              autoComplete="one-time-code"
              onChangeText={(code) =>
                setVerification((current) => ({
                  ...current,
                  code,
                  error: "",
                  state: "pending",
                }))
              }
              onSubmitEditing={onPressVerify}
            />
            {!!verification.error && (
              <Text className="mt-1 text-sm text-red-500">
                {verification.error}
              </Text>
            )}
            <CustomButton
              title={isVerifying ? "Verifying..." : "Verify Email"}
              onPress={onPressVerify}
              disabled={isVerifying || !verification.code.trim()}
              className={`mt-5 bg-success-500 ${
                isVerifying || !verification.code.trim() ? "opacity-60" : ""
              }`}
            />
          </View>
        </KeyboardAvoidingView>
      </ReactNativeModal>

      <ReactNativeModal
        isVisible={showSuccessModal}
        style={{ margin: 20 }}
      >
        <View
          className="w-full self-center rounded-2xl bg-white px-6 py-8"
          style={{ maxWidth: 520 }}
        >
          <Image
            source={images.check}
            className="mx-auto my-5 h-[110px] w-[110px]"
            resizeMode="contain"
          />
          <Text className="text-center text-3xl font-JakartaBold">
            Verified
          </Text>
          <Text className="mt-2 text-center text-base text-gray-400 font-Jakarta">
            You have successfully verified your account.
          </Text>
          <CustomButton
            title="Browse Home"
            onPress={() => {
              setShowSuccessModal(false);
              router.replace("/(root)/(tabs)/home");
            }}
            className="mt-5"
          />
        </View>
      </ReactNativeModal>
    </SafeAreaView>
  );
};

export default SignUp;
