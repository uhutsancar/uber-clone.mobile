import assert from "node:assert/strict";
import { test } from "node:test";

import { toProfileChange } from "../src/infrastructure/clerk-webhook.ts";

const user = {
  id: "user_1",
  first_name: "Ada",
  last_name: "Lovelace",
  primary_email_address_id: "idn_2",
  email_addresses: [
    { id: "idn_1", email_address: "old@example.test" },
    { id: "idn_2", email_address: "ada@example.test" },
  ],
  updated_at: 1_765_000_000_000,
  // Fields identity does not take (and must not store) are ignored.
  phone_numbers: [{ phone_number: "+900000000000" }],
  private_metadata: { role: "ADMIN" },
};

test("created/updated map the primary e-mail, name and Clerk version", () => {
  assert.deepEqual(toProfileChange({ id: "msg_1", type: "user.updated", data: user }), {
    subject: "user_1",
    email: "ada@example.test",
    displayName: "Ada Lovelace",
    state: "ACTIVE",
    sourceVersion: 1_765_000_000_000,
  });
});

test("a banned user is suspended; metadata cannot grant roles", () => {
  const change = toProfileChange({ id: "msg_2", type: "user.updated", data: { ...user, banned: true } });
  assert.equal(change?.state, "SUSPENDED");
  assert.equal(Object.hasOwn(change!, "role"), false);
});

test("deletion erases profile fields; unrelated events are ignored; bad payloads throw", () => {
  assert.deepEqual(
    toProfileChange({ id: "msg_3", type: "user.deleted", data: { id: "user_1", deleted: true }, timestamp: 5 }),
    { subject: "user_1", email: null, displayName: null, state: "DELETED", sourceVersion: 5 },
  );
  assert.equal(toProfileChange({ id: "msg_4", type: "session.created", data: {} }), null);
  assert.throws(() => toProfileChange({ id: "msg_5", type: "user.created", data: { id: "" } }));
});
