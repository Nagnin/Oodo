ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_provider VARCHAR(40);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_reference VARCHAR(120);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version VARCHAR(120) PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS sales (
  id VARCHAR(120) PRIMARY KEY,
  order_id VARCHAR(40) NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  buyer_id UUID NOT NULL REFERENCES users(id),
  buyer_name VARCHAR(120) NOT NULL,
  vendor_id VARCHAR(80) NOT NULL,
  vendor_name VARCHAR(160) NOT NULL,
  category VARCHAR(80) NOT NULL,
  items JSONB NOT NULL CHECK (jsonb_typeof(items) = 'array'),
  subtotal NUMERIC(12,2) NOT NULL CHECK (subtotal >= 0),
  shipping_fee NUMERIC(12,2) NOT NULL CHECK (shipping_fee >= 0),
  shipping_cost NUMERIC(12,2) NOT NULL CHECK (shipping_cost >= 0),
  verification_fee NUMERIC(12,2) NOT NULL CHECK (verification_fee >= 0),
  discount NUMERIC(12,2) NOT NULL CHECK (discount >= 0),
  total NUMERIC(12,2) NOT NULL CHECK (total >= 0),
  commission_rate NUMERIC(7,6) NOT NULL CHECK (commission_rate BETWEEN 0 AND 1),
  commission_amount NUMERIC(12,2) NOT NULL CHECK (commission_amount >= 0),
  payout_amount NUMERIC(12,2) NOT NULL CHECK (payout_amount >= 0),
  payment_method VARCHAR(40) NOT NULL,
  delivery_mode VARCHAR(40) NOT NULL,
  commune VARCHAR(80) NOT NULL,
  status VARCHAR(40) NOT NULL CHECK (status IN ('pending','paid','preparing','shipped','delivered','cancelled','dispute','refunded')),
  escrow_status VARCHAR(40) NOT NULL CHECK (escrow_status IN ('held','cod','none','frozen','released','refunded')),
  history JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(history) = 'array'),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sales_order ON sales(order_id);
CREATE INDEX IF NOT EXISTS idx_sales_buyer_created ON sales(buyer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_vendor_created ON sales(vendor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_status ON sales(status);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id VARCHAR(180) PRIMARY KEY,
  sale_id VARCHAR(120) REFERENCES sales(id) ON DELETE CASCADE,
  order_id VARCHAR(40) REFERENCES orders(id) ON DELETE SET NULL,
  vendor_id VARCHAR(80),
  category VARCHAR(80),
  entry_type VARCHAR(40) NOT NULL CHECK (entry_type IN ('commission','delivery_fee','delivery_cost','verification','ad','refund','payment','sale_transition')),
  action_key VARCHAR(60) NOT NULL,
  amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
  status VARCHAR(20) NOT NULL CHECK (status IN ('booked','cancelled','refunded')),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  metadata JSONB NOT NULL DEFAULT '{}',
  UNIQUE (sale_id, action_key, entry_type)
);
CREATE INDEX IF NOT EXISTS idx_ledger_type_date ON ledger_entries(entry_type, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_vendor_date ON ledger_entries(vendor_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS deliveries (
  id VARCHAR(120) PRIMARY KEY,
  sale_id VARCHAR(120) NOT NULL UNIQUE REFERENCES sales(id) ON DELETE CASCADE,
  order_id VARCHAR(40) NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  vendor_id VARCHAR(80) NOT NULL,
  partner_id VARCHAR(80),
  partner_name VARCHAR(160) NOT NULL,
  zone VARCHAR(40),
  parcel_size VARCHAR(20),
  fee NUMERIC(12,2) NOT NULL CHECK (fee >= 0),
  cost NUMERIC(12,2) NOT NULL CHECK (cost >= 0),
  status VARCHAR(40) NOT NULL CHECK (status IN ('en transit','livrée','échec','retour au vendeur')),
  attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
  incidents JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(incidents) = 'array'),
  history JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(history) = 'array'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS verifications (
  id VARCHAR(180) PRIMARY KEY,
  sale_id VARCHAR(120) NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  order_id VARCHAR(40) NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id VARCHAR(80) NOT NULL,
  product_name VARCHAR(200) NOT NULL,
  category VARCHAR(80) NOT NULL,
  price NUMERIC(12,2) NOT NULL CHECK (price >= 0),
  fee NUMERIC(12,2) NOT NULL CHECK (fee >= 0),
  status VARCHAR(40) NOT NULL CHECK (status IN ('requested','in_progress','verified','failed','failed_accepted')),
  report JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_verifications_sale ON verifications(sale_id);

CREATE TABLE IF NOT EXISTS campaigns (
  id VARCHAR(120) PRIMARY KEY,
  vendor_id VARCHAR(80) NOT NULL,
  product_id VARCHAR(80) NOT NULL,
  product_name VARCHAR(160) NOT NULL,
  days INTEGER NOT NULL CHECK (days IN (3,7,30)),
  price NUMERIC(12,2) NOT NULL CHECK (price >= 0),
  status VARCHAR(40) NOT NULL CHECK (status IN ('awaiting_payment','active','expired','cancelled')),
  payment_provider VARCHAR(40),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_campaigns_vendor_created ON campaigns(vendor_id, created_at DESC);

CREATE TABLE IF NOT EXISTS payment_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id VARCHAR(40) NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  provider VARCHAR(40) NOT NULL CHECK (provider IN ('orange-money','mtn-money','moov-money','wave')),
  reference VARCHAR(120) NOT NULL UNIQUE,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  status VARCHAR(20) NOT NULL CHECK (status IN ('pending','paid','failed')),
  checkout_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_pending_payment_per_order
  ON payment_attempts(order_id) WHERE status='pending';

CREATE TABLE IF NOT EXISTS payment_events (
  provider VARCHAR(40) NOT NULL,
  event_id VARCHAR(180) NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, event_id)
);

INSERT INTO sales (
  id, order_id, buyer_id, buyer_name, vendor_id, vendor_name, category, items,
  subtotal, shipping_fee, shipping_cost, verification_fee, discount, total,
  commission_rate, commission_amount, payout_amount, payment_method, delivery_mode,
  commune, status, escrow_status, history, created_at
)
SELECT cd.id, cd.doc->>'orderId', o.buyer_id, COALESCE(cd.doc->>'buyerFirst', o.buyer_name, ''),
       COALESCE(cd.doc->>'vendor', 'unknown'), COALESCE(cd.doc->>'vendorName', ''),
       COALESCE(cd.doc->>'cat', 'autre'),
       CASE WHEN jsonb_typeof(cd.doc->'items') = 'array' THEN cd.doc->'items' ELSE '[]'::jsonb END,
       COALESCE((cd.doc->>'sub')::numeric, 0), COALESCE((cd.doc->>'ship')::numeric, 0),
       COALESCE((cd.doc->>'shipCost')::numeric, 0), COALESCE((cd.doc->>'verFee')::numeric, 0),
       COALESCE((cd.doc->>'discount')::numeric, 0), COALESCE((cd.doc->>'total')::numeric, 0),
       LEAST(1, GREATEST(0, COALESCE((cd.doc->>'rate')::numeric, 0))),
       COALESCE((cd.doc->>'commission')::numeric, 0), COALESCE((cd.doc->>'payout')::numeric, 0),
       COALESCE(cd.doc->>'pay', o.payment_method), COALESCE(cd.doc->>'mode', o.delivery_mode),
       COALESCE(cd.doc->>'commune', o.address->>'commune', ''),
       CASE WHEN cd.doc->>'status' IN ('pending','paid','preparing','shipped','delivered','cancelled','dispute','refunded') THEN cd.doc->>'status' ELSE 'pending' END,
       CASE WHEN cd.doc->>'escrow' IN ('held','cod','none','frozen','released','refunded') THEN cd.doc->>'escrow' ELSE 'none' END,
       CASE WHEN jsonb_typeof(cd.doc->'hist') = 'array' THEN cd.doc->'hist' ELSE '[]'::jsonb END,
       CASE WHEN cd.doc->>'createdAt' ~ '^[0-9]+$' THEN to_timestamp((cd.doc->>'createdAt')::double precision / 1000) ELSE o.created_at END
FROM collection_docs cd
JOIN orders o ON o.id = cd.doc->>'orderId'
WHERE cd.collection = 'sales' AND o.buyer_id IS NOT NULL
ON CONFLICT (id) DO NOTHING;

INSERT INTO ledger_entries (
  id, sale_id, order_id, vendor_id, category, entry_type, action_key, amount, status, occurred_at, metadata
)
SELECT cd.id, s.id, o.id, NULLIF(cd.doc->>'vendor', ''), NULLIF(cd.doc->>'cat', ''),
       cd.doc->>'type', LEFT('legacy:' || cd.id, 60),
       COALESCE((cd.doc->>'amount')::numeric, 0),
       CASE WHEN cd.doc->>'status' IN ('booked','cancelled','refunded') THEN cd.doc->>'status' ELSE 'booked' END,
       CASE WHEN COALESCE(cd.doc->>'t', cd.doc->>'createdAt') ~ '^[0-9]+$'
         THEN to_timestamp(COALESCE(cd.doc->>'t', cd.doc->>'createdAt')::double precision / 1000)
         ELSE NOW() END,
       cd.doc
FROM collection_docs cd
LEFT JOIN sales s ON s.id = NULLIF(cd.doc->>'saleId', '')
LEFT JOIN orders o ON o.id = NULLIF(cd.doc->>'orderId', '')
WHERE cd.collection = 'ledger'
  AND cd.doc->>'type' IN ('commission','delivery_fee','delivery_cost','verification','ad','refund','payment','sale_transition')
ON CONFLICT (id) DO NOTHING;

INSERT INTO verifications (id, sale_id, order_id, product_id, product_name, category, price, fee, status, report, created_at)
SELECT cd.id, COALESCE(cd.doc->>'saleId', ''), COALESCE(cd.doc->>'orderId', ''),
       COALESCE(cd.doc->>'product', ''), COALESCE(cd.doc->>'name', ''),
       COALESCE(cd.doc->>'cat', 'autre'), COALESCE((cd.doc->>'price')::numeric, 0),
       COALESCE((cd.doc->>'fee')::numeric, 0),
       CASE WHEN cd.doc->>'status' IN ('requested','in_progress','verified','failed','failed_accepted') THEN cd.doc->>'status' ELSE 'requested' END,
       cd.doc->'report',
       CASE WHEN cd.doc->>'createdAt' ~ '^[0-9]+$' THEN to_timestamp((cd.doc->>'createdAt')::double precision / 1000) ELSE NOW() END
FROM collection_docs cd
JOIN sales s ON s.id = cd.doc->>'saleId'
WHERE cd.collection = 'verifications'
ON CONFLICT (id) DO NOTHING;

INSERT INTO deliveries (id, sale_id, order_id, vendor_id, partner_id, partner_name, zone, parcel_size, fee, cost, status, attempts, incidents, history, created_at)
SELECT cd.id, s.id, s.order_id, s.vendor_id, NULLIF(cd.doc->>'partner', ''),
       COALESCE(cd.doc->>'partnerName', ''), NULLIF(cd.doc->>'zone', ''),
       NULLIF(cd.doc->>'size', ''), COALESCE((cd.doc->>'fee')::numeric, 0),
       COALESCE((cd.doc->>'cost')::numeric, 0),
       CASE WHEN cd.doc->>'status' IN ('en transit','livrée','échec','retour au vendeur') THEN cd.doc->>'status' ELSE 'en transit' END,
       GREATEST(1, COALESCE((cd.doc->>'attempts')::integer, 1)),
       CASE WHEN jsonb_typeof(cd.doc->'incidents') = 'array' THEN cd.doc->'incidents' ELSE '[]'::jsonb END,
       CASE WHEN jsonb_typeof(cd.doc->'history') = 'array' THEN cd.doc->'history' ELSE '[]'::jsonb END,
       CASE WHEN cd.doc->>'createdAt' ~ '^[0-9]+$' THEN to_timestamp((cd.doc->>'createdAt')::double precision / 1000) ELSE NOW() END
FROM collection_docs cd
JOIN sales s ON s.id = COALESCE(cd.doc->>'saleId', cd.id)
WHERE cd.collection = 'deliveries'
ON CONFLICT (id) DO NOTHING;

INSERT INTO campaigns (id, vendor_id, product_id, product_name, days, price, status, created_at, starts_at, ends_at)
SELECT cd.id, COALESCE(cd.doc->>'vendor', 'unknown'), COALESCE(cd.doc->>'product', ''),
       COALESCE(cd.doc->>'productName', ''), CASE WHEN (cd.doc->>'days')::integer IN (3,7,30) THEN (cd.doc->>'days')::integer ELSE 3 END,
       COALESCE((cd.doc->>'price')::numeric, 0),
       CASE WHEN cd.doc->>'status' IN ('awaiting_payment','active','expired','cancelled') THEN cd.doc->>'status' ELSE 'awaiting_payment' END,
       CASE WHEN cd.doc->>'createdAt' ~ '^[0-9]+$' THEN to_timestamp((cd.doc->>'createdAt')::double precision / 1000) ELSE NOW() END,
       CASE WHEN cd.doc->>'start' ~ '^[0-9]+$' THEN to_timestamp((cd.doc->>'start')::double precision / 1000) END,
       CASE WHEN cd.doc->>'end' ~ '^[0-9]+$' THEN to_timestamp((cd.doc->>'end')::double precision / 1000) END
FROM collection_docs cd
WHERE cd.collection = 'campaigns'
ON CONFLICT (id) DO NOTHING;
