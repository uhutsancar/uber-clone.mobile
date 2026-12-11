import { useAuth } from "@clerk/clerk-expo";
import { PaymentSheet, PaymentSheetError, useStripe } from "@stripe/stripe-react-native";
import { useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@uber-clone/api-client";
import * as Haptics from "expo-haptics";
import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { ActivityIndicator, Alert, View } from "react-native";

import CardBrand, { cardTitle } from "@/components/CardBrand";
import Button from "@/components/ui/Button";
import EmptyState from "@/components/ui/EmptyState";
import Icon from "@/components/ui/Icon";
import ListRow from "@/components/ui/ListRow";
import Screen from "@/components/ui/Screen";
import Section from "@/components/ui/Section";
import Skeleton from "@/components/ui/Skeleton";
import Text from "@/components/ui/Text";
import { api, queryKeys, sessionToken, useSavedCards } from "@/lib/api";
import { config } from "@/lib/config";
import { useT } from "@/lib/i18n";
import { radius, useTheme } from "@/lib/theme";
import { NEW_CARD, usePaymentChoice } from "@/store";

import type { SavedCard, SavedCardList } from "@uber-clone/contracts";

const PaymentMethods = () => {
  const { select } = useLocalSearchParams<{ select?: string }>();
  const selecting = select === "1";
  const { userId, getToken } = useAuth();
  const { initPaymentSheet, presentPaymentSheet } = useStripe();
  const queryClient = useQueryClient();
  const { c, scheme } = useTheme();
  const t = useT();
  const cards = useSavedCards();
  const { cardId: chosenId, setCardId } = usePaymentChoice();
  const [busy, setBusy] = useState<string | null>(null);

  const items = cards.data?.items ?? [];
  const selectedId = chosenId === NEW_CARD ? NEW_CARD : (items.find((card) => card.id === chosenId) ?? items.find((card) => card.isDefault) ?? items[0])?.id;
  const problemText = (error: unknown) =>
    error instanceof ApiError && error.status === null ? t.common.offline : error instanceof ApiError && error.status === 503 ? t.cards.unavailable : t.common.somethingWrong;
  const store = (list: SavedCardList) => queryClient.setQueryData(queryKeys.cards(userId ?? ""), list);

  const addCard = async () => {
    if (busy) return;
    setBusy("add");
    try {
      const token = await sessionToken(getToken);
      const { setupIntentClientSecret } = await api.createCardSetup(token);
      const init = await initPaymentSheet({
        merchantDisplayName: "Ryde",
        setupIntentClientSecret,
        returnURL: "uberclonemobile://payment-methods",
        style: scheme === "dark" ? "alwaysDark" : "alwaysLight",
        appearance: { colors: { primary: c.brand }, shapes: { borderRadius: 14 } },
        // Saved cards are Stripe card payment methods; a Link wallet would never show up in the list.
        link: { display: PaymentSheet.LinkDisplay.NEVER },
      });
      if (init.error) throw new Error(init.error.message);
      const { error } = await presentPaymentSheet();
      if (error) {
        if (error.code !== PaymentSheetError.Canceled) Alert.alert(t.cards.failed, error.message);
        return;
      }
      // Stripe attaches the card when the SetupIntent succeeds; the first card becomes the default.
      // A fresh token: time spent in the sheet can outlive the one taken before it.
      const fresh = await sessionToken(getToken);
      let list = await api.listCards(fresh);
      if (!list.items.some((card) => card.isDefault) && list.items[0]) list = await api.setDefaultCard(fresh, list.items[0].id);
      store(list);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      if (selecting && list.items[0]) {
        setCardId(list.items.find((card) => card.isDefault)?.id ?? list.items[0].id);
      }
    } catch (error) {
      Alert.alert(t.cards.failed, problemText(error));
      // The card may be saved even if a later step failed: show what Stripe holds.
      void cards.refetch();
    } finally {
      setBusy(null);
    }
  };

  const mutate = async (card: SavedCard, action: "default" | "remove") => {
    setBusy(card.id);
    try {
      const token = await sessionToken(getToken);
      store(action === "default" ? await api.setDefaultCard(token, card.id) : await api.removeCard(token, card.id));
      if (action === "remove" && chosenId === card.id) setCardId(null);
    } catch (error) {
      Alert.alert(t.cards.unavailable, problemText(error));
    } finally {
      setBusy(null);
    }
  };

  const openCard = (card: SavedCard) => {
    if (selecting) {
      setCardId(card.id);
      router.back();
      return;
    }
    Alert.alert(cardTitle(card), t.cards.expires(card.expMonth, card.expYear), [
      ...(card.isDefault ? [] : [{ text: t.cards.makeDefault, onPress: () => void mutate(card, "default") }]),
      {
        text: t.cards.remove,
        style: "destructive" as const,
        onPress: () =>
          Alert.alert(t.cards.removeTitle, t.cards.removeBody, [
            { text: t.common.cancel, style: "cancel" },
            { text: t.cards.remove, style: "destructive", onPress: () => void mutate(card, "remove") },
          ]),
      },
      { text: t.common.cancel, style: "cancel" as const },
    ]);
  };

  const trailing = (card: SavedCard) => {
    if (busy === card.id) return <ActivityIndicator size="small" color={c.inkMuted} />;
    if (selecting) return selectedId === card.id ? <Icon name="checkmark-circle" size={22} color={c.brand} /> : null;
    return card.isDefault ? (
      <View style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: radius.pill, backgroundColor: c.brandSoft }}>
        <Text variant="micro" tone="brand">
          {t.cards.default}
        </Text>
      </View>
    ) : null;
  };

  return (
    <Screen
      back
      title={selecting ? t.cards.selectTitle : t.cards.title}
      footer={
        config.apiBaseUrl ? (
          <Button title={t.cards.add} icon="add" loading={busy === "add"} onPress={addCard} variant={items.length ? "secondary" : "primary"} />
        ) : null
      }
    >
      <View style={{ flexDirection: "row", gap: 10, marginTop: 4 }}>
        <Icon name="lock-closed-outline" size={16} color={c.inkMuted} />
        <Text variant="caption" tone="muted" style={{ flex: 1 }}>
          {t.cards.body}
        </Text>
      </View>

      {cards.isLoading ? (
        <View style={{ marginTop: 24, gap: 16 }}>
          <Skeleton height={56} radius={14} />
          <Skeleton height={56} radius={14} />
        </View>
      ) : cards.isError ? (
        <EmptyState icon="cloud-offline-outline" title={t.cards.unavailable} action={{ title: t.common.retry, onPress: () => void cards.refetch() }} />
      ) : items.length === 0 && !selecting ? (
        <EmptyState icon="card-outline" title={t.cards.empty} body={t.cards.emptyBody} />
      ) : (
        <Section>
          {items.map((card, index) => (
            <ListRow
              key={card.id}
              leading={<CardBrand brand={card.brand} />}
              title={cardTitle(card)}
              subtitle={t.cards.expires(card.expMonth, card.expYear)}
              trailing={trailing(card)}
              onPress={() => openCard(card)}
              accessibilityLabel={[cardTitle(card), t.cards.expires(card.expMonth, card.expYear), card.isDefault ? t.cards.default : null].filter(Boolean).join(", ")}
              divider={index < items.length - 1 || selecting}
            />
          ))}
          {selecting ? (
            <ListRow
              leading={<CardBrand />}
              title={t.cards.payAtCheckout}
              trailing={selectedId === NEW_CARD || (!selectedId && items.length === 0) ? <Icon name="checkmark-circle" size={22} color={c.brand} /> : null}
              onPress={() => {
                setCardId(NEW_CARD);
                router.back();
              }}
            />
          ) : null}
        </Section>
      )}
    </Screen>
  );
};

export default PaymentMethods;
