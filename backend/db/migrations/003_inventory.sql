-- Inventaire vérifiable : stock physique, stock réservé, réservations et journal.
--
-- Règles :
--  * Une ligne `inventory` n'existe que si la quantité est réellement renseignée.
--    Un produit sans ligne a un stock inconnu et ne peut pas être vendu.
--  * stock disponible = on_hand - reserved (jamais stocké, toujours calculé).
--  * on_hand ne baisse qu'à la consommation définitive (expédition) ou par
--    ajustement explicite ; reserved suit les réservations actives.

CREATE TABLE IF NOT EXISTS inventory (
  product_id VARCHAR(80) PRIMARY KEY,
  on_hand INTEGER NOT NULL CHECK (on_hand >= 0),
  reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT inventory_reserved_within_on_hand CHECK (reserved <= on_hand)
);

CREATE TABLE IF NOT EXISTS stock_reservations (
  id BIGSERIAL PRIMARY KEY,
  sale_id VARCHAR(120) NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  product_id VARCHAR(80) NOT NULL REFERENCES inventory(product_id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  status VARCHAR(20) NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'consumed', 'released', 'expired')),
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (sale_id, product_id)
);
CREATE INDEX IF NOT EXISTS idx_stock_reservations_due
  ON stock_reservations (expires_at)
  WHERE status = 'active' AND expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_reservations_product_active
  ON stock_reservations (product_id)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS stock_movements (
  id BIGSERIAL PRIMARY KEY,
  product_id VARCHAR(80) NOT NULL,
  sale_id VARCHAR(120),
  movement_type VARCHAR(20) NOT NULL
    CHECK (movement_type IN ('receipt', 'adjustment', 'reserve', 'release', 'expire', 'consume', 'migration')),
  on_hand_delta INTEGER NOT NULL DEFAULT 0,
  reserved_delta INTEGER NOT NULL DEFAULT 0,
  on_hand_after INTEGER NOT NULL,
  reserved_after INTEGER NOT NULL,
  reason TEXT,
  actor VARCHAR(80),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_stock_movements_product ON stock_movements (product_id, created_at DESC);

-- Reprise de l'existant. Seules les quantités réellement saisies sont reprises :
-- un produit sans stock valide n'obtient AUCUNE ligne (stock inconnu, non vendable).
CREATE TEMP TABLE _inv_declared ON COMMIT DROP AS
SELECT id AS product_id, stock AS declared
FROM products
UNION ALL
SELECT cd.id, (cd.doc->>'stock')::int
FROM collection_docs cd
WHERE cd.collection = 'products'
  AND (cd.doc->>'stock') ~ '^[0-9]{1,9}$'
  AND NOT EXISTS (SELECT 1 FROM products p WHERE p.id = cd.id);

-- Quantités déjà engagées par les ventes existantes (ancien modèle : stock - ventes non annulées).
CREATE TEMP TABLE _inv_sold ON COMMIT DROP AS
SELECT s.id AS sale_id,
       s.status,
       item->>'id' AS product_id,
       SUM(CASE WHEN (item->>'q') ~ '^[0-9]{1,6}$' THEN (item->>'q')::int ELSE 0 END)::int AS qty
FROM sales s
CROSS JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(s.items) = 'array' THEN s.items ELSE '[]'::jsonb END
) AS item
WHERE s.status IN ('pending', 'paid', 'preparing', 'shipped', 'delivered', 'dispute')
GROUP BY s.id, s.status, item->>'id';

CREATE TEMP TABLE _inv_totals ON COMMIT DROP AS
SELECT d.product_id,
       d.declared,
       COALESCE(SUM(sold.qty) FILTER (WHERE sold.status IN ('shipped', 'delivered', 'dispute')), 0)::int AS consumed,
       COALESCE(SUM(sold.qty) FILTER (WHERE sold.status IN ('pending', 'paid', 'preparing')), 0)::int AS open_qty
FROM _inv_declared d
LEFT JOIN _inv_sold sold ON sold.product_id = d.product_id
GROUP BY d.product_id, d.declared;

INSERT INTO inventory (product_id, on_hand, reserved)
SELECT product_id,
       GREATEST(declared - consumed, open_qty, 0),
       open_qty
FROM _inv_totals
ON CONFLICT (product_id) DO NOTHING;

INSERT INTO stock_movements
  (product_id, movement_type, on_hand_delta, reserved_delta, on_hand_after, reserved_after, reason, actor)
SELECT t.product_id, 'migration',
       i.on_hand, i.reserved, i.on_hand, i.reserved,
       CASE WHEN t.declared - t.consumed < t.open_qty
            THEN 'reprise 003 : stock déclaré inférieur aux ventes en cours, ajusté au réservé'
            ELSE 'reprise 003 : stock déclaré moins ventes déjà expédiées' END,
       'migration'
FROM _inv_totals t
JOIN inventory i ON i.product_id = t.product_id;

-- Réservations des ventes en cours. Les ventes non payées expirent 15 minutes après la migration.
INSERT INTO stock_reservations (sale_id, product_id, quantity, status, expires_at)
SELECT sold.sale_id, sold.product_id, sold.qty, 'active',
       CASE WHEN sold.status = 'pending' THEN NOW() + INTERVAL '15 minutes' END
FROM _inv_sold sold
JOIN inventory i ON i.product_id = sold.product_id
WHERE sold.status IN ('pending', 'paid', 'preparing')
  AND sold.qty > 0
ON CONFLICT (sale_id, product_id) DO NOTHING;

COMMENT ON COLUMN products.stock IS 'Déprécié : le stock de référence est inventory.on_hand.';
