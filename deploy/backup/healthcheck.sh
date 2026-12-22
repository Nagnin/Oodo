#!/bin/sh
# Sain si la dernière sauvegarde réussie a moins de 2 intervalles (48 h par défaut).
f="${BACKUP_DIR:-/backups}/LAST_SUCCESS"
[ -f "$f" ] || exit 1
max=$(( ${BACKUP_INTERVAL_HOURS:-24} * 2 * 60 ))
[ -n "$(find "$f" -mmin -"$max")" ]
