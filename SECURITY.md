# Sécurité

## Signaler une vulnérabilité
Ne publiez pas de faille dans une issue publique. Utilisez l'onglet **Security → Report a vulnerability**
du dépôt GitHub, ou contactez directement le propriétaire du dépôt.

## Ce que le serveur garantit
| Sujet | Mécanisme |
|---|---|
| Authentification | Jeton d'accès HS256 de 15 min (`iss=oodo`, `aud=oodo-api`) lié à une session en base, relue à chaque requête ; le rôle vient de la base. |
| Sessions | Refresh token opaque, haché (SHA-256), à usage unique ; réutilisation après rotation = session révoquée. Déconnexion et « déconnecter partout » effectives immédiatement. |
| Mots de passe | bcrypt (coût 12), 8 caractères minimum. |
| Base de données | L'application se connecte avec un rôle PostgreSQL limité (`APP_DB_USER`) : lecture/écriture des données, aucun droit de modifier le schéma, de vider une table ni de lire l'historique des migrations ; le journal d'audit est en ajout seul. Les migrations tournent avec le compte propriétaire (`POSTGRES_USER`). |
| Limitation de débit | `/api/auth/register` et `/login` : trois plafonds par 15 min : `AUTH_RATE_LIMIT` par couple (IP, téléphone) (10 par défaut), `AUTH_RATE_LIMIT_IP` par IP (200) et `AUTH_RATE_LIMIT_PHONE` par téléphone (50). Sur réseau mobile, beaucoup d'utilisateurs partagent une IP : la limite fine est donc par compte visé. Contrepartie : un attaquant qui dépasse 50 essais sur un numéro bloque aussi son propriétaire 15 min. `/refresh` : 60 par 15 min. |
| Propriété | Boutiques, produits, retraits, campagnes : contrôlés d'après les données stockées, sous verrou transactionnel. |
| Argent | Retraits validés côté serveur (montant, solde recalculé, statut) ; ventes, ledger et livraisons non modifiables par l'API générique ; commissions calculées côté serveur. |
| Stock | Inventaire réel + réservations (voir README) : pas de stock négatif, pas de survente, pas de stock inventé. |
| Paiements | Webhooks signés par fournisseur (`*_WEBHOOK_SECRET`), traitement idempotent. |
| En-têtes | `helmet` (CSP avec `unsafe-inline` car la SPA est un fichier unique), CORS limité à `CORS_ORIGINS`. |
| Réinitialisation | Code de 8 caractères émis par un administrateur, haché, valable 30 min, 5 essais, à usage unique ; toutes les sessions de la personne sont fermées à l'utilisation. |
| Audit | Table `audit_logs` : connexions (y compris refusées), écritures sensibles, refus. Aucun secret stocké. |
| Erreurs | Réponse 500 générique + `errorId` ; le détail reste dans les logs serveur. |

## Limites connues (à connaître avant la mise en production)
- La CSP autorise `unsafe-inline` (scripts de la SPA inline) : une faille XSS dans le frontend aurait donc plus d'impact. Sortir les scripts dans des fichiers permettrait une CSP stricte.
- Les jetons sont conservés dans `localStorage` côté navigateur (lisibles par un script injecté).
- Un produit créé sans boutique reste modifiable par tout vendeur (héritage de l'ancien comportement).
- Le journal d'audit n'a pas de politique de rétention : prévoir une purge ou un archivage.
- Pas d'authentification à deux facteurs. Mot de passe oublié : si un fournisseur SMS est configuré (`SMS_PROVIDER`), la personne reçoit un code à usage unique par SMS (réponse identique que le numéro existe ou non, un SMS par minute et 5 par heure et par compte, comptes administrateurs exclus). Sinon, ou en secours, un administrateur génère le code après avoir vérifié l'identité de la personne. Limite connue : le SMS ne vaut que la sécurité du numéro (échange de SIM) ; sans second facteur, c'est le compromis habituel d'une marketplace.
- Le frontend n'a pas de tests automatisés dans un navigateur.

## Secrets
- `JWT_SECRET` : au moins 32 caractères aléatoires (`openssl rand -hex 32`), obligatoire en production, jamais commité. Le changer déconnecte tout le monde.
- Les clés des fournisseurs de paiement et `POSTGRES_PASSWORD` vivent dans `.env` (ignoré par git) ou dans le gestionnaire de secrets de l'hébergeur.
