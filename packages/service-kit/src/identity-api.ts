import { z } from "zod";

/** Private contract of POST /internal/v1/users/resolve (gateway -> identity). Not part of the public API. */
export const ResolvedUserSchema = z.object({
  userId: z.uuid(),
  state: z.enum(["ACTIVE", "SUSPENDED", "DELETED"]),
});

export type ResolvedUser = z.infer<typeof ResolvedUserSchema>;
