import { useUser } from "@clerk/clerk-expo";
import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { useRef, useState } from "react";
import { type TextInputInstance, View } from "react-native";

import Button from "@/components/ui/Button";
import Screen from "@/components/ui/Screen";
import Text from "@/components/ui/Text";
import TextField from "@/components/ui/TextField";
import { clerkMessage, logUnexpectedAuthError } from "@/lib/auth";
import { useT } from "@/lib/i18n";

/** Name editing through Clerk, the identity source; the identity service follows via Clerk's webhook. */
const EditProfile = () => {
  const { user } = useUser();
  const t = useT();
  const lastRef = useRef<TextInputInstance>(null);
  const [firstName, setFirstName] = useState(user?.firstName ?? "");
  const [lastName, setLastName] = useState(user?.lastName ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const changed = firstName.trim() !== (user?.firstName ?? "") || lastName.trim() !== (user?.lastName ?? "");

  const save = async () => {
    if (!user || saving || !changed) return;
    setSaving(true);
    setError(null);
    try {
      await user.update({ firstName: firstName.trim(), lastName: lastName.trim() });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      router.back();
    } catch (failure) {
      logUnexpectedAuthError("Profile update error", failure);
      setError(clerkMessage(failure, t.account.nameFailed));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Screen
      back
      title={t.account.edit}
      footer={<Button title={t.common.save} onPress={save} loading={saving} disabled={!changed} haptic />}
    >
      <View style={{ gap: 18, marginTop: 12 }}>
        <TextField
          label={t.account.firstName}
          value={firstName}
          onChangeText={setFirstName}
          autoComplete="given-name"
          textContentType="givenName"
          autoCapitalize="words"
          returnKeyType="next"
          submitBehavior="submit"
          onSubmitEditing={() => lastRef.current?.focus()}
        />
        <TextField
          ref={lastRef}
          label={t.account.lastName}
          value={lastName}
          onChangeText={setLastName}
          autoComplete="family-name"
          textContentType="familyName"
          autoCapitalize="words"
          returnKeyType="done"
          onSubmitEditing={save}
        />
        {error ? (
          <Text variant="callout" tone="danger" accessibilityLiveRegion="polite">
            {error}
          </Text>
        ) : null}
      </View>
    </Screen>
  );
};

export default EditProfile;
