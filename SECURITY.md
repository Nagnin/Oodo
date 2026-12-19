# Sécurité — Oodo

Ce document décrit le dispositif de sécurité de la plateforme Oodo (marketplace e-commerce Côte d’Ivoire / Afrique). Il est destiné aux développeurs, aux auditeurs de sécurité et aux équipes d’exploitation.

## 1. Authentification et gestion des sessions

### 1.1 Identifiants
- **Canaux d’authentification** : numéro de téléphone (format international `+225XXXXXXXXX`) + mot de passe.
- **Hachage des mots de passe** : `bcryptjs`, facteur de coût 12.
- **Longueur minimale du mot de passe** : 8 caractères.
- **Rôle utilisateur** : `buyer`, `vendor`, `admin` (stocké en base de données PostgreSQL, colonne `users.role`).

### 1.2 JWT (JSON Web Token)

#### Création
Un paire de tokens est émise à l’inscription et à la connexion :

| Token | Usage | Durée de vie par défaut | Stockage |
|-------|-------|------------------------|----------|
| **Access token** | Appels API authentifiés | 15 minutes | Mémoire du navigateur (`localStorage`) |
| **Refresh token** | Renouvellement de l’access token | 7 jours | Mémoire du navigateur (`localStorage`) |

#### Claims de l’access token
```
{
  "sub": "<id utilisateur UUID>",
  "role": "<buyer|vendor|admin>",
  "phone": "<numéro de téléphone>",
  "iss": "oodo",
  "aud": "oodo-api",
  "iat": <timestamp>,
  "jti": "<identifiant unique du token>"
}
```

#### Vérification
- Algorithme forcé : **HS256** uniquement.
- Claims validés : `iss` (= `oodo`), `aud` (= `oodo-api`).
- Chaque requête authentifiée vérifie également que le `jti` n’est pas présent dans la table `revoked_tokens` (révocation de session).

#### Secret JWT
- `JWT_SECRET` est **obligatoire** et lu uniquement depuis l’environnement.
- Aucun fallback par défaut n’est accepté dans le code.
- En production (`NODE_ENV=production`), le serveur **refuse de démarrer** si :
  - `JWT_SECRET` est absent ou vide ;
  - `JWT_SECRET` vaut une valeur connue/interdite (`change-this-secret-in-production`, `development-secret`, `change-me-with-a-strong-secret-min-32-chars`, etc.) ;
  - `JWT_SECRET` fait moins de 32 caractères.

#### Renouvellement (refresh token)
- Endpoint : `POST /api/auth/refresh`.
- Le refresh token est stocké en base (table `refresh_tokens`) sous forme hachée (SHA-256), avec son `jti`, son utilisateur et sa date d’expiration.
- **Rotation** : à chaque renouvellement, l’ancien refresh token est révoqué et un nouveau est émis (usage unique).
- Si un refresh token est révoqué, volé ou expiré, le renouvellement est refusé (401).

### 1.3 Révocation des sessions

| Endpoint | Description | Authentification requise |
|----------|-------------|--------------------------|
| `POST /api/auth/logout` | Révoque l’access token courant et le refresh token fourni | Oui (access token) |
| `POST /api/auth/logout-all` | Révoque tous les refresh tokens de l’utilisateur (tous les appareils) | Oui (access token) |

- Les tokens révoqués sont inscrits dans la table `revoked_tokens` avec leur `jti`, l’utilisateur, la raison et une date d’expiration.
- Le middleware `authRequired` consulte `revoked_tokens` avant d’autoriser l’accès à une route protégée.

### 1.4 Rate limiting

| Catégorie de routes | Seuil | Fenêtre | Par |
|---------------------|-------|---------|-----|
| Toutes les routes API | 100 requêtes | 1 minute | Adresse IP |
| Routes mutantes (POST/PUT/DELETE) | 30 requêtes | 1 minute | Adresse IP |
| Authentification (`register`, `login`) | 10 requêtes | 1 minute | Adresse IP |

Le dépassement du seuil retourne une réponse HTTP `429 Too Many Requests`.

## 2. Contrôle d’accès et permissions

### 2.1 Rôles
- `buyer` : peut consulter le catalogue, passer des commandes, gérer son panier et son profil.
- `vendor` : peut créer et modifier ses propres produits et sa boutique, consulter ses commandes et ses ventes.
- `admin` : accès complet (toutes les collections, litiges, retraits, configuration, publicité).

### 2.2 Règle de propriété
Un utilisateur ne peut modifier qu’une ressource qui lui appartient :
- **Produit** : vérification via `products.shop_id` → `shops.owner_id` (colonne SQL, pas le JSON client).
- **Boutique** : vérification via `shops.owner_id`.
- **Commande** : vérification via `orders.buyer_id`.
- **Panier** : lié à `carts.user_id`.

Les middlewares `requireRole(...)` et `requireOwnership(...)` sont appliqués sur les routes sensibles.

### 2.3 Routes protégées
Toutes les routes mutantes (`POST`, `PUT`, `DELETE`) sous `/api` sont protégées par l’authentification JWT et, le cas échéant, par le contrôle de rôle et de propriété.

## 3. Headers de sécurité HTTP

Chaque réponse HTTP inclut les headers suivants :

| Header | Valeur | Objet |
|--------|--------|-------|
| `X-Content-Type-Options` | `nosniff` | Empêche le MIME-sniffing |
| `X-Frame-Options` | `DENY` | Empêche le clickjacking |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Limite l’information de référent |
| `Content-Security-Policy` | `default-src 'self'; script-src 'self' https://fonts.googleapis.com; style-src 'self' https://fonts.googleapis.com; img-src 'self' data: https:; connect-src 'self'; font-src 'self' https://fonts.gstatic.com;` | Restreint les sources de contenu |
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` | HSTS, uniquement en production (HTTPS) |

## 4. Protection contre les attaques courantes

| Attaque | Mesure de protection |
|---------|---------------------|
| Injection SQL | Requêtes paramétrées (`pg` `$1`, `$2`, etc.), aucune concaténation de chaîne dans les requêtes |
| XSS (stocké) | Sanitisation récursive du corps des requêtes (suppression des caractères de contrôle, troncature à 500 caractères) |
| CSRF | Absence de cookie d’authentification ; les tokens JWT sont stockés côté client et envoyés manuellement en header `Authorization` |
| CORS abusif | Origine configurable via `CORS_ORIGIN` ; refus de démarrage en production si `*` ou absent |
| DoS par requêtes massives | Rate limiting général et par catégorie de route |
| Stack trace fuite | En production, les erreurs sont loggées avec un ID d’erreur ; un message générique est retourné au client |
| Connexions zombie (DB) | Pool PostgreSQL avec `connectionTimeoutMillis` et `idleTimeoutMillis` |

## 5. Journal d’audit

La table `audit_logs` enregistre les actions sensibles :

| Colonne | Description |
|---------|-------------|
| `id` | UUID |
| `user_id` | Utilisateur ayant initié l’action |
| `action` | Type d’action (`register`, `login`, `logout`, `product_upsert`, `order_create`, `collection_upsert`, …) |
| `resource` | Type de ressource (`users`, `products`, `orders`, `collection_docs`, …) |
| `resource_id` | Identifiant de la ressource |
| `ip` | Adresse IP du client (via `trust proxy` derrière Nginx) |
| `created_at` | Horodatage |

Index sur `user_id`, `created_at` et `action` pour les requêtes d’audit.

## 6. Base de données

- SGBD : PostgreSQL 16.
- Extensions : `pgcrypto` (génération d’UUID).
- PostgreSQL est uniquement sur un réseau Docker interne et n’expose aucun port en production.
- Le rôle de migration possède le schéma; le rôle applicatif a uniquement les droits DML nécessaires.
- Toutes les tables utilisent des requêtes paramétrées.
- Index créés sur les colonnes fréquemment interrogées (`owner_id`, `buyer_id`, `category`, `expires_at`, etc.).

## 7. Déploiement et variables d’environnement

### Variables obligatoires
| Variable | Description | Contrainte production |
|----------|-------------|----------------------|
| `JWT_SECRET` / `JWT_SECRET_FILE` | Secret de signature des access tokens | ≥ 32 caractères, unique, non connu par défaut |
| `JWT_REFRESH_SECRET` / `JWT_REFRESH_SECRET_FILE` | Secret de signature des refresh tokens | ≥ 32 caractères, distinct du secret access |
| `DATABASE_URL` | Chaîne de connexion locale PostgreSQL (développement) | Obligatoire en développement |
| `PGHOST`, `PGDATABASE`, `PGUSER`, `PGPASSWORD_FILE` | Connexion PostgreSQL via réseau Docker et secret monté | Obligatoires dans Docker |
| `CORS_ORIGIN` | Origines autorisées (séparées par des virgules) | Doit être défini, ne doit pas être `*` |
| `NODE_ENV` | Environnement d’exécution | `production` |

### Refus de démarrage
Le serveur s’arrête avec un message explicite (`exit 1`) si la configuration de sécurité est invalide en production.

## 8. Limites connues

- Les tokens sont stockés dans `localStorage` du navigateur (vulnérable au vol par XSS). Aucun cookie `HttpOnly` n’est utilisé car le frontend est servie séparément (HTML/JS vanilla).
- Aucun prestataire de paiement réel n’est intégré (Mobile Money et carte restent des choix enregistrés, aucun débit déclenché).
- La politique de confidentialité et les CGU contiennent des sections « à compléter » avant ouverture au public.
