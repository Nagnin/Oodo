#!/bin/sh
# Sauvegarde complète : base PostgreSQL (format custom) + images téléversées, avec empreintes de contrôle.
# Variables : PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE, BACKUP_DIR (/backups), UPLOAD_DIR (/data/uploads),
# BACKUP_KEEP_DAYS (14). Le dossier final n'apparaît qu'une fois la sauvegarde complète et contrôlée.
set -eu

BACKUP_DIR="${BACKUP_DIR:-/backups}"
UPLOAD_DIR="${UPLOAD_DIR:-/data/uploads}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
stamp="$(date -u +%Y%m%d-%H%M%S)"
work="$BACKUP_DIR/.tmp-$stamp"

mkdir -p "$work"
trap 'rm -rf "$work"' EXIT

# --no-privileges : les droits du rôle applicatif sont recréés par `npm run db:grant-app` après restauration.
pg_dump --format=custom --no-owner --no-privileges --file="$work/db.dump"
pg_restore --list "$work/db.dump" > /dev/null   # le fichier est relisible
if [ -d "$UPLOAD_DIR" ]; then
  tar -C "$UPLOAD_DIR" -czf "$work/uploads.tar.gz" .
fi
(cd "$work" && sha256sum db.dump $( [ -f uploads.tar.gz ] && echo uploads.tar.gz ) > SHA256SUMS)

# Deux sauvegardes dans la même seconde (automatique + manuelle) ne doivent ni s'écraser ni s'imbriquer.
final="$BACKUP_DIR/oodo-$stamp"; n=1
while [ -e "$final" ]; do n=$((n + 1)); final="$BACKUP_DIR/oodo-$stamp-$n"; done
mv "$work" "$final"
date -u +%Y-%m-%dT%H:%M:%SZ > "$BACKUP_DIR/LAST_SUCCESS"
echo "Sauvegarde $(basename "$final") : base $(du -k "$final/db.dump" | cut -f1) Ko, images $( [ -f "$final/uploads.tar.gz" ] && du -k "$final/uploads.tar.gz" | cut -f1 || echo 0 ) Ko"

# Rotation : suppression des sauvegardes plus anciennes que KEEP_DAYS (uniquement les dossiers oodo-*).
find "$BACKUP_DIR" -maxdepth 1 -type d -name 'oodo-*' -mtime +"$KEEP_DAYS" -exec rm -rf {} + 2>/dev/null || true
