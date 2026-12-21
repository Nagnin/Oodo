-- Archivage des produits : un produit archivé disparaît du catalogue et ne peut plus être commandé,
-- mais reste en base (historique des ventes, inventaire) et peut être restauré.
-- Table à part : elle fonctionne pour les produits typés (`products`) comme pour les documents
-- (`collection_docs`), et une modification de la fiche produit ne peut pas désarchiver par erreur.

CREATE TABLE IF NOT EXISTS product_archives (
  product_id VARCHAR(80) PRIMARY KEY,
  archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  archived_by TEXT NOT NULL
);
