-- Phase 2: debounce offline transitions. An online friend first seen offline
-- gets offline_candidate_at; the offline event is emitted only if they are
-- still offline on a later poll (no false offlines from one flaky response).
ALTER TABLE presence_state ADD COLUMN offline_candidate_at INTEGER;
