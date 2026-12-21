-- GhostPlay platform v2 tables. Existing users, sessions, balances and transactions are preserved.
CREATE TABLE IF NOT EXISTS gp2_lft (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL UNIQUE,
  game TEXT NOT NULL CHECK(game IN ('standoff2','oxide','brawlstars','metro_royale')),
  goal TEXT NOT NULL CHECK(goal IN ('match','server','fun')),
  rank TEXT NOT NULL DEFAULT '',
  mic INTEGER NOT NULL DEFAULT 0,
  contact TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS gp2_lft_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id INTEGER NOT NULL,
  reporter_uid TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(profile_id, reporter_uid)
);
CREATE TABLE IF NOT EXISTS gp2_media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL,
  platform TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,
  comment TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  reward INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT
);
CREATE TABLE IF NOT EXISTS gp2_bp_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  game TEXT NOT NULL DEFAULT 'all',
  reward INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS gp2_bp_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  uid TEXT NOT NULL,
  proof TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT,
  UNIQUE(task_id, uid)
);
CREATE TABLE IF NOT EXISTS gp2_tournaments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  game TEXT NOT NULL CHECK(game IN ('standoff2','oxide','brawlstars','metro_royale')),
  mode TEXT NOT NULL,
  prize TEXT NOT NULL DEFAULT '',
  rules TEXT NOT NULL DEFAULT '',
  slots INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS gp2_tournament_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id INTEGER NOT NULL,
  uid TEXT NOT NULL,
  proof TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT,
  UNIQUE(tournament_id, uid)
);
CREATE INDEX IF NOT EXISTS idx_gp2_lft_game_goal ON gp2_lft(game, goal, active);
CREATE INDEX IF NOT EXISTS idx_gp2_media_uid ON gp2_media(uid, id DESC);
CREATE INDEX IF NOT EXISTS idx_gp2_bp_tasks_active ON gp2_bp_tasks(active, id DESC);
CREATE INDEX IF NOT EXISTS idx_gp2_bp_submissions_uid ON gp2_bp_submissions(uid, id DESC);
CREATE INDEX IF NOT EXISTS idx_gp2_tournaments_game_status ON gp2_tournaments(game, status, id DESC);
CREATE INDEX IF NOT EXISTS idx_gp2_tournament_entries_tournament ON gp2_tournament_entries(tournament_id, status);
