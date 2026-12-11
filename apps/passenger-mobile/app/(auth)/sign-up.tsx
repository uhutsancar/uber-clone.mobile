import { useAuth, useSignUp } from "@clerk/clerk-expo";
import * as Haptics from "expo-haptics";
import { Link, router } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { type TextInputInstance, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";

import AuthShell from "@/components/AuthShell";
import OAuth from "@/components/OAuth";
import Button from "@/components/ui/Button";
import OtpInput from "@/components/ui/OtpInput";
import Text from "@/components/ui/Text";
import TextField from "@/components/ui/TextField";
import { clerkMessage, EMAIL_PATTERN, logUnexpectedAuthError } from "@/lib/auth";
import { useT } from "@/lib/i18n";

const RESEND_AFTER_S = 30;

const splitName = (full: string) => {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return {};
  if (parts.length === 1) return { firstName: parts[0] };
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1] };
};

const SignUp = () => {
  const { isLoaded, signUp, setActive } = useSignUp();
  const { isSignedIn } = useAuth();
  const t = useT();
  const emailRef = useRef<TextInputInstance>(null);
  const passwordRef = useRef<TextInputInstance>(null);

  const [step, setStep] = useState<"details" | "verify">("details");
  const [form, setForm] = useState({ name: "", email: "", password: "" });
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [resendIn, setResendIn] = useState(0);

  useEffect(() => {
    if (resendIn <= 0) return;
    const timer = setTimeout(() => setResendIn((s) => s - 1), 1000);
    return () => clearTimeout(timer);
  }, [resendIn]);

  const emailValid = EMAIL_PATTERN.test(form.email.trim());
  const passwordValid = form.password.length >= 8;
  const errors = {
    name: submitted && !form.name.trim() ? t.auth.required : null,
    email: submitted && !emailValid ? t.auth.emailInvalid : null,
    password: submitted && !passwordValid ? t.auth.passwordWeak : null,
  };

  const createAccount = async () => {
    if (isSignedIn) {
      router.replace("/(root)/(tabs)/home");
      return;
    }
    setSubmitted(true);
    setFormError(null);
    if (!isLoaded || busy || !form.name.trim() || !emailValid || !passwordValid) return;

    setBusy(true);
    try {
      const account = { emailAddress: form.email.trim(), password: form.password };
      try {
        await signUp.create({ ...account, ...splitName(form.name) });
      } catch (error: any) {
        // Instances without name fields reject them; the account itself does not need them.
        if (error?.errors?.[0]?.code !== "form_param_unknown") throw error;
        await signUp.create(account);
      }
      await signUp.prepareEmailAddressVerification({ strategy: "email_code" });
      setCode("");
      setCodeError(null);
      setResendIn(RESEND_AFTER_S);
      setStep("verify");
    } catch (error) {
      logUnexpectedAuthError("Sign up error", error);
      setFormError(clerkMessage(error, t.common.somethingWrong));
    } finally {
      setBusy(false);
    }
  };

  const verify = async (value = code) => {
    if (!isLoaded || busy || value.length < 6) return;
    setBusy(true);
    setCodeError(null);
    try {
      const result = await signUp.attemptEmailAddressVerification({ code: value });
      if (result.status !== "complete") {
        setCodeError(t.auth.verifyFailed);
        return;
      }
      // Clerk is the identity source; the identity service projects the user from Clerk's signed webhook.
      await setActive({ session: result.createdSessionId });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      router.replace("/(root)/(tabs)/home");
    } catch (error) {
      logUnexpectedAuthError("Verification error", error);
      setCodeError(clerkMessage(error, t.auth.verifyFailed));
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setBusy(false);
    }
  };

  const resend = async () => {
    if (!isLoaded || resendIn > 0) return;
    try {
      await signUp.prepareEmailAddressVerification({ strategy: "email_code" });
      setResendIn(RESEND_AFTER_S);
      setCodeError(null);
    } catch (error) {
      logUnexpectedAuthError("Resend code error", error);
      setCodeError(clerkMessage(error, t.common.somethingWrong));
    }
  };

  if (step === "verify") {
    return (
      <AuthShell title={t.auth.verifyTitle} body={t.auth.verifyBody(form.email.trim())} onBack={() => setStep("details")}>
        <Animated.View entering={FadeIn.duration(220)} exiting={FadeOut.duration(120)}>
          <OtpInput label={t.auth.code} value={code} onChangeText={setCode} onComplete={(value) => void verify(value)} error={!!codeError} />
          {codeError ? (
            <Text variant="callout" tone="danger" accessibilityLiveRegion="polite" style={{ marginTop: 12 }}>
              {codeError}
            </Text>
          ) : null}
          <Button
            title={busy ? t.auth.verifying : t.auth.verify}
            onPress={() => void verify()}
            loading={busy}
            disabled={code.length < 6}
            style={{ marginTop: 24 }}
          />
          <Button
            title={resendIn > 0 ? t.auth.resendIn(resendIn) : t.auth.resend}
            variant="ghost"
            disabled={resendIn > 0}
            onPress={resend}
            style={{ marginTop: 8 }}
          />
          <Button title={t.auth.changeEmail} variant="ghost" onPress={() => setStep("details")} />
        </Animated.View>
      </AuthShell>
    );
  }

  return (
    <AuthShell title={t.auth.signUpTitle} body={t.auth.signUpBody}>
      <View style={{ gap: 18 }}>
        <TextField
          label={t.auth.name}
          placeholder={t.auth.namePlaceholder}
          icon="person-outline"
          autoComplete="name"
          textContentType="name"
          autoCapitalize="words"
          returnKeyType="next"
          submitBehavior="submit"
          onSubmitEditing={() => emailRef.current?.focus()}
          value={form.name}
          onChangeText={(name) => setForm((current) => ({ ...current, name }))}
          error={errors.name}
        />
        <TextField
          ref={emailRef}
          label={t.auth.email}
          placeholder={t.auth.emailPlaceholder}
          icon="mail-outline"
          keyboardType="email-address"
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="email"
          textContentType="emailAddress"
          returnKeyType="next"
          submitBehavior="submit"
          onSubmitEditing={() => passwordRef.current?.focus()}
          value={form.email}
          onChangeText={(email) => setForm((current) => ({ ...current, email }))}
          error={errors.email}
        />
        <TextField
          ref={passwordRef}
          label={t.auth.password}
          placeholder={t.auth.passwordPlaceholder}
          icon="lock-closed-outline"
          password
          showPasswordLabel={t.auth.showPassword}
          hidePasswordLabel={t.auth.hidePassword}
          autoCapitalize="none"
          autoComplete="new-password"
          textContentType="newPassword"
          returnKeyType="go"
          onSubmitEditing={createAccount}
          value={form.password}
          onChangeText={(password) => setForm((current) => ({ ...current, password }))}
          error={errors.password}
          hint={form.password ? (passwordValid ? t.auth.passwordOk : t.auth.passwordWeak) : null}
        />
      </View>

      {formError ? (
        <Text variant="callout" tone="danger" accessibilityLiveRegion="polite" style={{ marginTop: 16 }}>
          {formError}
        </Text>
      ) : null}

      <Button
        title={busy ? t.auth.signingUp : t.auth.signUp}
        onPress={createAccount}
        loading={busy}
        disabled={!isLoaded}
        haptic
        style={{ marginTop: 24 }}
      />

      <OAuth />

      <View style={{ flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 6, marginTop: 28, flexWrap: "wrap" }}>
        <Text variant="callout" tone="muted">
          {t.auth.haveAccount}
        </Text>
        <Link href="/(auth)/sign-in" replace accessibilityRole="link" style={{ paddingVertical: 12 }}>
          <Text variant="label" tone="brand">
            {t.auth.toSignIn}
          </Text>
        </Link>
      </View>
    </AuthShell>
  );
};

export default SignUp;
