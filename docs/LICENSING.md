# Licence de Nial-Infra

Nial-Infra s'utilise **sans licence, sans limite de durée**. Une licence, **gratuite**, délivrée par Nial-Tech (**contact@nial-tech.com**) ouvre les fonctions suivantes :

| | Sans licence | Avec licence |
|---|---|---|
| Voir, modifier, déplacer, supprimer ce qui existe ; liaisons, baies, sites, exports, partage | oui | oui |
| Clients par utilisateur | 1 | illimité |
| Ajouter des équipements (y compris par import de fichier) | non | oui |
| Créer des types de matériel (catalogue) | non | oui |
| Onglet **Mises à jour** (nouvelle version, nouveautés) | non | oui |

Le script `./scripts/update.sh` fonctionne avec ou sans licence : les correctifs de sécurité restent accessibles à tous.

Si une licence expire ou est révoquée, le serveur repasse en mode sans licence : **rien n'est supprimé** et tout l'existant reste utilisable, même au-delà d'un client.

## Demander une licence (administrateur du serveur)

1. Connecte-toi en administrateur → **Administration → Licence**.
2. Remplis **Demander une licence gratuite** (nom ou société, e-mail) et envoie.
3. Dès que Nial-Tech accepte, la licence s'installe toute seule (1 à 5 minutes).

Autre possibilité : écris à contact@nial-tech.com avec l'**identifiant d'installation**, puis colle le texte `NIAL1.…` reçu dans **Installation manuelle**.

## Liaison avec le serveur de licences

Avec ou sans licence, le serveur contacte `LICENSE_SERVER_URL` (par défaut `https://lcsinfra.nial-tech.com`, variable du `.env`) **toutes les 5 minutes**. Sont transmis : la version installée, l'identifiant d'installation avec une clé secrète créée par le serveur (elle prouve que c'est bien lui), et le numéro de la licence. Le nom et l'e-mail ne partent que lors d'une demande de licence. Un **signalement** (Administration → Signaler un problème, avec ou sans licence) envoie le texte écrit, la version, l'identifiant et l'e-mail s'il est donné. L'état est affiché dans **Administration → Licence**, et un bandeau prévient les administrateurs dès que la liaison est perdue.

**Après 72 h sans réponse, le service se met en maintenance**, même auto-hébergé : les apps affichent « Service en maintenance ». Les données restent intactes et tout reprend seul au retour de la liaison (ou tout de suite avec **Vérifier maintenant**). Autorise donc la sortie HTTPS vers ce domaine. Une variable vide équivaut à ne jamais joindre le serveur.

**Mode autonome** : avant un arrêt prolongé du serveur de licences, Nial-Tech peut autoriser tous les serveurs à s'en passer. Chaque serveur reçoit ce réglage à son contact suivant, le garde en mémoire et ne passe plus en maintenance, jusqu'à ce que Nial-Tech le retire (les 72 h repartent alors de zéro). Les limites sans licence ne changent pas.

Nial-Tech peut aussi afficher un message (maintenance, information) dans toutes les apps par cette liaison.

Une révocation ou un rétablissement est pris en compte au contact suivant. La licence est aussi confirmée toutes les 6 h ; sans confirmation pendant 30 jours, elle ne compte plus.

Une licence est liée à **une installation** : si tu réinstalles le serveur avec une base vide, l'identifiant change et il faut en demander une nouvelle. En restaurant une sauvegarde de la base, l'identifiant est conservé.

## Pour Nial-Tech

Voir le README du dépôt privé **Nial-Infra-Licensing** (émission, révocation, déploiement). Résumé : `npm run cli -- issue --customer … --email … --installation <uuid> --days 365`.

## Principe technique

- Licence : `NIAL1.<JSON en base64url>.<signature Ed25519>`. Seule la clé **publique** est dans ce dépôt (`apps/server/src/license/core.ts`) ; la clé privée n'existe que sur le serveur de licences.
- Les réponses du serveur de licences sont elles aussi signées et liées à un nonce : un faux serveur ne peut ni débloquer ni rejouer une réponse.
- Demandes et réponses sont chiffrées pour la clé du serveur de licences, à l'intérieur du HTTPS (X25519 à usage unique, HKDF-SHA256, AES-256-GCM : `apps/server/src/license/seal.ts`). Une copie de ce serveur, ou un proxy qui ouvre le HTTPS, ne voit que l'adresse appelée et des données illisibles. Le **nom de domaine** reste visible sur le réseau (DNS, début de la connexion TLS) : aucun chiffrement applicatif ne peut le cacher.
- Variables : `LICENSE_SERVER_URL` (vide = jamais joint, donc maintenance après 72 h). La clé publique n'est modifiable par variable qu'hors production.

## Limites (honnêteté)

Le code étant auto-hébergé, un client technique peut modifier son propre serveur pour retirer la vérification. La licence est une barrière contractuelle et pratique (fonctions réservées, révocation, support), pas une protection absolue ; elle repose aussi sur la licence légale du dépôt.
