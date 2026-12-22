#!/bin/sh
# Boucle du service `backup` : sauvegarde au démarrage puis toutes les BACKUP_INTERVAL_HOURS heures (24).
# Une restauration d'essai (verify.sh) est faite après la première sauvegarde puis toutes les VERIFY_EVERY_N_BACKUPS (7).
# En cas d'échec : message « SAUVEGARDE ÉCHOUÉE » dans les logs, nouvel essai dans 15 minutes.
set -u
dir="$(dirname "$0")"
interval=$(( ${BACKUP_INTERVAL_HOURS:-24} * 3600 ))
verify_every="${VERIFY_EVERY_N_BACKUPS:-7}"
count=0
while true; do
  if sh "$dir/backup.sh"; then
    if [ $((count % verify_every)) -eq 0 ]; then
      sh "$dir/verify.sh" || echo "VÉRIFICATION ÉCHOUÉE : la dernière sauvegarde n'est pas restaurable." >&2
    fi
    count=$((count + 1))
    sleep "$interval"
  else
    echo "SAUVEGARDE ÉCHOUÉE ($(date -u +%FT%TZ)), nouvel essai dans 15 minutes." >&2
    sleep 900
  fi
done
