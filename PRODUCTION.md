# Mise en production

Architecture fournie : `docker-compose.yml` = PostgreSQL 16 + job `migrate` + `app` (Node) + `frontend` (nginx, SPA + proxy `/api`).
Il faut ajouter devant un proxy HTTPS (`deploy/nginx-tls.conf`) ou utiliser celui de l'hébergeur.

## 1. Variables d'environnement
Créer un fichier `.env` à la racine (jamais commité) :

```
POSTGRES_PASSWORD=<mot de passe fort>
APP_DB_PASSWORD=<autre mot de passe fort, 16 caractères minimum>
JWT_SECRET=<openssl rand -hex 32>
CORS_ORIGINS=https://example.com
PUBLIC_API_URL=https://example.com
PAYMENT_RETURN_URL=https://example.com
TRUST_PROXY_HOPS=2
```

| Variable | Rôle | Défaut |
|---|---|---|
| `POSTGRES_PASSWORD` | mot de passe du propriétaire de la base, utilisé seulement par les migrations (obligatoire) | – |
| `APP_DB_USER` / `APP_DB_PASSWORD` | rôle PostgreSQL limité utilisé par l'application (mot de passe obligatoire, 16 caractères minimum) | `oodo_app` / – |
| `JWT_SECRET` | signature des jetons, ≥ 32 car. (obligatoire) | – |
| `CORS_ORIGINS` | origines autorisées, séparées par des virgules | vide |
| `PUBLIC_API_URL`, `PAYMENT_RETURN_URL` | URLs publiques pour les paiements | vide |
| `TRUST_PROXY_HOPS` | nombre de proxys devant l'app (2 avec `deploy/nginx-tls.conf` + conteneur `frontend`) ; sinon l'IP vue est celle du proxy et la limitation de débit s'applique à tous ensemble | non défini |
| `AUTH_RATE_LIMIT` | tentatives login/inscription par couple (IP, téléphone) et 15 min | 10 |
| `AUTH_RATE_LIMIT_IP` | plafond par IP, tous comptes confondus (réseaux mobiles partagés) | 200 |
| `AUTH_RATE_LIMIT_PHONE` | plafond par téléphone, toutes IP confondues | 50 |
| `JWT_ACCESS_EXPIRES_IN` | durée du jeton d'accès | 15m |
| `REFRESH_TOKEN_TTL_DAYS`, `SESSION_MAX_DAYS`, `REFRESH_GRACE_SECONDS` | durée des sessions | 7, 30, 10 |
| `PASSWORD_RESET_TTL_MINUTES` | validité d'un code de réinitialisation | 30 |
| `UPLOAD_DIR` | dossier des images téléversées (volume Docker `oodo-uploads`, monté sur `/data/uploads`) | `/data/uploads` en Docker |
| `BACKUP_INTERVAL_HOURS` / `BACKUP_KEEP_DAYS` / `BACKUP_PATH` | fréquence, durée de conservation, dossier des sauvegardes | 24 / 14 / volume `oodo-backups` |
| `ALERT_WEBHOOK_URL` / `ALERT_SMS_TO` | où envoyer les alertes de surveillance | – |
| `MONITOR_INTERVAL_SECONDS` / `MONITOR_DISK_MAX_PERCENT` / `MONITOR_BACKUP_MAX_HOURS` | fréquence, seuil disque, âge maximal de la dernière sauvegarde | 60 / 85 / 50 |
| `REQUIRE_TERMS_ACCEPTANCE` / `TERMS_VERSION` | acceptation des conditions exigée à l'inscription ; version enregistrée | `true` / date des textes |
| `WHATSAPP_ACCESS_TOKEN` / `WHATSAPP_PHONE_NUMBER_ID` | API WhatsApp Business (obligatoires ensemble) ; modèles : `WHATSAPP_CODE_TEMPLATE`, `WHATSAPP_ORDER_TEMPLATE`, langue `WHATSAPP_TEMPLATE_LANG` | – |
| `SMS_PROVIDER` | `twilio` (ou `console` en développement) ; vide = pas de SMS | – |
| `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` / `TWILIO_FROM` | identifiants Twilio (requis si `SMS_PROVIDER=twilio`) | – |
| `PG_POOL_MAX`, `PG_CONNECT_TIMEOUT_MS`, `PG_IDLE_TIMEOUT_MS`, `PG_STATEMENT_TIMEOUT_MS` | pool PostgreSQL | 20, 5000, 30000, 30000 |
| `*_API_KEY`, `*_WEBHOOK_SECRET` | fournisseurs de paiement (voir `backend/.env.example`) | vide |

Le port publié par `frontend` (`PORT`, 4173 par défaut) est ouvert sur toutes les interfaces : en production, n'exposez que 80/443 avec le pare-feu de l'hébergeur et laissez le proxy HTTPS joindre ce port en local.

## 2. Premier déploiement
```
docker compose up -d --build     # build, migrations (service migrate), démarrage
docker compose ps                # postgres, app et frontend doivent être « healthy »
curl https://example.com/api/health
```
Les migrations (`backend/db/migrations`) s'exécutent automatiquement avant `app`, dans l'ordre, une seule fois chacune.

## 3. Mise à jour
```
git pull && docker compose up -d --build
```
Sauvegardez la base avant toute mise à jour contenant une nouvelle migration.

## 4. Sauvegardes (indispensable : la base contient les ventes et les soldes)
```
docker compose exec -T postgres pg_dump -U oodo oodo | gzip > oodo-$(date +%F).sql.gz
```
À planifier (cron) et à copier hors du serveur. **Testez la restauration** au moins une fois :
```
gunzip -c oodo-AAAA-MM-JJ.sql.gz | docker compose exec -T postgres psql -U oodo oodo
```

## 5. Surveillance
- `GET /api/health` (utilisé par le healthcheck Docker) ; ajoutez une sonde externe.
- Logs : `docker compose logs -f app`. Une réponse 500 contient un `errorId` : cherchez-le dans les logs.
- Réservations expirées et sessions périmées sont purgées automatiquement par le serveur.
- Journal d'audit : `SELECT * FROM audit_logs ORDER BY id DESC LIMIT 50;`

## 5 bis. Mot de passe oublié
Un utilisateur qui a perdu son mot de passe contacte le support. Un administrateur vérifie son identité, ouvre **Administration → Comptes**, saisit le numéro et génère un code, qu'il communique à la personne. Celle-ci l'entre sur la page « Mot de passe oublié ? ». Le code n'est affiché qu'une fois.

### Réinitialisation par SMS (optionnelle)
Sans configuration, seul le mode « code donné par un administrateur » existe. Pour activer l'envoi automatique, ajouter au `.env` :

```
SMS_PROVIDER=twilio
TWILIO_ACCOUNT_SID=AC...
TWILIO_AUTH_TOKEN=...
TWILIO_FROM=+1555...      # numéro Twilio ou identifiant d'expéditeur
```

Le bouton « Recevoir le code par SMS » apparaît alors sur la page « Mot de passe oublié ? ». Vérifier chez le fournisseur que l'envoi vers la Côte d'Ivoire (+225) est autorisé et quel expéditeur y est accepté. `SMS_PROVIDER=console` (développement seulement, refusé en production) affiche les SMS dans les logs du serveur. Réglages : `SMS_RESET_COOLDOWN_SECONDS` (60), `SMS_RESET_MAX_PER_HOUR` (5). Surveillez la facture SMS : chaque demande valide en envoie un.

### WhatsApp (optionnel, en plus ou à la place du SMS)
Le bouton « Recevoir le code par WhatsApp » apparaît dès que WhatsApp est configuré ; si WhatsApp échoue et que le SMS est configuré, le code est envoyé par SMS automatiquement.

1. Créer un compte **Meta Business**, le faire vérifier (documents de l'entreprise : RCCM), puis ajouter **WhatsApp Business Platform** et un numéro dédié (ne servant plus à WhatsApp personnel).
2. Dans le gestionnaire WhatsApp, créer les modèles de message (langue `fr`) et attendre leur approbation (de quelques minutes à quelques jours) :
   - `oodo_code`, catégorie **Authentification**, avec le bouton « Copier le code » ;
   - `oodo_nouvelle_commande`, catégorie **Utilitaire**, corps : `Nouvelle commande {{1}} : {{2}} article(s), total {{3}} FCFA. Ouvrez Oodo pour la préparer.`
3. Créer un jeton d'accès **permanent** (utilisateur système) et noter l'identifiant du numéro, puis dans `.env` :

```
WHATSAPP_ACCESS_TOKEN=EAAG...
WHATSAPP_PHONE_NUMBER_ID=1234567890
# Facultatif si vous gardez ces noms : WHATSAPP_CODE_TEMPLATE=oodo_code  WHATSAPP_ORDER_TEMPLATE=oodo_nouvelle_commande
```
WhatsApp facture les conversations selon leur catégorie et le pays : vérifiez la grille tarifaire de Meta pour la Côte d'Ivoire avant d'ouvrir. Un message refusé (modèle non approuvé, jeton expiré) apparaît dans **Administration → Erreurs**.

**Surveillance externe (gratuite, incluse).** Le moniteur du compose tourne sur le même serveur : il ne voit rien si le serveur tombe. Le workflow GitHub `uptime` (toutes les 10 minutes) interroge le site depuis l'extérieur. Pour l'activer : dépôt GitHub → Settings → Secrets and variables → Actions → onglet Variables → `SITE_URL` = `https://votre-domaine`. Si le site ou `/api/health/ready` ne répond pas 3 fois de suite, l'exécution échoue et GitHub vous écrit. Limites : GitHub peut retarder les exécutions planifiées de plusieurs minutes et les désactive après 60 jours sans activité dans le dépôt ; pour une alerte plus rapide, doublez avec UptimeRobot ou Better Stack (gratuits, 5 min, SMS/appel) sur la même adresse.

## 5 ter. Images des produits
Les photos ne sont plus stockées dans la base : elles sont vérifiées (contenu réel JPG/PNG/WebP/GIF, 2 Mo maximum, SVG refusé), écrites dans le volume `oodo-uploads` sous le nom de leur empreinte SHA-256, et la base ne garde que l'URL `/uploads/…`. Les images déjà en base sont déplacées automatiquement par le service `migrate` (`npm run images:migrate`, relançable sans risque).

Le service `backup` sauvegarde ce volume avec la base (une sauvegarde de la base seule perdrait les photos). Pour une montée en charge ou plusieurs serveurs, remplacer ce volume par un stockage objet (S3 ou équivalent) : tout passe par `backend/storage/images.js`.

## 5 quater. Sauvegardes et restauration
Le service `backup` (inclus dans `docker-compose.yml`) sauvegarde au démarrage puis toutes les `BACKUP_INTERVAL_HOURS` heures (24) : la base (format PostgreSQL « custom ») et les images, avec empreintes SHA-256. Il garde `BACKUP_KEEP_DAYS` jours (14) et fait une **restauration d'essai** dans une base temporaire après la première sauvegarde puis toutes les 7. Un échec s'affiche dans `docker compose logs backup` (« SAUVEGARDE ÉCHOUÉE » / « VÉRIFICATION ÉCHOUÉE ») et le service passe `unhealthy` si aucune sauvegarde n'a réussi depuis 2 intervalles.

**Où sont les sauvegardes** : par défaut dans le volume Docker `oodo-backups`. Pour les écrire sur un dossier du serveur, mettre `BACKUP_PATH=/srv/oodo-backups` dans `.env`.

**Important : une sauvegarde sur le même serveur ne protège pas d'une perte du serveur.** Activez la copie hors serveur incluse (service `offsite`, basé sur rclone, désactivé par défaut) :
1. Créez un stockage compatible S3 (Backblaze B2, Cloudflare R2, Scaleway, AWS…) et une clé d'accès limitée à ce seul bucket.
2. Dans `.env` : `OFFSITE_DEST=offsite:NOM-DU-BUCKET/oodo`, `RCLONE_CONFIG_OFFSITE_ENDPOINT=https://…` (l'adresse S3 du fournisseur), `RCLONE_CONFIG_OFFSITE_ACCESS_KEY_ID=…`, `RCLONE_CONFIG_OFFSITE_SECRET_ACCESS_KEY=…` (facultatifs : `OFFSITE_KEEP_DAYS=60`, `OFFSITE_INTERVAL_HOURS=24`). Pour un autre type de stockage (SFTP, Drive…), changez `RCLONE_CONFIG_OFFSITE_TYPE` et ajoutez les variables rclone correspondantes.
3. `docker compose --profile offsite up -d offsite`, puis `docker compose logs offsite` doit afficher « Copie hors serveur réussie ».
La copie n'efface jamais le distant d'après le local : seul ce qui a plus de `OFFSITE_KEEP_DAYS` jours est purgé. Les sauvegardes contiennent des données clients : gardez le bucket privé. Testez une restauration depuis la copie distante au moins une fois.

Sauvegarde manuelle immédiate :
```
docker compose exec backup sh /scripts/backup.sh
```
Vérifier qu'une sauvegarde est restaurable (sans toucher à la base réelle) :
```
docker compose exec backup sh /scripts/verify.sh
```
**Restaurer** (remplace la base actuelle ; arrêter l'application d'abord) :
```
docker compose stop app frontend
docker compose exec backup ls /backups                       # choisir un dossier oodo-AAAAMMJJ-HHMMSS
docker compose exec backup sh /scripts/restore.sh /backups/oodo-AAAAMMJJ-HHMMSS --yes
docker compose run --rm migrate                              # rétablit les droits du rôle applicatif
docker compose up -d
```
Sur un serveur neuf : `docker compose up -d postgres`, copier le dossier de sauvegarde dans `BACKUP_PATH`, puis les commandes ci-dessus. Le CI exécute chaque fois une sauvegarde, une vérification et une restauration dans de vrais conteneurs.

## 5 quinquies. Surveillance et suivi des erreurs
**Alertes.** Le service `monitor` vérifie chaque minute : l'API **et la base** (`/api/health/ready`, 503 si la base ne répond pas), le site, la fraîcheur des sauvegardes et l'espace disque. Une panne est annoncée après 2 échecs de suite, avec un message « RÉTABLI » à la reprise et un rappel toutes les 6 h. Canaux (un ou les deux, dans `.env`) :

```
ALERT_WEBHOOK_URL=https://hooks.slack.com/...     # Slack, Discord, Mattermost… (message JSON {text, content})
ALERT_SMS_TO=+2250700000000,+2250500000000        # nécessite SMS_PROVIDER (voir plus haut)
```
Vérifier la configuration : `docker compose run --rm monitor node scripts/monitor.js --test` (envoie un message d'essai).
Sans canal configuré, le service écrit les problèmes dans ses logs (`docker compose logs monitor`) mais ne prévient personne.

**Limite à connaître : un service qui tourne sur le serveur ne peut pas vous prévenir que le serveur lui-même est éteint.** Ajoutez une surveillance externe gratuite (UptimeRobot, Better Stack, etc.) qui appelle `https://votre-domaine/api/health/ready` toutes les 5 minutes.

**Erreurs.** Les exceptions du serveur et les erreurs JavaScript des navigateurs sont conservées 30 jours (table `error_events`, sans donnée personnelle, route sans paramètres) et visibles par l'administrateur dans **Administration → Erreurs**. Chaque erreur serveur porte une référence (`errorId`) affichée aussi à l'utilisateur : demandez-la quand quelqu'un signale un problème.

## 5 sexies. Pages légales et consentement
Les pages **Conditions d'utilisation** (`#cgu`), **Confidentialité** (`#confidentialite`) et **Retours** (`#retours`) sont des brouillons rédigés pour Oodo, **à faire relire par un juriste ivoirien avant l'ouverture**. Les informations de l'exploitant se renseignent en un seul endroit, l'objet `LEGAL` au début de la section « legal » de `frontend/index.html` : `company`, `address`, `rccm`, `nif`, `email` (et, si besoin, `phone`, `returnDays`, `refundDays`). Tant qu'un champ est vide, les pages l'affichent en jaune et le bandeau « Projet à compléter » reste visible ; il disparaît quand tout est rempli.

À l'inscription, la case « J'accepte les conditions… » est obligatoire ; le serveur refuse l'inscription sinon (`REQUIRE_TERMS_ACCEPTANCE`, vrai par défaut) et enregistre la date et la version acceptées (`users.terms_accepted_at`, `users.terms_version`). Quand vous modifiez sensiblement les textes, mettez à jour `LEGAL.version` / `LEGAL.updated` et `TERMS_VERSION` (même date) : les nouvelles inscriptions enregistreront la nouvelle version. Les comptes créés avant cette fonction n'ont pas de preuve enregistrée.

## 5 septies. Alertes de commande aux vendeurs

Quand une commande est confirmée (paiement à la livraison dès la création, paiement en ligne dès la confirmation du paiement), le vendeur reçoit un message : numéro de commande, nombre d'articles, total. Jamais le nom, le téléphone ou l'adresse de l'acheteur.

- Canal : WhatsApp (modèle `oodo_nouvelle_commande`, 3 paramètres : numéro, articles, total) s'il est configuré, sinon SMS ; si WhatsApp est refusé, bascule immédiate sur le SMS. Sans aucun des deux, rien n'est envoyé (les commandes ne sont pas affectées).
- Fiabilité : les alertes passent par une file en base (`notification_outbox`). Une panne du fournisseur n'empêche jamais la commande ; 5 tentatives espacées (1, 4, 9, 16 minutes), puis abandon visible dans l'admin « Erreurs ». Une seule alerte par vente (pas de doublon si le webhook de paiement est rejoué).
- Le vendeur peut couper les alertes dans Paramètres.
- `OUTBOX_INTERVAL_MS` (défaut 15000) règle la fréquence du traitement de la file.

## 5 octies. Emails (SMTP)

Le site peut envoyer des emails par n'importe quel service SMTP (SendPulse, Brevo, Mailgun…). Variables du `.env` (jamais dans le code ni sur GitHub) :
```
SMTP_HOST=smtp-pulse.com
SMTP_PORT=587          # 465 = TLS direct, 587 = STARTTLS
SMTP_USER=...          # identifiant SMTP du service
SMTP_PASSWORD=...      # mot de passe / clé SMTP : à garder secret, à régénérer s'il a fuité
SMTP_FROM=Oodo <no-reply@votre-domaine>
ALERT_EMAIL_TO=vous@exemple.com   # alertes de surveillance (virgules pour plusieurs)
```
Sans `SMTP_HOST`, aucun email n'est envoyé. Usages actuels : alertes de surveillance (`ALERT_EMAIL_TO`) et alertes de nouvelle commande aux vendeurs qui ont renseigné leur email (Paramètres vendeur), en dernier recours après WhatsApp et SMS.

**Domaine obligatoire pour de vrais clients** : l'adresse d'expédition doit appartenir à un domaine vérifié chez le fournisseur (SPF/DKIM). Envoyer « de » une adresse Gmail par un service SMTP est refusé ou classé en spam. Pour des essais, vérifiez une adresse seule chez le fournisseur et envoyez-vous les alertes. Essai de la chaîne : `docker compose run --rm monitor node scripts/monitor.js --test`.

## 6. Liste de contrôle avant ouverture
- [ ] HTTPS actif, `CORS_ORIGINS` = votre domaine exact
- [ ] Objet `LEGAL` rempli (raison sociale, adresse, RCCM, NIF, e-mail) et pages légales relues par un juriste ; déclaration éventuelle auprès de l'ARTCI vérifiée
- [ ] Alerte d'essai reçue (`monitor --test`) et surveillance externe de `/api/health/ready` en place
- [ ] Sauvegardes copiées hors du serveur (`BACKUP_PATH` + rsync/rclone) et une restauration essayée au moins une fois
- [ ] `JWT_SECRET`, `POSTGRES_PASSWORD` et `APP_DB_PASSWORD` forts et différents, `.env` hors dépôt
- [ ] `TRUST_PROXY_HOPS` réglé selon votre chaîne de proxys
- [ ] Sauvegarde automatique + restauration testée
- [ ] Webhooks de paiement configurés avec leurs secrets
- [ ] Paiements testés en environnement sandbox de chaque opérateur
- [ ] Au moins un compte administrateur de secours, et une procédure pour vérifier l'identité avant de générer un code
- [ ] Les limites de `SECURITY.md` sont comprises et acceptées
