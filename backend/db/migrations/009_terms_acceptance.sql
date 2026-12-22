-- Preuve de l'acceptation des conditions d'utilisation et de la politique de confidentialité à l'inscription.
-- Comptes créés avant cette migration : NULL (acceptation non enregistrée).
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS terms_version TEXT;
