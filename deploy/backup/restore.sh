#!/bin/sh
# Restaure une sauvegarde : sh restore.sh <dossier-de-sauvegarde> --yes
# Remplace le contenu de la base PGDATABASE (tables recréées) et ajoute les images à UPLOAD_DIR.
# Après restauration : relancer `docker compose run --rm migrate` (migrations, droits du rôle applicatif).
set -eu

src="${1:-}"
[ -n "$src" ] && [ -d "$src" ] || { echo "Usage : restore.sh <dossier-de-sauvegarde> --yes" >&2; exit 2; }
[ "${2:-}" = "--yes" ] || { echo "Cette opération REMPLACE la base « ${PGDATABASE:-?} ». Relancez avec --yes pour confirmer." >&2; exit 2; }
UPLOAD_DIR="${UPLOAD_DIR:-/data/uploads}"

echo "Contrôle des empreintes…"
(cd "$src" && sha256sum -c SHA256SUMS) || { echo "Sauvegarde corrompue : restauration annulée." >&2; exit 1; }

echo "Restauration de la base…"
pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction --dbname="$PGDATABASE" "$src/db.dump"

if [ -f "$src/uploads.tar.gz" ]; then
  echo "Restauration des images…"
  mkdir -p "$UPLOAD_DIR"
  tar -C "$UPLOAD_DIR" -xzf "$src/uploads.tar.gz"
fi
echo "Restauration terminée. Relancez le service migrate pour rétablir les droits du rôle applicatif."
