-- GhostPlay clan and media partner expansion
ALTER TABLE users ADD COLUMN telegram_url TEXT NOT NULL DEFAULT '';
ALTER TABLE media_partners ADD COLUMN referral_code TEXT;
ALTER TABLE media_partners ADD COLUMN level INTEGER NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX IF NOT EXISTS idx_media_partners_referral_code ON media_partners(referral_code) WHERE referral_code IS NOT NULL AND referral_code <> '';

CREATE TABLE IF NOT EXISTS media_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL,
  content_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  reward INTEGER NOT NULL DEFAULT 0,
  admin_reason TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_media_submissions_uid ON media_submissions(uid,id);

CREATE TABLE IF NOT EXISTS media_referrals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  partner_uid TEXT NOT NULL,
  referred_uid TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_media_referrals_partner ON media_referrals(partner_uid,id);

CREATE TABLE IF NOT EXISTS clan_chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  clan_id INTEGER NOT NULL,
  uid TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_clan_chat_clan_id ON clan_chat_messages(clan_id,id);

CREATE TABLE IF NOT EXISTS clan_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  clan_id INTEGER NOT NULL,
  uid TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_clan_posts_clan_id ON clan_posts(clan_id,id);
