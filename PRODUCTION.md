# Mise en production — Oodo

Checklist et procédures pour déployer Oodo en environnement de production réelle.

## 1. Prérequis

- Docker et Docker Compose installés.
- Un nom de domaine (ex. `oodo.ci`) avec un certificat SSL/TLS valide.
- Une instance PostgreSQL accessible (ou le conteneur `postgres` fourni).
- Les variables d’environnement de production définies (voir section 3).

## 2. Variables d’environnement obligatoires

Créer un fichier `.env` à la racine du projet (non committé, présent dans `.gitignore`) :

```bash
# Application
PORT=4173
NODE_ENV=production

# Base de données
DATABASE_URL=postgresql://oodo:<mot_de_passe_fort>@postgres:5432/oodo

# JWT - OBLIGATOIRE, générer des secrets uniques (32+ caractères)
JWT_SECRET=<votre-secret-jwt-min-32-caracteres>
JWT_REFRESH_SECRET=<votre-secret-refresh-min-32-caracteres>

# Durées de vie des tokens
JWT_ACCESS_EXPIRES_IN=15m
JWT_REFRESH_EXPIRES_IN=7d

# CORS - Origines autorisées en production (pas de '*')
CORS_ORIGIN=https://oodo.ci,https://www.oodo.ci
```

**Règle absolue** : ne jamais commettre le fichier `.env`. Utiliser `.env.example` comme modèle.

## 3. Génération des secrets JWT

Exemple de commande pour générer un secret fort :

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Répéter pour `JWT_SECRET` et `JWT_REFRESH_SECRET` (deux valeurs différentes).

## 4. Démarrage en production

```bash
# Construire et démarrer tous les services
docker compose up --build -d

# Vérifier l'état des services
docker compose ps

# Tester le point de santé
curl https://oodo.ci/api/health
```

Le serveur **refusera de démarrer** si :
- `JWT_SECRET` est absent, faible (< 32 car.) ou connu par défaut ;
- `CORS_ORIGIN` est absent ou `*` en production.

## 5. Configuration Nginx (reverse proxy)

Le fichier `nginx/oodo.conf` fournit un modèle de configuration pour un reverse proxy Nginx devant le conteneur `app`, avec terminaison SSL.

Adaptez les chemins des certificats SSL et le nom de domaine avant déploiement.

## 6. Base de données

- La migration s’exécute automatiquement au démarrage via le service `migrate`.
- Le volume `oodo-postgres` persiste les données entre les redémarrages.
- Pour sauvegarder :

```bash
docker compose exec postgres pg_dump -U odoo odoo > backup_$(date +%F).sql
```

## 7. Checklist de sécurité avant mise en ligne

- [ ] `JWT_SECRET` et `JWT_REFRESH_SECRET` sont uniques et ≥ 32 caractères.
- [ ] `CORS_ORIGIN` liste uniquement les domaines de production (pas de `*`).
- [ ] `NODE_ENV=production`.
- [ ] Certificat SSL/TLS valide installé sur Nginx.
- [ ] `Strict-Transport-Security` activé (HSTS).
- [ ] Sauvegarde de la base de données testée.
- [ ] Aucun secret en dur dans le code source.
- [ ] `.env` est absent du dépôt Git (présent dans `.gitignore`).
- [ ] Les documents légaux (CGU, confidentialité) ont leurs sections « à compléter » remplies.
- [ ] Tests d’intégration réussis avec une base de données réelle.

## 8. Arrêt et maintenance

```bash
# Arrêt propre
docker compose down

# Arrêt et suppression des volumes (perte des données PostgreSQL)
docker compose down -v

# Mise à jour
docker compose pull
docker compose up --build -d
```

## 9. Contacts et support

Pour toute question relative à la sécurité ou au déploiement, consulter `SECURITY.md` ou contacter l’équipe technique via les canaux définis dans les CGU.
