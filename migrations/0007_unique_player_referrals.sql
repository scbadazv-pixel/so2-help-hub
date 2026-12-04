CREATE UNIQUE INDEX IF NOT EXISTS idx_invites_uid_unique ON invites(uid);
CREATE INDEX IF NOT EXISTS idx_invite_uses_code ON invite_uses(code);
