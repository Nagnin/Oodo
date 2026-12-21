// Envoi de SMS par fournisseur interchangeable (comme les prestataires de paiement).
// SMS_PROVIDER = « twilio » (API REST Twilio) ou « console » (développement : affiche le SMS dans les logs, refusé en production).
// Sans SMS_PROVIDER, aucun SMS n'est envoyé et la réinitialisation reste faite par un administrateur.

export function createSmsProvider(env = process.env) {
  const name = String(env.SMS_PROVIDER || '').trim().toLowerCase();
  if (!name) return null;

  if (name === 'console') {
    if (env.NODE_ENV === 'production') throw new Error('SMS_PROVIDER=console est interdit en production');
    return {
      name,
      async send(to, text) { console.log(`[SMS console] à ${to} : ${text}`); },
    };
  }

  if (name === 'twilio') {
    const sid = env.TWILIO_ACCOUNT_SID;
    const token = env.TWILIO_AUTH_TOKEN;
    const from = env.TWILIO_FROM; // numéro Twilio (+...) ou identifiant d'expéditeur alphanumérique
    if (!sid || !token || !from) throw new Error('Twilio : TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN et TWILIO_FROM sont requis');
    const baseUrl = (env.TWILIO_API_BASE_URL || 'https://api.twilio.com').replace(/\/$/, '');
    return {
      name,
      async send(to, text) {
        const response = await fetch(`${baseUrl}/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
          method: 'POST',
          headers: {
            authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({ To: to, From: from, Body: text }),
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) throw new Error(`Twilio a refusé l'envoi (HTTP ${response.status})`);
      },
    };
  }

  throw new Error(`SMS_PROVIDER inconnu : ${name}`);
}

// Numéro au format international. Les numéros saisis sans « + » sont rattachés à SMS_DEFAULT_COUNTRY_CODE (225 = Côte d'Ivoire).
export function toInternational(phone, countryCode = process.env.SMS_DEFAULT_COUNTRY_CODE || '225') {
  const trimmed = String(phone ?? '').trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;
  return trimmed.startsWith('+') ? `+${digits}` : `+${countryCode}${digits}`;
}
