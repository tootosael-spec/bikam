PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS stores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS products (
  barcode TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS store_products (
  store_id INTEGER NOT NULL,
  barcode TEXT NOT NULL,
  sale_price REAL NOT NULL CHECK (sale_price >= 0),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (store_id, barcode),
  FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE,
  FOREIGN KEY (barcode) REFERENCES products(barcode)
);

CREATE INDEX IF NOT EXISTS idx_store_products_barcode ON store_products(barcode);

-- Per-store customer experience controls. Defaults keep the first release simple
-- and privacy-preserving; these values are configuration, not customer tracking.
CREATE TABLE IF NOT EXISTS store_customer_settings (
  store_id INTEGER PRIMARY KEY,
  scan_mode TEXT NOT NULL DEFAULT 'single'
    CHECK (scan_mode IN ('single', 'continuous')),
  result_detail TEXT NOT NULL DEFAULT 'price_only'
    CHECK (result_detail IN ('price_only', 'product_name_and_price')),
  history_enabled INTEGER NOT NULL DEFAULT 0
    CHECK (history_enabled IN (0,1)),
  remember_scans INTEGER NOT NULL DEFAULT 0
    CHECK (remember_scans IN (0,1)),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (store_id) REFERENCES stores(id) ON DELETE CASCADE
);
