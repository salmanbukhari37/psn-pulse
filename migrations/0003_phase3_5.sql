-- Phase 3-5: game-update sources remember when they were added, so a feed's
-- older posts are never announced (works even when two accounts share a feed).
ALTER TABLE game_update_sources ADD COLUMN added_at INTEGER NOT NULL DEFAULT 0;
-- Wishlist price checks rotate through items oldest-checked first.
ALTER TABLE wishlist_items ADD COLUMN checked_at INTEGER NOT NULL DEFAULT 0;
