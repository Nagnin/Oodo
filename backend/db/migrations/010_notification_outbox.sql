-- Notifications sortantes (SMS / WhatsApp) : file d'envoi fiable. Le message est enregistré dans la même transaction
-- que l'événement (commande, paiement) puis envoyé par un processus d'arrière-plan, avec nouvelles tentatives.
CREATE TABLE IF NOT EXISTS notification_outbox (
  id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  kind TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  phone TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT,
  channel TEXT,
  sent_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS notification_outbox_due_idx ON notification_outbox (next_attempt_at) WHERE status = 'pending';

-- Le vendeur peut couper les alertes de nouvelle commande (activées par défaut).
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_orders BOOLEAN NOT NULL DEFAULT TRUE;
