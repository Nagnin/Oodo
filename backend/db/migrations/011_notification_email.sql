-- Email facultatif du vendeur pour recevoir les alertes de commande (en plus ou à la place de SMS/WhatsApp).
ALTER TABLE users ADD COLUMN IF NOT EXISTS notification_email TEXT;
