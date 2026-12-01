PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS stores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  trial_ends_at TEXT NOT NULL DEFAULT (datetime('now', '+365 days')),
  subscription_expires_at TEXT,
  manually_suspended INTEGER NOT NULL DEFAULT 0 CHECK (manually_suspended IN (0,1))
);

CREATE TABLE IF NOT EXISTS store_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'manager')),
  token_hash TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  can_manage_products INTEGER NOT NULL DEFAULT 0 CHECK (can_manage_products IN (0,1)),
  can_edit_prices INTEGER NOT NULL DEFAULT 0 CHECK (can_edit_prices IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at TEXT,
  FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_store_members_store ON store_members(store_id, active);

CREATE TABLE IF NOT EXISTS products (
  barcode TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS store_products (
  store_id INTEGER NOT NULL,
  barcode TEXT NOT NULL,
  product_name TEXT NOT NULL,
  sale_price REAL NOT NULL CHECK (sale_price >= 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (store_id, barcode),
  FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE,
  FOREIGN KEY (barcode) REFERENCES products(barcode)
);
CREATE INDEX IF NOT EXISTS idx_store_products_barcode ON store_products(barcode);

CREATE TABLE IF NOT EXISTS store_customer_settings (
  store_id INTEGER PRIMARY KEY,
  scan_mode TEXT NOT NULL DEFAULT 'single'
    CHECK (scan_mode IN ('single', 'continuous')),
  result_detail TEXT NOT NULL DEFAULT 'price_only'
    CHECK (result_detail IN ('price_only', 'product_name_and_price')),
  history_enabled INTEGER NOT NULL DEFAULT 0 CHECK (history_enabled IN (0,1)),
  remember_scans INTEGER NOT NULL DEFAULT 0 CHECK (remember_scans IN (0,1)),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id INTEGER NOT NULL,
  member_id INTEGER,
  action TEXT NOT NULL,
  details TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE,
  FOREIGN KEY (member_id) REFERENCES store_members(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_log_store_created ON audit_log(store_id, created_at DESC);


CREATE TABLE IF NOT EXISTS super_admin_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_super_admin_sessions_expiry ON super_admin_sessions(expires_at);


CREATE TABLE IF NOT EXISTS platform_settings (
  setting_key TEXT PRIMARY KEY,
  setting_value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
