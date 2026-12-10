-- Fleet's projection of identity.user.events.v1 (docs/spec/03 §9.2 gap handling):
-- the last identity user version applied to each driver. A late or replayed event
-- with a version at or below it is dropped instead of undoing a newer state.
ALTER TABLE fleet.drivers
  ADD COLUMN identity_user_version bigint NOT NULL DEFAULT 0 CHECK (identity_user_version >= 0);
