import { randomUUID } from "node:crypto";

import type { CardSetup, SavedCard, SavedCardList } from "@uber-clone/contracts";
import type pg from "pg";

import { type CardSnapshot, type PaymentProvider, ProviderError } from "../domain/provider.ts";
import { ensureCustomer, existingCustomer } from "./customers.ts";
import { PaymentFailure } from "./payments.ts";

const toSavedCard = (card: CardSnapshot, defaultCardId: string | null): SavedCard => ({
  id: card.id,
  brand: card.brand,
  last4: card.last4,
  expMonth: card.expMonth,
  expYear: card.expYear,
  isDefault: card.id === defaultCardId,
});

/**
 * Saved cards. Stripe holds every card; this service keeps only the
 * user → customer mapping that payments already use, and checks on each call
 * that a card belongs to the caller's customer before touching it.
 */
export function createCardService(deps: { pool: pg.Pool; provider: PaymentProvider | null; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());

  /** Provider failures are 503s: the rider retries, nothing is half-done on our side. */
  async function provider<T>(work: (provider: PaymentProvider) => Promise<T>): Promise<T> {
    if (!deps.provider) throw new PaymentFailure("provider_unavailable");
    try {
      return await work(deps.provider);
    } catch (error) {
      if (error instanceof ProviderError) throw new PaymentFailure("provider_unavailable");
      throw error;
    }
  }

  async function list(customerId: string): Promise<SavedCardList> {
    const { cards, defaultCardId } = await provider((p) => p.listCards(customerId));
    const items = cards.map((card) => toSavedCard(card, defaultCardId));
    // Default first, then newest first as Stripe returns them.
    items.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    return { items };
  }

  /** The caller's customer and the card, or card_not_found when it is not theirs (never reveals other customers' cards). */
  async function ownCard(userId: string, paymentMethodId: string) {
    const customerId = await existingCustomer(deps.pool, userId);
    if (!customerId) throw new PaymentFailure("card_not_found");
    const card = await provider((p) => p.retrieveCard(paymentMethodId));
    if (!card || card.customerId !== customerId) throw new PaymentFailure("card_not_found");
    return { customerId, card };
  }

  return {
    async list(userId: string): Promise<SavedCardList> {
      // Listing never creates a Stripe customer: no customer simply means no cards.
      const customerId = await existingCustomer(deps.pool, userId);
      return customerId ? list(customerId) : { items: [] };
    },

    async setup(userId: string): Promise<CardSetup> {
      const customerId = await provider((p) => ensureCustomer(deps.pool, p, userId, now));
      // Each tap starts its own SetupIntent; an abandoned one holds nothing and expires.
      const { clientSecret } = await provider((p) => p.createCardSetup(customerId, userId, `card-setup:${userId}:${randomUUID()}`));
      return { setupIntentClientSecret: clientSecret };
    },

    async remove(userId: string, paymentMethodId: string): Promise<SavedCardList> {
      const { customerId } = await ownCard(userId, paymentMethodId);
      await provider((p) => p.detachCard(paymentMethodId));
      return list(customerId);
    },

    async setDefault(userId: string, paymentMethodId: string): Promise<SavedCardList> {
      const { customerId } = await ownCard(userId, paymentMethodId);
      await provider((p) => p.setDefaultCard(customerId, paymentMethodId));
      return list(customerId);
    },
  };
}

export type CardService = ReturnType<typeof createCardService>;
