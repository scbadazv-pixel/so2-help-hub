-- GhostPlay instant teammate matchmaking.
CREATE TABLE IF NOT EXISTS gp2_lft_queue (
  uid TEXT PRIMARY KEY,
  game TEXT NOT NULL CHECK(game IN ('standoff2','oxide','brawlstars','metro_royale')),
  goal TEXT NOT NULL CHECK(goal IN ('match','server','fun')),
  nickname TEXT NOT NULL,
  game_id TEXT NOT NULL DEFAULT '',
  rank TEXT NOT NULL DEFAULT '',
  mic INTEGER NOT NULL DEFAULT 0,
  contact TEXT NOT NULL,
  teammates_count INTEGER NOT NULL DEFAULT 3 CHECK(teammates_count BETWEEN 1 AND 50),
  status TEXT NOT NULL DEFAULT 'waiting' CHECK(status IN ('waiting','matching','matched','cancelled')),
  lobby_id TEXT,
  claim_token TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_gp2_lft_queue_match ON gp2_lft_queue(game,status,created_at);
CREATE TABLE IF NOT EXISTS gp2_lft_lobbies (
  id TEXT PRIMARY KEY,
  game TEXT NOT NULL CHECK(game IN ('standoff2','oxide','brawlstars','metro_royale')),
  goal TEXT NOT NULL CHECK(goal IN ('match','server','fun')),
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS gp2_lft_lobby_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lobby_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  nickname TEXT NOT NULL,
  game_id TEXT NOT NULL DEFAULT '',
  rank TEXT NOT NULL DEFAULT '',
  mic INTEGER NOT NULL DEFAULT 0,
  contact TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(lobby_id,uid)
);
CREATE INDEX IF NOT EXISTS idx_gp2_lft_lobby_members_lobby ON gp2_lft_lobby_members(lobby_id,active,id);
