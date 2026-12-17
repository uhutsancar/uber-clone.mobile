import { IDENTITY_TOPIC } from "@uber-clone/contracts";
import { appendOutboxEvent, withTransaction } from "@uber-clone/db";
import type pg from "pg";

import { userEvent, type ProfileChange, type User } from "../domain/user.ts";
import * as users from "../infrastructure/user-repository.ts";

const PRODUCER = "identity-service";

export type WebhookOutcome = "applied" | "stale" | "ignored" | "duplicate";

/** State change and its event commit together (transactional outbox). */
async function emit(client: pg.ClientBase, user: User, correlationId: string, causationId: string | null) {
  const { eventType, payload } = userEvent(user);
  await appendOutboxEvent(client, "identity", {
    eventType,
    aggregateType: "user",
    aggregateId: user.id,
    aggregateVersion: user.version,
    topic: IDENTITY_TOPIC,
    partitionKey: user.id,
    producer: PRODUCER,
    correlationId,
    causationId,
    payload,
  });
}

export function createUserService(pool: pg.Pool) {
  return {
    /**
     * Maps a verified Clerk subject to the local user, creating it on first
     * sight. The unique subject makes concurrent first requests converge on one
     * row; an existing (also deleted) row is never changed here.
     */
    async resolve(subject: string, requestId: string): Promise<{ userId: string; state: User["state"] }> {
      return withTransaction(pool, async (client) => {
        const created = await users.insertProvisionedUser(client, subject);
        if (created) await emit(client, created, requestId, null);
        const user = created ?? (await users.findBySubject(client, subject));
        if (!user) throw new Error("user row missing after insert conflict");
        return { userId: user.id, state: user.state };
      });
    },

    async profile(userId: string): Promise<User | null> {
      return users.findById(pool, userId);
    },

    /**
     * Inbox pattern for a verified Clerk delivery: the inbox row, the user change
     * and the outbox event share one transaction, so a redelivery after a crash
     * either finds nothing committed or is recognised as a duplicate.
     */
    async applyWebhook(
      eventId: string,
      eventType: string,
      change: ProfileChange | null,
      requestId: string,
    ): Promise<WebhookOutcome> {
      return withTransaction(pool, async (client) => {
        // Only what dedup and audit need: no e-mail or name in the inbox.
        const summary = change ? { subject: change.subject, sourceVersion: change.sourceVersion } : {};
        if (!(await users.recordWebhook(client, eventId, eventType, summary))) return "duplicate";
        let outcome: WebhookOutcome = "ignored";
        if (change) {
          const user = await users.applyChange(client, change);
          if (user) await emit(client, user, requestId, eventId);
          outcome = user ? "applied" : "stale";
        }
        await users.markWebhookProcessed(client, eventId);
        return outcome;
      });
    },
  };
}

export type UserService = ReturnType<typeof createUserService>;
