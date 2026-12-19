CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(120) NOT NULL,
  phone VARCHAR(30) NOT NULL UNIQUE,
  password_hash TEXT,
  role VARCHAR(20) NOT NULL CHECK (role IN ('buyer', 'vendor', 'admin')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS shops (
  id VARCHAR(80) PRIMARY KEY,
  owner_id UUID REFERENCES users(id),
  name VARCHAR(160) NOT NULL,
  description TEXT,
  city VARCHAR(80),
  is_pro BOOLEAN NOT NULL DEFAULT FALSE,
  data JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS products (
  id VARCHAR(80) PRIMARY KEY,
  shop_id VARCHAR(80) REFERENCES shops(id),
  name VARCHAR(160) NOT NULL,
  subtitle VARCHAR(160),
  category VARCHAR(80) NOT NULL,
  price NUMERIC(12,2) NOT NULL CHECK (price >= 0),
  old_price NUMERIC(12,2),
  condition VARCHAR(30) NOT NULL,
  city VARCHAR(80),
  stock INTEGER NOT NULL DEFAULT 0,
  data JSONB NOT NULL DEFAULT '{}',
  status VARCHAR(30) NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT products_stock_nonnegative_check CHECK (stock >= 0)
);

ALTER TABLE products ADD COLUMN IF NOT EXISTS status VARCHAR(30) NOT NULL DEFAULT 'active';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM products WHERE stock IS NULL OR stock < 0) THEN
    RAISE EXCEPTION 'Invalid product stock exists; repair inventory before migration';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'products'::regclass
      AND conname = 'products_stock_nonnegative_check'
  ) THEN
    ALTER TABLE products
      ADD CONSTRAINT products_stock_nonnegative_check CHECK (stock >= 0);
  END IF;
END
$$;
ALTER TABLE products ALTER COLUMN stock SET NOT NULL;
CREATE INDEX IF NOT EXISTS idx_products_status ON products(status);

CREATE TABLE IF NOT EXISTS carts (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  items JSONB NOT NULL DEFAULT '[]',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS orders (
  id VARCHAR(40) PRIMARY KEY,
  buyer_id UUID REFERENCES users(id),
  buyer_name VARCHAR(120),
  payment_method VARCHAR(40) NOT NULL,
  delivery_mode VARCHAR(40) NOT NULL,
  address JSONB NOT NULL,
  subtotal NUMERIC(12,2) NOT NULL,
  discount NUMERIC(12,2) NOT NULL DEFAULT 0,
  shipping NUMERIC(12,2) NOT NULL DEFAULT 0,
  verification_fee NUMERIC(12,2) NOT NULL DEFAULT 0,
  total NUMERIC(12,2) NOT NULL,
  status VARCHAR(40) NOT NULL DEFAULT 'pending',
  escrow_status VARCHAR(40) NOT NULL DEFAULT 'held',
  items JSONB NOT NULL,
  data JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS collection_docs (
  collection VARCHAR(80) NOT NULL,
  id VARCHAR(120) NOT NULL,
  doc JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (collection, id)
);

CREATE TABLE IF NOT EXISTS vendor_orders (
  id VARCHAR(120) PRIMARY KEY,
  order_id VARCHAR(40) NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  vendor_id VARCHAR(80) NOT NULL,
  buyer_first_name VARCHAR(120),
  commune VARCHAR(80),
  subtotal NUMERIC(12,2) NOT NULL DEFAULT 0,
  shipping NUMERIC(12,2) NOT NULL DEFAULT 0,
  shipping_cost NUMERIC(12,2) NOT NULL DEFAULT 0,
  verification_fee NUMERIC(12,2) NOT NULL DEFAULT 0,
  discount NUMERIC(12,2) NOT NULL DEFAULT 0,
  total NUMERIC(12,2) NOT NULL DEFAULT 0,
  commission NUMERIC(12,2) NOT NULL DEFAULT 0,
  payout NUMERIC(12,2) NOT NULL DEFAULT 0,
  delivery_mode VARCHAR(40) NOT NULL,
  status VARCHAR(40) NOT NULL DEFAULT 'pending',
  escrow_status VARCHAR(40) NOT NULL DEFAULT 'held',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (order_id, vendor_id),
  UNIQUE (id, order_id)
);

CREATE TABLE IF NOT EXISTS order_items (
  id VARCHAR(180) PRIMARY KEY,
  order_id VARCHAR(40) NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  vendor_order_id VARCHAR(120) NOT NULL,
  position INTEGER NOT NULL CHECK (position > 0),
  product_id VARCHAR(80) NOT NULL,
  product_name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(12,2) NOT NULL CHECK (unit_price >= 0),
  item_option VARCHAR(80) NOT NULL DEFAULT '',
  category VARCHAR(80) NOT NULL DEFAULT '',
  verification BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (vendor_order_id, position),
  FOREIGN KEY (vendor_order_id, order_id)
    REFERENCES vendor_orders(id, order_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);
CREATE INDEX IF NOT EXISTS idx_products_shop ON products(shop_id);
CREATE INDEX IF NOT EXISTS idx_orders_buyer ON orders(buyer_id);
CREATE INDEX IF NOT EXISTS idx_shops_owner ON shops(owner_id);
CREATE INDEX IF NOT EXISTS idx_products_owner_shop ON products(shop_id);
CREATE INDEX IF NOT EXISTS idx_collection_docs_collection_id ON collection_docs(collection, id);
CREATE INDEX IF NOT EXISTS idx_vendor_orders_vendor_created ON vendor_orders(vendor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vendor_orders_order ON vendor_orders(order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_vendor_order ON order_items(vendor_order_id);

INSERT INTO vendor_orders (
  id, order_id, vendor_id, buyer_first_name, commune, subtotal, shipping, shipping_cost,
  verification_fee, discount, total, commission, payout, delivery_mode, status, escrow_status
)
SELECT cd.id, o.id, COALESCE(NULLIF(cd.doc->>'vendor', ''), 'unknown'),
       cd.doc->>'buyerFirst', cd.doc->>'commune',
       CASE WHEN cd.doc->>'sub' ~ '^-?[0-9]+([.][0-9]+)?$' THEN (cd.doc->>'sub')::numeric ELSE 0 END,
       CASE WHEN cd.doc->>'ship' ~ '^-?[0-9]+([.][0-9]+)?$' THEN (cd.doc->>'ship')::numeric ELSE 0 END,
       CASE WHEN cd.doc->>'shipCost' ~ '^-?[0-9]+([.][0-9]+)?$' THEN (cd.doc->>'shipCost')::numeric ELSE 0 END,
       CASE WHEN cd.doc->>'verFee' ~ '^-?[0-9]+([.][0-9]+)?$' THEN (cd.doc->>'verFee')::numeric ELSE 0 END,
       CASE WHEN cd.doc->>'discount' ~ '^-?[0-9]+([.][0-9]+)?$' THEN (cd.doc->>'discount')::numeric ELSE 0 END,
       CASE WHEN cd.doc->>'total' ~ '^-?[0-9]+([.][0-9]+)?$' THEN (cd.doc->>'total')::numeric ELSE 0 END,
       CASE WHEN cd.doc->>'commission' ~ '^-?[0-9]+([.][0-9]+)?$' THEN (cd.doc->>'commission')::numeric ELSE 0 END,
       CASE WHEN cd.doc->>'payout' ~ '^-?[0-9]+([.][0-9]+)?$' THEN (cd.doc->>'payout')::numeric ELSE 0 END,
       COALESCE(NULLIF(cd.doc->>'mode', ''), o.delivery_mode),
       COALESCE(NULLIF(cd.doc->>'status', ''), 'pending'),
       COALESCE(NULLIF(cd.doc->>'escrow', ''), NULLIF(cd.doc->>'escrow_status', ''), 'none')
FROM collection_docs cd
JOIN orders o ON o.id = cd.doc->>'orderId'
WHERE cd.collection = 'sales'
ON CONFLICT (id) DO NOTHING;

UPDATE orders o
SET status = order_summary.status,
    escrow_status = order_summary.escrow_status,
    updated_at = NOW()
FROM (
  SELECT order_id,
         CASE
           WHEN COUNT(DISTINCT status)=1 THEN MIN(status)
           WHEN BOOL_AND(status IN ('cancelled', 'refunded', 'delivered', 'released'))
             THEN 'partially_completed'
           WHEN BOOL_OR(status='dispute') THEN 'dispute'
           WHEN BOOL_OR(status IN ('shipped', 'delivered', 'released'))
             THEN 'partially_shipped'
           WHEN BOOL_OR(status IN ('cancelled', 'refunded'))
             THEN 'partially_completed'
           WHEN BOOL_OR(status IN ('paid', 'preparing')) THEN 'processing'
           ELSE 'pending'
         END AS status,
         CASE
           WHEN COUNT(DISTINCT escrow_status)=1 THEN MIN(escrow_status)
           WHEN BOOL_OR(escrow_status='frozen') THEN 'frozen'
           ELSE 'partial'
         END AS escrow_status
  FROM vendor_orders
  GROUP BY order_id
) AS order_summary
WHERE o.id = order_summary.order_id
  AND (o.status IS DISTINCT FROM order_summary.status
    OR o.escrow_status IS DISTINCT FROM order_summary.escrow_status);

INSERT INTO order_items (
  id, order_id, vendor_order_id, position, product_id, product_name, quantity,
  unit_price, item_option, category, verification
)
SELECT cd.id || ':' || item.ordinality::text, vo.order_id, vo.id, item.ordinality::integer,
       item.value->>'id', COALESCE(item.value->>'name', item.value->>'id'),
       (item.value->>'q')::integer,
       CASE
         WHEN item.value->>'price' ~ '^-?[0-9]+([.][0-9]+)?$'
           THEN GREATEST((item.value->>'price')::numeric, 0)
         ELSE 0
       END,
       COALESCE(item.value->>'opt', ''),
       COALESCE(item.value->>'cat', ''),
       item.value->>'ver' = 'true'
FROM collection_docs cd
JOIN vendor_orders vo ON vo.id = cd.id
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(cd.doc->'items') = 'array' THEN cd.doc->'items' ELSE '[]'::jsonb END
) WITH ORDINALITY AS item(value, ordinality)
WHERE cd.collection = 'sales'
  AND item.value->>'id' IS NOT NULL
  AND (item.value->>'q') ~ '^[1-9][0-9]{0,9}$'
  AND (item.value->>'q')::numeric <= 2147483647
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS stock_reservations (
  sale_id VARCHAR(120) NOT NULL,
  product_id VARCHAR(80) NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  status VARCHAR(20) NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'released', 'expired', 'consumed')),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (sale_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_stock_reservations_active_product
  ON stock_reservations(product_id, expires_at)
  WHERE status = 'active';

-- Revocation des sessions / tokens
CREATE TABLE IF NOT EXISTS revoked_tokens (
  jti VARCHAR(255) PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  reason VARCHAR(40) NOT NULL DEFAULT 'logout',
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_revoked_tokens_user ON revoked_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expires ON revoked_tokens(expires_at);

-- Refresh tokens (rotation, usage unique)
CREATE TABLE IF NOT EXISTS refresh_tokens (
  jti VARCHAR(255) PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user ON refresh_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires ON refresh_tokens(expires_at);

-- Journal d'audit des actions sensibles
CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action VARCHAR(80) NOT NULL,
  resource VARCHAR(80),
  resource_id VARCHAR(120),
  ip INET,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action);
