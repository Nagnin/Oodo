#!/bin/sh
# Prouve qu'une sauvegarde est restaurable : restauration dans une base temporaire, contrôles, suppression.
# sh verify.sh [dossier-de-sauvegarde]   (par défaut : la plus récente)
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
src="${1:-}"
if [ -z "$src" ]; then src="$(ls -d "$BACKUP_DIR"/oodo-* 2>/dev/null | sort | tail -n 1)"; fi
[ -n "$src" ] && [ -d "$src" ] || { echo "Aucune sauvegarde à vérifier." >&2; exit 1; }

scratch="${PGDATABASE}_verify"
cleanup() { dropdb --if-exists "$scratch" >/dev/null 2>&1 || true; }
trap cleanup EXIT

(cd "$src" && sha256sum -c SHA256SUMS > /dev/null) || { echo "Empreintes incorrectes : $src" >&2; exit 1; }
dropdb --if-exists "$scratch"
createdb "$scratch"
pg_restore --no-owner --no-privileges --single-transaction --dbname="$scratch" "$src/db.dump"

migrations="$(psql -At -d "$scratch" -c "SELECT count(*) FROM schema_migrations")"
users="$(psql -At -d "$scratch" -c "SELECT count(*) FROM users")"
[ "$migrations" -gt 0 ] || { echo "Vérification échouée : aucune migration dans la sauvegarde." >&2; exit 1; }
if [ -f "$src/uploads.tar.gz" ]; then tar -tzf "$src/uploads.tar.gz" > /dev/null; fi
echo "Sauvegarde $(basename "$src") restaurable : $migrations migrations, $users utilisateurs."
