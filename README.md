# Oodo

Marketplace Oodo avec une interface statique et un backend Node.js/PostgreSQL.

## Architecture

```text
frontend/  Interface HTML/CSS/JS et images, servie par Nginx ou par le backend
backend/   API Express, migrations PostgreSQL et scripts serveur
nginx/     Configuration Nginx de production (modèle)
```

## Démarrage Docker en développement

Avec Docker Desktop ou Docker Engine installé :

```bash
# Créer les secrets locaux décrits dans PRODUCTION.md, section 2.
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build -d
```

Ouvrir http://localhost:4173. La base reste sur le réseau Docker; son port local
est lié à `127.0.0.1:5432` uniquement pour les outils de développement.

Vérifier les services :

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml ps
curl http://localhost:4173/api/health
```

Arrêter :

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml down
```

Pour supprimer aussi les données PostgreSQL :

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml down -v
```

Pour la production, utiliser uniquement `docker-compose.yml` (voir
`PRODUCTION.md`). Son port web est lié à `127.0.0.1:8080` pour être placé
derrière le reverse proxy TLS de l’hôte; PostgreSQL n’a aucun port publié.
PostgreSQL utilise le volume persistant `oodo-postgres`.

## Démarrage local sans Docker

```bash
npm install
npm run dev
```

Les dépendances du workspace `backend` sont installées depuis la racine. Le backend sert automatiquement le frontend depuis `frontend/`. Pour démarrer en mode normal, utiliser `npm start`.

## Variables d’environnement

Créer un fichier `.env` à la racine (non committé, présent dans `.gitignore`), inspiré de `backend/.env.example` :

```bash
PORT=4173
PGHOST=localhost
PGPORT=5432
PGDATABASE=oodo
PGUSER=oodo_app
PGPASSWORD_FILE=./secrets/db_app_password
JWT_SECRET=<votre-secret-jwt-min-32-caracteres>
JWT_REFRESH_SECRET=<votre-secret-refresh-min-32-caracteres>
JWT_ACCESS_EXPIRES_IN=15m
JWT_REFRESH_EXPIRES_IN=7d
CORS_ORIGIN=*
NODE_ENV=development
```

Pour `npm run dev`, les paramètres `PG*` doivent pointer sur votre PostgreSQL
local; `PGPASSWORD_FILE` désigne le fichier du mot de passe du rôle applicatif.
**En production**, les secrets sont fournis au conteneur via des fichiers Docker
dans `secrets/` (jamais dans `.env`); `JWT_SECRET` et `JWT_REFRESH_SECRET`
doivent être distincts, uniques et ≥ 32 caractères. `CORS_ORIGIN` doit lister
les domaines autorisés (pas de `*`). Le serveur refuse de démarrer si la
configuration est invalide.

## Sécurité

Le dispositif de sécurité est détaillé dans `SECURITY.md` :

- Authentification par téléphone + mot de passe (bcryptjs, 8 caractères minimum).
- JWT avec algorithme HS256, claims `iss`/`aud`/`iat`/`jti`, durée de vie courte (15 min par défaut).
- Refresh token avec rotation (stocké en base, usage unique).
- Révocation des sessions (`POST /api/auth/logout`, `POST /api/auth/logout-all`).
- Rate limiting sur toutes les routes API (100 req/min général, 30 req/min mutantes, 10 req/min auth).
- Headers de sécurité HTTP (`X-Content-Type-Options`, `X-Frame-Options`, `CSP`, `HSTS` en production).
- Contrôle d’accès par rôle (`buyer`, `vendor`, `admin`) et par propriété des ressources.
- Journal d’audit des actions sensibles (`audit_logs`).

## API principale

| Méthode | Route | Description | Authentification |
|---------|-------|-------------|------------------|
| `GET` | `/api/health` | Point de santé | Non |
| `POST` | `/api/auth/register` | Inscription (téléphone + mot de passe) | Non |
| `POST` | `/api/auth/login` | Connexion | Non |
| `GET` | `/api/auth/me` | Profil utilisateur connecté | Oui |
| `POST` | `/api/auth/refresh` | Renouvellement de l’access token | Non (refresh token requis) |
| `POST` | `/api/auth/logout` | Déconnexion (révocation du token courant) | Oui |
| `POST` | `/api/auth/logout-all` | Déconnexion de tous les appareils | Oui |
| `GET` | `/api/products` | Catalogue des produits | Non |
| `POST` | `/api/products` | Créer / mettre à jour un produit | Oui (vendeur/admin) |
| `GET` | `/api/orders` | Commandes principales ou commandes vendeur selon le rôle | Oui |
| `POST` | `/api/orders` | Créer une commande multi-vendeurs | Oui (acheteur/admin) |
| `GET` | `/api/carts/me` | Panier de l’utilisateur | Oui |
| `PUT` | `/api/carts/me` | Mettre à jour le panier | Oui |
| `GET` | `/api/collections/:collection` | Lire une collection | Selon collection |
| `PUT` | `/api/collections/:collection/:id` | Mettre à jour un document | Oui (selon propriété) |

La migration PostgreSQL est lancée automatiquement au démarrage Docker. L’inscription et la connexion utilisent le téléphone et un mot de passe (8 caractères minimum). Les commandes sont enregistrées dans PostgreSQL et associées au compte connecté.

## Commandes multi-vendeurs

Un achat crée une commande principale (`orders`), une commande vendeur par
boutique (`vendor_orders`) et des lignes détaillées (`order_items`), dans la
même transaction. La commande principale conserve tous les articles, le total
global et un statut agrégé; chaque commande vendeur garde ses propres articles,
montants et statut indépendant. Les anciennes ventes sont reprises par la
migration PostgreSQL.

L’acheteur et l’administrateur peuvent consulter la commande principale et ses
sous-commandes. La route `GET /api/orders` ne renvoie à un vendeur que les
commandes de ses boutiques et leurs articles; elle ne révèle ni l’adresse
complète, ni les articles des autres vendeurs, ni l’identifiant du compte
acheteur. Les changements de statut d’une sous-commande et le recalcul du statut
global sont enregistrés atomiquement.

## Gestion du stock

Le stock physique (`stock`) est la quantité totale vérifiée. Le stock réservé
(`reserved_stock`) correspond aux réservations actives; le stock disponible
(`available_stock`) retire du stock physique les réservations et les unités déjà
consommées. Les commandes concurrentes verrouillent les produits dans une
transaction PostgreSQL avant de vérifier puis d’enregistrer leurs réservations,
et les variantes sont additionnées par produit.

Les réservations en attente de paiement expirent après 15 minutes. Un paiement
confirmé retire cette échéance; les commandes à la livraison sont réservées sans
expiration automatique. Une annulation avant expédition libère la réservation;
l’expédition la consomme définitivement. Après expédition, une annulation ou un
remboursement ne remet pas automatiquement l’article en stock. Un retour doit
être physiquement vérifié puis ajouté explicitement à la quantité totale. Les
stocks absents ou invalides dans les anciennes fiches ne sont pas vendables;
aucune quantité par défaut n’est inventée. La migration échoue explicitement si
la table des produits contient des stocks négatifs afin qu’ils soient rapprochés
avec l’inventaire réel avant reprise.

Les moyens Mobile Money et carte restent des choix enregistrés : aucun paiement réel n’est déclenché tant qu’un prestataire de paiement n’est pas configuré. Les commandes correspondantes restent en attente de paiement.

## Mise en production

Consulter `PRODUCTION.md` pour la checklist de déploiement, la configuration Nginx (SSL, reverse proxy) et les variables d’environnement obligatoires.

## Licence

© 2026 Oodo. Tous droits réservés.
