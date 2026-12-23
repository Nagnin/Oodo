// Surveillance : vérifie régulièrement le site, l'API, la base, les sauvegardes et le disque, et prévient quand quelque chose change.
// Règle d'alerte : une panne n'est annoncée qu'après `failAfter` échecs de suite (évite les fausses alertes sur un raté isolé),
// puis un message « RÉTABLI » à la reprise, et un rappel toutes les `remindEveryMs` tant que ça dure.

import fs from 'node:fs/promises';

export function createMonitor({ checks, notify, failAfter = 2, remindEveryMs = 6 * 60 * 60 * 1000, now = Date.now, log = console.log }) {
  const state = new Map(checks.map(check => [check.name, { failures: 0, down: false, since: null, lastAlert: 0, detail: '' }]));

  async function runCheck(check) {
    try {
      return await check.run();
    } catch (error) {
      return { ok: false, detail: error?.message || String(error) };
    }
  }

  async function tick() {
    for (const check of checks) {
      const s = state.get(check.name);
      const result = await runCheck(check);
      const t = now();
      if (result.ok) {
        if (s.down) {
          await send(`✅ RÉTABLI : ${check.label} fonctionne de nouveau (panne de ${formatDuration(t - s.since)}).`);
        }
        Object.assign(s, { failures: 0, down: false, since: null, lastAlert: 0, detail: result.detail || '' });
      } else {
        s.failures += 1;
        s.detail = result.detail || '';
        if (!s.down && s.failures >= failAfter) {
          Object.assign(s, { down: true, since: t, lastAlert: t });
          await send(`🔴 PROBLÈME : ${check.label}. ${s.detail}`);
        } else if (s.down && t - s.lastAlert >= remindEveryMs) {
          s.lastAlert = t;
          await send(`🔴 TOUJOURS EN PANNE depuis ${formatDuration(t - s.since)} : ${check.label}. ${s.detail}`);
        }
      }
    }
    return snapshot();
  }

  async function send(text) {
    log(text);
    try { await notify(`Oodo — ${text}`); } catch (error) { log(`Alerte non envoyée : ${error.message}`); }
  }

  const snapshot = () => Object.fromEntries([...state].map(([name, s]) => [name, { down: s.down, failures: s.failures, detail: s.detail }]));
  return { tick, snapshot };
}

export function formatDuration(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h ${minutes % 60} min` : `${Math.floor(hours / 24)} jours`;
}

export function httpCheck({ name, label, url, expectStatus = 200, timeoutMs = 5000, fetchImpl = fetch }) {
  return {
    name, label,
    async run() {
      const started = Date.now();
      try {
        const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
        if (response.status !== expectStatus) return { ok: false, detail: `${url} répond ${response.status} (attendu ${expectStatus}).` };
        return { ok: true, detail: `${Date.now() - started} ms` };
      } catch (error) {
        const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
        return { ok: false, detail: timedOut ? `${url} ne répond pas (délai de ${timeoutMs / 1000} s dépassé).` : `${url} injoignable (${error?.cause?.code || error.message}).` };
      }
    },
  };
}

// La sauvegarde automatique écrit LAST_SUCCESS à chaque réussite : trop ancien = sauvegardes arrêtées ou en échec.
export function backupCheck({ dir, maxAgeHours, now = Date.now }) {
  return {
    name: 'sauvegardes', label: 'les sauvegardes automatiques',
    async run() {
      const marker = `${dir.replace(/\/$/, '')}/LAST_SUCCESS`;
      let stat;
      try { stat = await fs.stat(marker); } catch { return { ok: false, detail: 'Aucune sauvegarde réussie enregistrée.' }; }
      const ageHours = (now() - stat.mtimeMs) / 3600000;
      if (ageHours > maxAgeHours) return { ok: false, detail: `Dernière sauvegarde réussie il y a ${Math.floor(ageHours)} h (limite ${maxAgeHours} h).` };
      return { ok: true, detail: `il y a ${Math.floor(ageHours)} h` };
    },
  };
}

export function diskCheck({ path: target, maxUsedPercent = 85, statfs = fs.statfs }) {
  return {
    name: `disque:${target}`, label: `l'espace disque (${target})`,
    async run() {
      const info = await statfs(target);
      const used = Math.round((1 - Number(info.bavail) / Number(info.blocks)) * 100);
      const freeGb = (Number(info.bavail) * Number(info.bsize)) / 1e9;
      if (used > maxUsedPercent) return { ok: false, detail: `Disque rempli à ${used} % (reste ${freeGb.toFixed(1)} Go, limite ${maxUsedPercent} %).` };
      return { ok: true, detail: `${used} % utilisé` };
    },
  };
}

export function webhookNotifier(url, fetchImpl = fetch) {
  // `text` (Slack, Mattermost, Rocket.Chat) et `content` (Discord) : le même message convient à la plupart des services.
  return async text => {
    const response = await fetchImpl(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, content: text }), signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`webhook : HTTP ${response.status}`);
  };
}

export function smsNotifier(provider, numbers) {
  return async text => {
    const results = await Promise.allSettled(numbers.map(to => provider.send(to, text.slice(0, 300))));
    const failed = results.filter(r => r.status === 'rejected');
    if (failed.length === numbers.length) throw new Error(`SMS : ${failed[0].reason?.message}`);
  };
}

export function combineNotifiers(notifiers) {
  return async text => {
    const results = await Promise.allSettled(notifiers.map(n => n(text)));
    const failed = results.filter(r => r.status === 'rejected');
    if (notifiers.length && failed.length === notifiers.length) throw failed[0].reason;
  };
}

export function emailNotifier(mailer, recipients) {
  return async text => {
    const results = await Promise.allSettled(recipients.map(to => mailer.send(to, text.slice(0, 90), text)));
    const failed = results.filter(r => r.status === 'rejected');
    if (failed.length === recipients.length) throw new Error(`email : ${failed[0].reason?.message}`);
  };
}
