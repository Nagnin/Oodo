# Mise en production — Oodo

Checklist et procédures pour déployer Oodo en environnement de production réelle.

## 1. Prérequis

- Docker et Docker Compose installés.
- Un nom de domaine (ex. `oodo.ci`) avec un certificat SSL/TLS valide.
- Une instance PostgreSQL accessible (ou le conteneur `postgres` fourni).
- Les variables d’environnement de production définies (voir section 2).

## 2. Secrets et variables obligatoires

Créer localement les fichiers de secrets avant le premier démarrage. Le répertoire
`secrets/` est ignoré par Git :

```bash
mkdir -p secrets
chmod 700 secrets
umask 077
openssl rand -hex 32 > secrets/postgres_admin_password
openssl rand -hex 32 > secrets/db_migrator_password
openssl rand -hex 32 > secrets/db_app_password
openssl rand -hex 32 > secrets/jwt_secret
openssl rand -hex 32 > secrets/jwt_refresh_secret
chmod 644 secrets/*
```

Les cinq secrets sont requis; ne pas réutiliser la même valeur. Les mots de passe
PostgreSQL et les secrets JWT doivent faire au moins 32 caractères. Pour la
production, créer un fichier `.env` non committé avec au minimum :

```dotenv
NODE_ENV=production
CORS_ORIGIN=https://oodo.ci,https://www.oodo.ci
WEB_PORT=8080
JWT_ACCESS_EXPIRES_IN=15m
JWT_REFRESH_EXPIRES_IN=7d
```

Le `.env` ne contient aucun secret. Ne jamais committer `.env` ni `secrets/`.

## 3. Génération des secrets JWT

Exemple de commande pour générer un secret fort :

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Répéter pour `JWT_SECRET` et `JWT_REFRESH_SECRET` (deux valeurs différentes).

## 4. Démarrage en production

```bash
# Construire et démarrer tous les services
docker compose -f docker-compose.yml up --build -d

# Vérifier l'état des services
docker compose -f docker-compose.yml ps

# Tester le point de santé
curl http://127.0.0.1:8080/api/health
```

Le serveur **refusera de démarrer** si :
- un secret JWT manque ou fait moins de 32 caractères ;
- `CORS_ORIGIN` est absent ou `*` en production ;
- les secrets PostgreSQL requis sont absents.

## 5. Développement

Le fichier `docker-compose.dev.yml` ajoute uniquement les réglages de
développement : `NODE_ENV=development`, frontend sur `127.0.0.1:4173` et
PostgreSQL sur `127.0.0.1:5432`. Les secrets restent obligatoires.

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build -d
```

## 6. Réseau et rôles PostgreSQL

- PostgreSQL n’a aucun port publié en production et est relié uniquement au
  réseau Docker interne `data`.
- L’API rejoint `data` et le réseau privé `web`; Nginx frontend ne rejoint que
  `web`. Aucun service applicatif n’utilise le rôle d’administration.
- `oodo_migrator` possède la base et exécute les migrations, sans privilèges
  superutilisateur ni création de rôles.
- `oodo_app` ne peut que lire, insérer, modifier et supprimer les données des
  tables; aucun privilège de création/modification de schéma.
- Les fichiers de secrets sont montés en lecture seule. L’API s’exécute sans
  privilèges root, avec un système de fichiers en lecture seule.

Pour une base existante avec le volume `oodo-postgres`, les scripts
`/docker-entrypoint-initdb.d` ne sont pas rejoués automatiquement. Faire une
sauvegarde, créer les cinq fichiers secrets, démarrer uniquement PostgreSQL puis
exécuter une fois le script de provisionnement (il remplace le mot de passe
admin existant et crée les rôles minimaux) :

```bash
docker compose -f docker-compose.yml up -d postgres
docker compose -f docker-compose.yml exec -T postgres sh /docker-entrypoint-initdb.d/10-init-roles.sh
```

Ne pas supprimer le volume pour contourner cette étape : cela effacerait les
données.

## 7. Configuration Nginx (reverse proxy)

Le fichier `nginx/oodo.conf` fournit un modèle de reverse proxy Nginx sur l’hôte
avec terminaison SSL. Il transmet à `127.0.0.1:8080`, le port local publié par
Compose en production. Adapter les certificats et le nom de domaine.

## 8. Base de données

- La migration s’exécute automatiquement au démarrage via le service `migrate`.
- Le volume `oodo-postgres` persiste les données entre les redémarrages.
- Pour sauvegarder :

```bash
docker compose -f docker-compose.yml exec -T postgres pg_dump -U oodo oodo > backup_$(date +%F).sql
```

## 9. Checklist de sécurité avant mise en ligne

- [ ] Les cinq secrets existent dans `secrets/`, sont uniques et non committés.
- [ ] `JWT_SECRET` et `JWT_REFRESH_SECRET` sont distincts et ≥ 32 caractères.
- [ ] `CORS_ORIGIN` liste uniquement les domaines de production (pas de `*`).
- [ ] `NODE_ENV=production`.
- [ ] Certificat SSL/TLS valide installé sur Nginx.
- [ ] `Strict-Transport-Security` activé (HSTS).
- [ ] Sauvegarde de la base de données testée.
- [ ] Aucun secret en dur dans le code source.
- [ ] `.env` est absent du dépôt Git (présent dans `.gitignore`).
- [ ] Les documents légaux (CGU, confidentialité) ont leurs sections « à compléter » remplies.
- [ ] Tests d’intégration réussis avec une base de données réelle.

## 10. Arrêt et maintenance

```bash
# Arrêt propre
docker compose -f docker-compose.yml down

# Arrêt et suppression des volumes (perte des données PostgreSQL)
docker compose -f docker-compose.yml down -v

# Mise à jour
docker compose -f docker-compose.yml pull
docker compose -f docker-compose.yml up --build -d
```

## 11. Contacts et support

Pour toute question relative à la sécurité ou au déploiement, consulter `SECURITY.md` ou contacter l’équipe technique via les canaux définis dans les CGU.
