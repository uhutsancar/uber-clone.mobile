import { useAuth, useSignIn } from "@clerk/clerk-expo";
import { Link, router } from "expo-router";
import { useRef, useState } from "react";
import { type TextInputInstance, View } from "react-native";

import AuthShell from "@/components/AuthShell";
import OAuth from "@/components/OAuth";
import Button from "@/components/ui/Button";
import Text from "@/components/ui/Text";
import TextField from "@/components/ui/TextField";
import { clerkMessage, EMAIL_PATTERN, logUnexpectedAuthError } from "@/lib/auth";
import { useT } from "@/lib/i18n";

const SignIn = () => {
  const { signIn, setActive, isLoaded } = useSignIn();
  const { isSignedIn } = useAuth();
  const t = useT();
  const passwordRef = useRef<TextInputInstance>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const emailError = submitted && !EMAIL_PATTERN.test(email.trim()) ? t.auth.emailInvalid : null;
  const passwordError = submitted && !password ? t.auth.required : null;

  const onSignIn = async () => {
    if (isSignedIn) {
      router.replace("/(root)/(tabs)/home");
      return;
    }
    setSubmitted(true);
    setFormError(null);
    if (!isLoaded || isSubmitting || !EMAIL_PATTERN.test(email.trim()) || !password) return;

    setIsSubmitting(true);
    try {
      const attempt = await signIn.create({ identifier: email.trim(), password });
      if (attempt.status === "complete") {
        await setActive({ session: attempt.createdSessionId });
        router.replace("/(root)/(tabs)/home");
      } else {
        setFormError(t.auth.signInFailed);
      }
    } catch (error) {
      logUnexpectedAuthError("Sign in error", error);
      setFormError(clerkMessage(error, t.auth.signInFailed));
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <AuthShell title={t.auth.signInTitle} body={t.auth.signInBody}>
      <View style={{ gap: 18 }}>
        <TextField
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
          value={email}
          onChangeText={setEmail}
          error={emailError}
        />
        <TextField
          ref={passwordRef}
          label={t.auth.password}
          placeholder={t.auth.password}
          icon="lock-closed-outline"
          password
          showPasswordLabel={t.auth.showPassword}
          hidePasswordLabel={t.auth.hidePassword}
          autoCapitalize="none"
          autoComplete="current-password"
          textContentType="password"
          returnKeyType="go"
          onSubmitEditing={onSignIn}
          value={password}
          onChangeText={setPassword}
          error={passwordError}
        />
      </View>

      {formError ? (
        <Text variant="callout" tone="danger" accessibilityLiveRegion="polite" style={{ marginTop: 16 }}>
          {formError}
        </Text>
      ) : null}

      <Button
        title={isSubmitting ? t.auth.signingIn : t.auth.signIn}
        onPress={onSignIn}
        loading={isSubmitting}
        disabled={!isLoaded}
        haptic
        style={{ marginTop: 24 }}
      />

      <OAuth />

      <View style={{ flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 6, marginTop: 28, flexWrap: "wrap" }}>
        <Text variant="callout" tone="muted">
          {t.auth.noAccount}
        </Text>
        <Link href="/(auth)/sign-up" replace accessibilityRole="link" style={{ paddingVertical: 12 }}>
          <Text variant="label" tone="brand">
            {t.auth.toSignUp}
          </Text>
        </Link>
      </View>
    </AuthShell>
  );
};

export default SignIn;
