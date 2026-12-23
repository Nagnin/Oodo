// Service de surveillance : node scripts/monitor.js            (boucle)
//                           node scripts/monitor.js --test     (envoie une alerte d'essai puis quitte)
import fs from 'node:fs';
import 'dotenv/config';
import { createMailer } from '../mail/index.js';
import { createSmsProvider, toInternational } from '../sms/index.js';
import { backupCheck, combineNotifiers, createMonitor, diskCheck, emailNotifier, httpCheck, smsNotifier, webhookNotifier } from '../monitoring/monitor.js';

const env = process.env;
const intervalMs = (Number(env.MONITOR_INTERVAL_SECONDS) > 0 ? Number(env.MONITOR_INTERVAL_SECONDS) : 60) * 1000;

const notifiers = [];
if (env.ALERT_WEBHOOK_URL) notifiers.push(webhookNotifier(env.ALERT_WEBHOOK_URL));
const smsTo = String(env.ALERT_SMS_TO || '').split(',').map(n => toInternational(n)).filter(Boolean);
const provider = smsTo.length ? createSmsProvider(env) : null;
if (smsTo.length && !provider) console.warn('ALERT_SMS_TO est défini mais SMS_PROVIDER ne l\'est pas : pas de SMS d\'alerte.');
if (provider) notifiers.push(smsNotifier(provider, smsTo));
const emailTo = String(env.ALERT_EMAIL_TO || '').split(',').map(a => a.trim()).filter(Boolean);
const mailer = emailTo.length ? createMailer(env) : null;
if (emailTo.length && !mailer) console.warn('ALERT_EMAIL_TO est défini mais SMTP_HOST ne l\'est pas : pas d\'email d\'alerte.');
if (mailer) notifiers.push(emailNotifier(mailer, emailTo));
if (!notifiers.length) console.warn('Aucune alerte configurée (ALERT_WEBHOOK_URL, ALERT_SMS_TO ou ALERT_EMAIL_TO) : les problèmes ne seront visibles que dans les logs.');
const notify = combineNotifiers(notifiers);

if (process.argv.includes('--test')) {
  try { await notify('Alerte d\'essai : la surveillance est correctement configurée.'); console.log(`Alerte d'essai envoyée (${notifiers.length} canal/canaux).`); }
  catch (error) { console.error(`Échec de l'alerte d'essai : ${error.message}`); process.exit(1); }
  process.exit(notifiers.length ? 0 : 1);
}

const app = (env.MONITOR_APP_URL || 'http://app:4173').replace(/\/$/, '');
const site = (env.MONITOR_SITE_URL || 'http://frontend').replace(/\/$/, '');
const checks = [
  httpCheck({ name: 'api', label: 'l\'API et la base de données', url: `${app}/api/health/ready` }),
  httpCheck({ name: 'site', label: 'le site (page d\'accueil)', url: `${site}/` }),
];
const backupDir = env.MONITOR_BACKUP_DIR || '/backups';
if (fs.existsSync(backupDir)) checks.push(backupCheck({ dir: backupDir, maxAgeHours: Number(env.MONITOR_BACKUP_MAX_HOURS) || 50 }));
for (const target of String(env.MONITOR_DISK_PATHS || '/data/uploads').split(',').map(p => p.trim()).filter(p => p && fs.existsSync(p))) {
  checks.push(diskCheck({ path: target, maxUsedPercent: Number(env.MONITOR_DISK_MAX_PERCENT) || 85 }));
}

const monitor = createMonitor({ checks, notify, failAfter: Number(env.MONITOR_FAIL_AFTER) || 2 });
console.log(`Surveillance démarrée : ${checks.map(c => c.name).join(', ')} toutes les ${intervalMs / 1000} s.`);
for (;;) {
  await monitor.tick().catch(error => console.error('Cycle de surveillance en erreur :', error));
  await new Promise(resolve => setTimeout(resolve, intervalMs));
}
