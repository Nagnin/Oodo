# Oodo

Marketplace Oodo avec une interface statique et un backend Node.js/PostgreSQL.

## Architecture

```text
frontend/  Interface HTML/CSS/JS et images, servie par Nginx ou par le backend
backend/   API Express, migrations PostgreSQL et scripts serveur
nginx/     Configuration Nginx de production (modèle)
```

## Démarrage Docker

Avec Docker Desktop ou Docker Engine installé :

```bash
docker compose up --build -d
```

Ouvrir http://localhost:4173.

Vérifier les services :

```bash
docker compose ps
curl http://localhost:4173/api/health
```

Arrêter :

```bash
docker compose down
```

Pour supprimer aussi les données PostgreSQL :

```bash
docker compose down -v
```

Le frontend et le backend sont servis ensemble par le conteneur `app`. PostgreSQL utilise un volume persistant `oodo-postgres`.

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
DATABASE_URL=postgresql://oodo:oodo@localhost:5432/oodo
JWT_SECRET=<votre-secret-jwt-min-32-caracteres>
JWT_REFRESH_SECRET=<votre-secret-refresh-min-32-caracteres>
JWT_ACCESS_EXPIRES_IN=15m
JWT_REFRESH_EXPIRES_IN=7d
CORS_ORIGIN=*
NODE_ENV=development
```

**En production**, `JWT_SECRET` et `JWT_REFRESH_SECRET` sont obligatoires (≥ 32 caractères, non connus par défaut), et `CORS_ORIGIN` doit lister les domaines autorisés (pas de `*`). Le serveur refuse de démarrer si la configuration est invalide.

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
| `GET` | `/api/orders` | Commandes de l’utilisateur | Oui |
| `POST` | `/api/orders` | Créer une commande | Oui |
| `GET` | `/api/carts/me` | Panier de l’utilisateur | Oui |
| `PUT` | `/api/carts/me` | Mettre à jour le panier | Oui |
| `GET` | `/api/collections/:collection` | Lire une collection | Selon collection |
| `PUT` | `/api/collections/:collection/:id` | Mettre à jour un document | Oui (selon propriété) |

La migration PostgreSQL est lancée automatiquement au démarrage Docker. L’inscription et la connexion utilisent le téléphone et un mot de passe (8 caractères minimum). Les commandes sont enregistrées dans PostgreSQL et associées au compte connecté.

Les moyens Mobile Money et carte restent des choix enregistrés : aucun paiement réel n’est déclenché tant qu’un prestataire de paiement n’est pas configuré. Les commandes correspondantes restent en attente de paiement.

## Mise en production

Consulter `PRODUCTION.md` pour la checklist de déploiement, la configuration Nginx (SSL, reverse proxy) et les variables d’environnement obligatoires.

## Licence

© 2026 Oodo. Tous droits réservés.
