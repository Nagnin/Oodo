# Oodo

Marketplace Oodo avec une interface statique et un backend Node.js/PostgreSQL.

## Demarrage Docker

Avec Docker Desktop ou Docker Engine installe :

```bash
cp backend/.env.example .env
# Generer un secret unique : openssl rand -base64 36
# Renseigner JWT_SECRET et PGPASSWORD avant le lancement.
docker compose up --build -d
```

Ouvrir http://localhost:4173.

PostgreSQL n'est pas publié sur l'hôte. En production, l'application refuse de démarrer sans `JWT_SECRET` d'au moins 32 caractères. `CORS_ORIGINS` accepte une liste d'origines explicites séparées par des virgules; vide, seules les requêtes de même origine sont utilisées.

Architecture :

```text
frontend/  Interface HTML/CSS/JS et images, servie par Nginx
backend/   API Express, migrations PostgreSQL et scripts serveur
```

## Demarrage local sans Docker

```bash
npm install
npm run dev
```

Les dependances du workspace `backend` sont installees depuis la racine. Le backend sert automatiquement le frontend depuis `frontend/`. Pour demarrer en mode normal, utiliser `npm start`.

Pour le mode local, creer une base PostgreSQL puis copier `backend/.env.example` vers `backend/.env` et renseigner ses identifiants avant `npm run dev`.

Verifier les services :

```bash
docker compose ps
curl http://localhost:4173/api/health
```

Arreter :

```bash
docker compose down
```

Pour supprimer aussi les donnees PostgreSQL :

```bash
docker compose down -v
```

Le frontend et le backend sont servis ensemble par le conteneur `app`. PostgreSQL utilise un volume persistant `oodo-postgres`. Les migrations SQL numérotées sont appliquées une seule fois dans l'ordre.

## API principale

- `GET /api/health`
- `POST /api/auth/register`
- `POST /api/auth/login`
- `GET /api/auth/me`
- `GET /api/products`
- `POST /api/products` (authentification vendeur/admin)
- `GET /api/orders` (authentification)
- `POST /api/orders` (authentification)
- `POST /api/orders/:id/payments` (authentification)
- `POST /api/payments/:provider/webhook`
- `POST /api/sales/:id/actions` (authentification et droits selon la transition)
- `GET /api/admin/revenue` (administrateur; filtres `period`, `category`, `vendor`, `type`)
- `GET /api/carts/me` (authentification)
- `PUT /api/carts/me` (authentification)
- `GET /api/collections/:collection`
- `PUT /api/collections/:collection/:id`

L'inscription et la connexion utilisent le téléphone et un mot de passe (8 caractères minimum). Les tentatives d'authentification sont limitées et les réponses HTTP sont protégées par Helmet.

Les ventes, écritures du grand livre, livraisons, vérifications et campagnes ont des tables PostgreSQL dédiées. Les ventes ne peuvent plus être modifiées directement : le serveur valide les actions, met à jour la commande et écrit le grand livre dans une même transaction. Les indicateurs et filtres de revenus sont calculés en SQL.

Les paiements Orange Money, MTN MoMo, Moov Money et Wave utilisent des adaptateurs HTTP configurables. Pour chacun, configurer `*_API_URL`, `*_API_KEY` et `*_WEBHOOK_SECRET` à partir des identifiants du prestataire. L'adaptateur attend une passerelle respectant le contrat commun Oodo (création JSON `reference/amount/currency/phone/callbackUrl/returnUrl`, réponse `reference/checkoutUrl`; webhook JSON `event_id/reference/status/amount/currency`, signature HMAC-SHA256 dans `X-Provider-Signature`). Tant que les vrais paramètres et un endpoint compatible ne sont pas fournis, aucun paiement réel ne peut être initié; les webhooks validés mettent atomiquement à jour la commande et ses ventes.

Les campagnes peuvent être enregistrées et restent en attente de paiement. Leur activation automatique n'est pas reliée aux paiements d'annonces; aucune campagne n'est marquée payée par une action client.

Lancer les tests ciblés :

```bash
npm test
```
# Oodo
# Oodo
# Oodo
# Oodo
