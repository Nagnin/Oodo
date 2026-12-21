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

## Stock et réservations

Le stock de référence est la table `inventory` (migration `003_inventory.sql`), jamais une valeur déduite :

- `on_hand` : stock physique. Il ne baisse qu'à la consommation définitive (expédition de la vente) ou par un ajustement tracé.
- `reserved` : quantités réservées par des ventes non expédiées.
- disponible = `on_hand - reserved` (calculé, jamais stocké). Contraintes SQL : `on_hand >= 0`, `reserved >= 0`, `reserved <= on_hand`.
- Un produit sans ligne `inventory` a un **stock inconnu** : il n'est pas vendable (aucune valeur par défaut, plus de 9 999 unités fictives). Une quantité invalide (négative, décimale, texte) est refusée avec une erreur 400.

Cycle de vie d'une réservation (`backend/domain/stock.js`), toujours dans la transaction PostgreSQL de l'opération :

| Événement | Effet |
|---|---|
| Création de commande | Réservation de chaque vente, tout ou rien. Paiement en ligne : expire après 15 minutes. Paiement à la livraison : sans expiration. |
| Nouvelle tentative de paiement | La réservation est prolongée (ou reprise si elle a expiré et que le stock existe encore). |
| Webhook de paiement `paid` | La réservation devient définitive. Si elle avait expiré et que le stock a été pris entre-temps, la vente est annulée, jamais surventue, et un remboursement est inscrit au grand livre. |
| Action `ship` | Consommation définitive : `on_hand` et `reserved` baissent, une seule fois. |
| Action `cancel` | Libération de la réservation. |
| Expiration | Un job (toutes les minutes) libère les réservations échues et annule les ventes impayées. La lecture et la création de commande libèrent aussi les réservations échues. |

Les verrous sont toujours pris dans le même ordre (ventes, puis lignes `inventory` triées par produit) pour éviter les interblocages, et chaque mouvement est écrit dans `stock_movements` (journal vérifiable).

Gestion par les vendeurs :

- La première quantité saisie sur une fiche produit (`PUT /api/collections/products/:id` ou `POST /api/products`) ouvre l'inventaire. Ensuite, modifier la fiche ne touche plus au stock.
- `POST /api/products/:id/stock` : `{ "quantity": 10 }` pour déclarer un stock initial, ou `{ "delta": -2, "reason": "casse" }` pour un ajustement tracé (refusé s'il fait passer le stock sous le réservé).
- Les produits renvoient `stock` (physique), `reserved_stock` et `available_stock` (`null` si le stock est inconnu).

Limites connues : un remboursement ou un litige après expédition ne remet pas le produit en stock automatiquement (ajuster avec `delta` après contrôle du retour), et les remboursements des paiements tardifs sont inscrits au grand livre mais pas envoyés au prestataire.

## Sessions et authentification

- Le jeton d'accès (JWT HS256, émetteur `oodo`, audience `oodo-api`) dure **15 minutes** (`JWT_ACCESS_EXPIRES_IN`). Il ne contient que l'identité et l'identifiant de session `sid`.
- À chaque requête, le serveur relit la session **et le rôle** en base : une déconnexion, une révocation ou un changement de rôle s'appliquent immédiatement, sans attendre l'expiration du jeton.
- `POST /api/auth/login` et `/register` renvoient `{ token, refreshToken, expiresIn, user }`. Le refresh token est aléatoire, **à usage unique**, et seul son hachage SHA-256 est stocké.
- `POST /api/auth/refresh` `{ refreshToken }` échange le refresh token contre une nouvelle paire (rotation atomique). La session expire après `REFRESH_TOKEN_TTL_DAYS` jours d'inactivité (7 par défaut) et au plus tard après `SESSION_MAX_DAYS` jours (30).
- **Réutilisation d'un refresh token déjà utilisé** (au-delà de `REFRESH_GRACE_SECONDS`, 10 s) : toute la session est révoquée, car le jeton a probablement été volé. Deux requêtes simultanées avec le même jeton (deux onglets) reçoivent `409 REFRESH_IN_PROGRESS` sans révocation.
- `POST /api/auth/logout` ferme la session (jeton d'accès et/ou `refreshToken` dans le corps ; idempotent, utilisable avec un jeton expiré). `POST /api/auth/logout-all` ferme toutes les sessions de l'utilisateur.
- Les connexions et inscriptions sont limitées par couple (IP, téléphone) à `AUTH_RATE_LIMIT` tentatives (10 par défaut) par 15 minutes, avec des plafonds plus larges par IP (`AUTH_RATE_LIMIT_IP`) et par téléphone (`AUTH_RATE_LIMIT_PHONE`) ; le renouvellement a sa propre limite.
- Les sessions expirées sont purgées automatiquement.

**Déploiement** : les jetons émis avant cette version (sans `sid`) sont refusés ; chaque utilisateur doit se reconnecter une fois.

Lancer les tests ciblés :

```bash
npm test
```

Les tests PostgreSQL (migrations, réservations, concurrence, parcours complet du serveur) s'activent avec une base vide dédiée aux tests ; chaque exécution crée puis supprime son propre schéma :

```bash
TEST_DATABASE_URL=postgres://postgres:motdepasse@localhost:5432/oodo_test npm test
```

Sans `TEST_DATABASE_URL`, ils sont ignorés (et signalés comme tels).
# Oodo
# Oodo
# Oodo
# Oodo

## Droits d'accès, retraits et journal d'audit

- **Propriété vérifiée sur les données stockées** : boutiques, produits et retraits sont contrôlés
  d'après ce qui est en base, jamais d'après ce que le client déclare. Un vendeur ne peut ni écraser la
  boutique d'un autre, ni modifier ses produits, ni changer le propriétaire d'une boutique. Chaque écriture
  se fait dans une transaction avec verrou par document.
- **Retraits (`payouts`)** : le vendeur ne peut que créer une demande (statut imposé à `demandé`), entière,
  d'au moins 5 000 FCFA et inférieure au solde recalculé par le serveur (ventes libérées, commission déduite
  pour le paiement à la livraison, moins les retraits non refusés). L'administrateur ne peut changer que le
  statut (`payé`, `refusé`, `demandé`) ; un refus libère le montant.
- **Panier** : lignes `{id, q}` validées (produit existant, quantité entière 1–99, 100 lignes max).
- **Journal d'audit** (`audit_logs`, migration 005) : inscriptions, connexions (y compris refusées),
  déconnexions, écritures boutique/produit/retrait et refus. Aucun mot de passe ni jeton n'y figure.
- **Erreurs** : les erreurs 500 renvoient un `errorId` retrouvable dans les logs serveur.
- **Proxy** : `TRUST_PROXY_HOPS=1` derrière nginx pour que l'IP (limitation de débit, audit) soit correcte.
  Délais de connexion PostgreSQL configurables (`PG_*`, voir `.env.example`).

Limites connues : le frontend n'a pas été testé dans un vrai navigateur ; un produit créé sans boutique
reste modifiable par tout vendeur (comportement historique conservé).

## Archivage des produits

Un vendeur n'efface pas un produit, il l'**archive** (`POST /api/products/:id/archive`, `/restore` pour le remettre en vente). Un produit archivé disparaît du catalogue public, ne peut plus être commandé ni mis au panier, mais l'historique des ventes et l'inventaire sont conservés. Seuls sa boutique et les administrateurs le voient encore. Modifier la fiche d'un produit archivé ne le désarchive pas. Table : `product_archives` (migration 007).
