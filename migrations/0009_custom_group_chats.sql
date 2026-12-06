CREATE TABLE IF NOT EXISTS custom_chats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_uid TEXT NOT NULL,
  name TEXT NOT NULL,
  avatar_data TEXT NOT NULL DEFAULT '',
  invite_token TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS custom_chat_members (
  chat_id INTEGER NOT NULL,
  uid TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (chat_id, uid),
  FOREIGN KEY (chat_id) REFERENCES custom_chats(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS custom_chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  uid TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (chat_id) REFERENCES custom_chats(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_custom_chat_messages_chat_id
ON custom_chat_messages(chat_id, id);

CREATE INDEX IF NOT EXISTS idx_custom_chat_members_uid
ON custom_chat_members(uid);