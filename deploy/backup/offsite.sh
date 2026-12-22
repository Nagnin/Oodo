#!/bin/sh
# Copie les sauvegardes vers un stockage distant (rclone : S3, Backblaze B2, Google Drive, SFTP…).
# Ne supprime jamais côté distant sur la base de la copie locale : seul l'ancien (> OFFSITE_KEEP_DAYS) est purgé.
# Config rclone par variables : RCLONE_CONFIG_OFFSITE_TYPE=s3, RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID=…, etc.
set -u
src="${OFFSITE_SOURCE:-/backups}"
dest="${OFFSITE_DEST:?OFFSITE_DEST manquant (ex. offsite:mon-bucket/oodo)}"
keep="${OFFSITE_KEEP_DAYS:-60}"
interval=$(( ${OFFSITE_INTERVAL_HOURS:-24} * 3600 ))
run_once() {
  rclone copy "$src" "$dest" --exclude 'LAST_SUCCESS' --checksum || return 1
  rclone delete "$dest" --min-age "${keep}d" || return 1
  rclone rmdirs "$dest" --leave-root --min-age "${keep}d" >/dev/null 2>&1 || true
  date -u +%FT%TZ > "$src/OFFSITE_LAST_SUCCESS" 2>/dev/null || true
}
if [ "${1:-}" = "--once" ]; then run_once; exit $?; fi
while true; do
  if run_once; then
    echo "Copie hors serveur réussie ($(date -u +%FT%TZ))."
    sleep "$interval"
  else
    echo "COPIE HORS SERVEUR ÉCHOUÉE ($(date -u +%FT%TZ)), nouvel essai dans 30 minutes." >&2
    sleep 1800
  fi
done
