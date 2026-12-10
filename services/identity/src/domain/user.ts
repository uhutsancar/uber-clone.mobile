export type UserState = "ACTIVE" | "SUSPENDED" | "DELETED";

export interface User {
  id: string;
  email: string | null;
  displayName: string | null;
  state: UserState;
  version: number;
}

/**
 * A profile change projected from Clerk, the identity source of truth.
 *
 * `sourceVersion` is the Clerk event time in ms and is stored as
 * identity.users.version: a webhook delivered late never overwrites a newer
 * one. Version 0 means the row was provisioned from a verified session token
 * only. DELETED is terminal: no later event or sign-in brings the user back.
 */
export interface ProfileChange {
  subject: string;
  email: string | null;
  displayName: string | null;
  state: UserState;
  sourceVersion: number;
}

/** Consumers only need the id and state: no e-mail or name goes on the bus. */
export function userEvent(user: User) {
  return {
    eventType: user.state === "ACTIVE" ? "UserSynced" : "UserDisabled",
    payload: { userId: user.id, state: user.state },
  };
}
