# Oodo

Marketplace Oodo avec une interface statique et un backend Node.js/PostgreSQL.

## Demarrage Docker

Avec Docker Desktop ou Docker Engine installe :

```bash
docker compose up --build -d
```

Ouvrir http://localhost:4173.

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

Le frontend et le backend sont servis ensemble par le conteneur `app`. PostgreSQL utilise un volume persistant `oodo-postgres`.

## API principale

- `GET /api/health`
- `POST /api/auth/register`
- `POST /api/auth/login`
- `GET /api/auth/me`
- `GET /api/products`
- `POST /api/products` (authentification vendeur/admin)
- `GET /api/orders` (authentification)
- `POST /api/orders` (authentification)
- `GET /api/carts/me` (authentification)
- `PUT /api/carts/me` (authentification)
- `GET /api/collections/:collection`
- `PUT /api/collections/:collection/:id`

La migration PostgreSQL est lancée automatiquement au démarrage Docker. L'inscription et la connexion utilisent désormais le téléphone et un mot de passe (8 caractères minimum). Les commandes sont enregistrées dans PostgreSQL et associées au compte connecté.

Les moyens Mobile Money et carte restent des choix enregistrés : aucun paiement réel n'est déclenché tant qu'un prestataire de paiement n'est pas configuré. Les commandes correspondantes restent en attente de paiement.
# Oodo
# Oodo
# Oodo
# Oodo
