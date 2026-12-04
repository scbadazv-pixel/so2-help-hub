-- GhostPlay social features
ALTER TABLE clans ADD COLUMN image_url TEXT;
CREATE TABLE IF NOT EXISTS group_chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT,room TEXT NOT NULL CHECK(room IN ('general','team','offtopic')),uid TEXT NOT NULL,content TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS idx_group_chat_room_id ON group_chat_messages(room,id);
CREATE TABLE IF NOT EXISTS notifications (id INTEGER PRIMARY KEY AUTOINCREMENT,uid TEXT NOT NULL,title TEXT NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,read_at TEXT);
CREATE INDEX IF NOT EXISTS idx_notifications_uid_id ON notifications(uid,id);
