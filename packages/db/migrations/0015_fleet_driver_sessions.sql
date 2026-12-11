-- Faz 5: server-issued online sessions. Every offline -> online transition opens a new
-- session (random id, generation + 1); GPS of any other session is refused by location.
-- The last session id stays after going offline so a trip in progress can finish.
ALTER TABLE fleet.drivers
  ADD COLUMN session_id         uuid,
  ADD COLUMN session_generation bigint NOT NULL DEFAULT 0 CHECK (session_generation >= 0),
  ADD CONSTRAINT drivers_session_complete CHECK ((session_id IS NULL) = (session_generation = 0));
