-- Suivi des erreurs : exceptions du serveur et erreurs JavaScript des navigateurs.
-- Aucune donnée personnelle : message, pile d'appels tronquée, route sans paramètres, navigateur.
CREATE TABLE IF NOT EXISTS error_events (
  id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source TEXT NOT NULL CHECK (source IN ('server', 'client')),
  error_id TEXT,
  message TEXT NOT NULL,
  stack TEXT,
  route TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS error_events_created_idx ON error_events (created_at DESC);
