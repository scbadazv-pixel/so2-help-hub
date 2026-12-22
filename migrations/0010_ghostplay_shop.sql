CREATE TABLE IF NOT EXISTS gp_shop_settings (
  id INTEGER PRIMARY KEY CHECK(id=1),
  payment_details TEXT NOT NULL DEFAULT '',
  payment_instructions TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO gp_shop_settings(id,payment_details,payment_instructions) VALUES(1,'','');
CREATE TABLE IF NOT EXISTS gp_shop_products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game TEXT NOT NULL CHECK(game IN ('standoff2','oxide','metro_royale')),
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_rub INTEGER NOT NULL CHECK(price_rub>0),
  stock INTEGER NOT NULL DEFAULT 0 CHECK(stock>=0),
  servers TEXT NOT NULL DEFAULT '',
  image_data TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_gp_shop_products_game_active ON gp_shop_products(game,active);
CREATE TABLE IF NOT EXISTS gp_shop_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT NOT NULL,
  product_id INTEGER,
  product_title TEXT NOT NULL,
  game TEXT NOT NULL,
  price_rub INTEGER NOT NULL,
  player_id TEXT NOT NULL,
  nickname TEXT NOT NULL DEFAULT '',
  server TEXT NOT NULL DEFAULT '',
  comment TEXT NOT NULL DEFAULT '',
  receipt_data TEXT NOT NULL,
  avatar_data TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  admin_comment TEXT NOT NULL DEFAULT '',
  request_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(uid,request_key)
);
CREATE INDEX IF NOT EXISTS idx_gp_shop_orders_uid_id ON gp_shop_orders(uid,id);
CREATE INDEX IF NOT EXISTS idx_gp_shop_orders_status_id ON gp_shop_orders(status,id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_gp_shop_pending_uid_product ON gp_shop_orders(uid,product_id) WHERE status='pending';
