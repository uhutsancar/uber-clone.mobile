import { verifyWebhook } from "@clerk/backend/webhooks";
import { z } from "zod";

import type { ProfileChange } from "../domain/user.ts";

export interface VerifiedClerkEvent {
  /** svix-id: the provider's delivery-independent event id, used for inbox dedup. */
  id: string;
  type: string;
  data: unknown;
  timestamp?: number;
}

/**
 * Verifies the Svix signature and timestamp tolerance with Clerk's SDK on the
 * exact raw body. Returns null for any signature failure.
 */
export async function verifyClerkWebhook(
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
  signingSecret: string,
): Promise<VerifiedClerkEvent | null> {
  const id = headers["svix-id"];
  const timestamp = headers["svix-timestamp"];
  const signature = headers["svix-signature"];
  if (typeof id !== "string" || typeof timestamp !== "string" || typeof signature !== "string") return null;
  if (id.length > 255) return null;

  const request = new Request("http://identity.internal/v1/webhooks/clerk", {
    method: "POST",
    headers: { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": signature },
    body: rawBody,
  });
  try {
    const event = await verifyWebhook(request, { signingSecret });
    return { id, type: event.type, data: event.data, timestamp: event.timestamp };
  } catch {
    return null;
  }
}

const UserDataSchema = z.object({
  id: z.string().min(1).max(255),
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  primary_email_address_id: z.string().nullish(),
  email_addresses: z.array(z.object({ id: z.string(), email_address: z.string().max(320) })).default([]),
  banned: z.boolean().optional(),
  updated_at: z.number().int().positive(),
});

const DeletedUserSchema = z.object({ id: z.string().min(1).max(255), deleted: z.literal(true) });

/**
 * Anti-corruption mapping of the Clerk user events identity consumes. Other
 * event types return null (acknowledged and ignored). Throws on a malformed
 * user payload.
 */
export function toProfileChange(event: VerifiedClerkEvent): ProfileChange | null {
  if (event.type === "user.created" || event.type === "user.updated") {
    const data = UserDataSchema.parse(event.data);
    const email = data.email_addresses.find((address) => address.id === data.primary_email_address_id);
    const name = [data.first_name, data.last_name].filter(Boolean).join(" ").trim().slice(0, 200);
    return {
      subject: data.id,
      email: email?.email_address ?? null,
      displayName: name || null,
      state: data.banned ? "SUSPENDED" : "ACTIVE",
      sourceVersion: data.updated_at,
    };
  }
  if (event.type === "user.deleted") {
    const data = DeletedUserSchema.parse(event.data);
    return { subject: data.id, email: null, displayName: null, state: "DELETED", sourceVersion: event.timestamp ?? 0 };
  }
  return null;
}
