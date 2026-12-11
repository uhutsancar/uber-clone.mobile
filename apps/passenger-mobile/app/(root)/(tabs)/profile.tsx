import { useAuth, useUser } from "@clerk/clerk-expo";
import Constants from "expo-constants";
import { router } from "expo-router";
import { Alert, View } from "react-native";

import { cardTitle } from "@/components/CardBrand";
import Avatar from "@/components/ui/Avatar";
import Button from "@/components/ui/Button";
import ListRow from "@/components/ui/ListRow";
import Screen from "@/components/ui/Screen";
import Section from "@/components/ui/Section";
import Segmented from "@/components/ui/Segmented";
import Text from "@/components/ui/Text";
import { queryClient, useSavedCards } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { usePreferences } from "@/store/preferences";

const Account = () => {
  const { user } = useUser();
  const { signOut } = useAuth();
  const t = useT();
  const cards = useSavedCards();
  const { language, setLanguage, theme, setTheme } = usePreferences();

  const name = user?.fullName || [user?.firstName, user?.lastName].filter(Boolean).join(" ") || null;
  const email = user?.primaryEmailAddress?.emailAddress ?? null;
  const items = cards.data?.items ?? [];
  const defaultCard = items.find((card) => card.isDefault) ?? items[0];

  const confirmSignOut = () =>
    Alert.alert(t.account.signOutTitle, undefined, [
      { text: t.common.cancel, style: "cancel" },
      {
        text: t.account.signOut,
        style: "destructive",
        onPress: async () => {
          await signOut();
          // Nothing of this account stays in memory (the socket closes with the session).
          queryClient.clear();
          router.replace("/(auth)/welcome");
        },
      },
    ]);

  return (
    <Screen>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 16, paddingTop: 20 }}>
        <Avatar name={name} email={email} size={64} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text variant="title" numberOfLines={1} accessibilityRole="header">
            {name ?? t.account.title}
          </Text>
          {email ? (
            <Text variant="callout" tone="muted" numberOfLines={1}>
              {email}
            </Text>
          ) : null}
        </View>
      </View>
      <Button title={t.account.edit} variant="secondary" size="md" icon="create-outline" onPress={() => router.push("/(root)/edit-profile")} style={{ marginTop: 18 }} />

      <Section title={t.account.payment}>
        <ListRow
          icon="card-outline"
          title={t.account.paymentMethods}
          subtitle={cards.isLoading ? null : defaultCard ? `${cardTitle(defaultCard)} · ${t.account.cards(items.length)}` : t.account.noCards}
          chevron
          onPress={() => router.push("/(root)/payment-methods")}
        />
      </Section>

      <Section title={t.account.preferences}>
        <View style={{ padding: 16, gap: 10 }}>
          <Text variant="bodyStrong">{t.account.language}</Text>
          <Segmented
            accessibilityLabel={t.account.language}
            value={language}
            onChange={setLanguage}
            options={[
              { value: "tr", label: "Türkçe" },
              { value: "en", label: "English" },
            ]}
          />
          <Text variant="bodyStrong" style={{ marginTop: 10 }}>
            {t.account.appearance}
          </Text>
          <Segmented
            accessibilityLabel={t.account.appearance}
            value={theme}
            onChange={setTheme}
            options={[
              { value: "system", label: t.account.system },
              { value: "light", label: t.account.light },
              { value: "dark", label: t.account.dark },
            ]}
          />
        </View>
      </Section>

      <Section title={t.account.details}>
        <ListRow icon="mail-outline" title={t.account.email} subtitle={email ?? t.common.notSet} divider />
        <ListRow icon="call-outline" title={t.account.phone} subtitle={user?.primaryPhoneNumber?.phoneNumber ?? t.common.notSet} />
      </Section>

      <Section>
        <ListRow icon="log-out-outline" title={t.account.signOut} tone="danger" onPress={confirmSignOut} />
      </Section>

      <Text variant="caption" tone="subtle" align="center" style={{ marginTop: 24 }}>
        {t.account.version(Constants.expoConfig?.version ?? "1.0.0")}
      </Text>
    </Screen>
  );
};

export default Account;
