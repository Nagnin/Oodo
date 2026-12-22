// WhatsApp Business (API Cloud de Meta). Les messages envoyés à l'initiative de l'entreprise doivent utiliser des
// MODÈLES (templates) approuvés par Meta : un modèle « authentification » pour les codes, un modèle « utilitaire »
// pour les notifications de commande. Les noms des modèles se règlent par variables d'environnement.
//
//   WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID   (obligatoires)
//   WHATSAPP_CODE_TEMPLATE   (oodo_code)               1 variable = le code ; bouton « Copier le code »
//   WHATSAPP_ORDER_TEMPLATE  (oodo_nouvelle_commande)  variables : numéro de commande, nombre d'articles, total
//   WHATSAPP_TEMPLATE_LANG   (fr), WHATSAPP_API_VERSION (v21.0), WHATSAPP_API_BASE_URL (tests)

export function createWhatsappProvider(env = process.env) {
  const token = env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token && !phoneNumberId) return null;
  if (!token || !phoneNumberId) throw new Error('WhatsApp : WHATSAPP_ACCESS_TOKEN et WHATSAPP_PHONE_NUMBER_ID sont requis ensemble');
  const baseUrl = (env.WHATSAPP_API_BASE_URL || 'https://graph.facebook.com').replace(/\/$/, '');
  const version = env.WHATSAPP_API_VERSION || 'v21.0';
  const language = env.WHATSAPP_TEMPLATE_LANG || 'fr';
  const codeTemplate = env.WHATSAPP_CODE_TEMPLATE || 'oodo_code';
  const orderTemplate = env.WHATSAPP_ORDER_TEMPLATE || 'oodo_nouvelle_commande';

  async function post(to, template) {
    const response = await fetch(`${baseUrl}/${version}/${encodeURIComponent(phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp', recipient_type: 'individual',
        to: String(to).replace(/\D/g, ''), // l'API attend les chiffres seuls, avec l'indicatif, sans « + »
        type: 'template', template: { ...template, language: { code: language } },
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      let detail = '';
      try { const body = await response.json(); detail = body?.error?.message ? ` : ${String(body.error.message).slice(0, 200)}` : ''; } catch { /* corps non JSON */ }
      throw new Error(`WhatsApp a refusé l'envoi (HTTP ${response.status})${detail}`);
    }
  }

  const text = value => ({ type: 'text', text: String(value) });
  return {
    name: 'whatsapp',
    // Modèle « authentification » : le code dans le corps et dans le bouton « Copier le code ».
    sendCode: (to, code) => post(to, {
      name: codeTemplate,
      components: [{ type: 'body', parameters: [text(code)] }, { type: 'button', sub_type: 'url', index: '0', parameters: [text(code)] }],
    }),
    sendOrderNotice: (to, { orderId, itemCount, total }) => post(to, {
      name: orderTemplate,
      components: [{ type: 'body', parameters: [text(orderId), text(itemCount), text(total)] }],
    }),
  };
}
