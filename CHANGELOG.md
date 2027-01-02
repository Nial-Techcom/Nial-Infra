# Changelog

## 1.8.0 — licence automatique, mises à jour et liaison chiffrée

- **Licence gratuite, demandée en un clic** : Administration → Licence → remplis nom et e-mail. Quand Nial-Tech accepte, la licence s'installe toute seule. Coller un texte `NIAL1.…` reste possible.
- **Onglet Mises à jour** (serveurs sous licence) : version installée, dernière version, nouveautés et commande à lancer.
- **Signaler un problème** : les administrateurs envoient un bug directement à Nial-Tech (leur texte, la version et l'identifiant d'installation ; aucune donnée de client).
- **Liaison chiffrée** : tout ce que le serveur demande et reçoit est chiffré pour la clé de Nial-Tech, en plus du HTTPS. Une copie du serveur de licences, sans sa clé privée, ne peut ni lire une demande, ni y répondre, ni délivrer de licence.
- **Révocation et rétablissement** pris en compte en 5 minutes environ au lieu de 6 h. Nial-Tech peut régler un message ou le mode autonome pour un seul serveur.
- Chaque contact transmet la version, le numéro d'installation avec sa clé, et le numéro de licence. Le nom et l'e-mail ne partent que lors d'une demande de licence ou d'un signalement.

## 1.7.0 — licence facultative, liaison et messages

- **Plus de blocage après 14 jours** : le serveur s'utilise sans licence, sans limite de durée. Une licence est nécessaire seulement pour **ajouter des équipements** (import compris), **créer des types de matériel** et avoir **plus d'un client par utilisateur**. Une licence expirée ou révoquée ramène à ce mode, sans rien supprimer.
- **État de la liaison avec le serveur de licences** dans Administration → Licence, et bandeau pour les administrateurs quand elle est perdue.
- **Maintenance automatique après 72 h sans contact avec le serveur de licences**, avec ou sans licence, même auto-hébergé. Reprise automatique. `LICENSE_SERVER_URL` vide équivaut à ne jamais le joindre.
- **Mode autonome** : Nial-Tech peut autoriser à distance tous les serveurs à se passer du serveur de licences, puis revenir en arrière.
- **Messages de Nial-Tech** affichés en popup dans toutes les apps (web, desktop, mobile). Réponses signées : un faux serveur ne peut ni afficher de message ni lever la maintenance.

## 1.6.0 — 2026-11-28 — deuxième passe de sécurité

Aucune fonction ne change : le site s'utilise exactement pareil. Seules des protections ont été ajoutées.

- **Réglages e-mail protégés** : changer l'adresse publique ou le serveur SMTP demande maintenant **ton mot de passe** (champ « Ton mot de passe » dans Administration → Général), est refusé pour les hôtes locaux (127.x, 169.254.x…), est journalisé et **prévient les autres administrateurs** par e-mail. Option `LOCK_MAIL_SETTINGS=1` pour les verrouiller complètement une fois configurés.
- **Quotas par client** (5000 équipements, 20 000 liaisons, 500 baies, 500 sites), au plus 4 imports/exports/validations simultanés, 20 par minute et par utilisateur, 100 révisions conservées par client.
- **Noms de ports** : caractères de contrôle refusés (impossible d'injecter des lignes dans une config exportée) et export de configuration plus rapide sur les gros clients.
- **Erreurs SMTP** : le test d'envoi n'expose plus le détail technique du serveur distant.
- **Invitations** : plafond global de 300/jour, le mail indique le nom **et l'e-mail** de la personne qui partage.
- **Dernier administrateur** : deux suppressions simultanées ne peuvent plus supprimer tous les admins. **Verrouiller** un compte coupe aussi définitivement ses anciennes sessions.
- **Rôles** : un technicien qui importe un fichier ne crée plus de sites (propriétaire seulement) ; **restaurer une révision** est réservé au propriétaire.
- **nginx** : liste des proxys de confiance dans `trusted-proxies.conf` (par défaut : adresses privées, donc rien à changer ; à restreindre à ton proxy si d'autres appareils partagent ton réseau).

## 1.5.0 — 2026-11-19 — clients privés et audit de sécurité

- **Chaque personne a ses propres clients, pas de clients communs** : plus personne, **administrateurs compris**, ne voit un client qu'il n'a pas créé ou qu'on ne lui a pas partagé. Les administrateurs gèrent les comptes, le SMTP, le catalogue et la licence, pas les données des clients. Les clients d'avant la 1.3 sont attribués à l'admin le plus ancien (migration `005`) ; supprimer un compte transmet ses clients partagés à un membre éditeur, sinon les supprime.
- **Audit de sécurité** (détail dans `SECURITY.md`) : plafonds d'envoi des invitations (30/jour par compte, 5/jour par destinataire) et d'une réinitialisation de mot de passe toutes les 5 minutes par compte, journal de sécurité des actions sensibles, mot de passe limité à 72 caractères, conteneur serveur en lecture seule.

## 1.4.0 — 2026-11-18 — comptes simplifiés et verrouillage

- **Tout nouvel inscrit est un utilisateur normal** : il n'a accès ni à l'Administration ni à la liste des utilisateurs, voit uniquement **ses propres clients** et ceux qu'on lui **partage**, et peut en créer (son premier écran lui propose de créer son premier client).
- **L'administrateur ne gère plus les rôles** (pour éviter les erreurs) : dans « Utilisateurs » il voit seulement le **nom et l'e-mail**. Il ne peut plus définir de mot de passe ni de rôle à la place de quelqu'un ; il peut **renvoyer un lien de réinitialisation du mot de passe** (envoyé uniquement par e-mail à la personne, jamais affiché à l'admin ; le SMTP doit être configuré), **supprimer** un compte, et **verrouiller / déverrouiller** un compte.
- **Verrouiller un compte** : connexion refusée (« Compte verrouillé ») et sessions ouvertes coupées immédiatement, sans rien supprimer ; le déverrouiller rétablit l'accès. Un admin ne peut pas verrouiller son propre compte, et un compte verrouillé ne reçoit pas de mail de réinitialisation.
- Migration `004_user_lock` automatique. API : `POST /users/:id/lock|unlock|send-reset` ; `GET /users` ne renvoie plus de rôle ; `PATCH /users/:id` ne modifie que le nom.

## 1.3.0 — 2026-11-17 — partage de clients

- **Chaque utilisateur a ses propres clients** : tout compte peut créer ses clients (il en est le *propriétaire*), les renommer, les supprimer et gérer leurs sites. Les noms ne doivent être uniques que parmi ses propres clients.
- **Partager un client** (bouton « Partager » à côté du client, web et desktop) : on saisit l'e-mail de la personne et on choisit **Peut modifier** ou **Lecture seule**. La personne reçoit un e-mail indiquant *qui* partage *quel* client et avec quels droits ; en acceptant (avec son compte ou en en créant un), le client est **ajouté à ses données**. Le propriétaire peut changer les droits, retirer l'accès ou annuler l'invitation à tout moment.
- Une personne avec qui un client est partagé peut le **quitter** elle-même. Seuls le propriétaire et les administrateurs peuvent partager, renommer ou supprimer un client ; un client partagé en modification n'ouvre pas ces droits.
- Mobile : tout le monde peut créer un client ; les clients partagés sont repérés (« lecture seule » / « partagé avec toi »). Le partage lui-même se fait depuis le web ou le desktop.
- Migration `003_client_owner` automatique (les clients existants n'ont pas de propriétaire : ils restent gérés par les administrateurs). Les e-mails nécessitent le SMTP configuré (Administration → E-mail) ; sinon le lien d'invitation est affiché pour être envoyé à la main.

## 1.2.0 — 2026-11-16 — licences

- **Licence obligatoire** : chaque serveur démarre avec **14 jours d'essai**, puis l'API répond `402` tant qu'aucune licence valide n'est installée (connexion, `/health` et écrans de licence restent accessibles ; **aucune donnée n'est supprimée**).
- Licence = texte signé **Ed25519** lié à l'identifiant d'installation ; vérification hors ligne par la clé publique embarquée + **vérification en ligne** auprès du serveur de licences (révocation possible, tolérance de 30 jours si ce serveur est injoignable).
- Administration → onglet **Licence** (web, desktop) et écran de blocage (web, desktop, mobile) : demande par e-mail à contact@nial-tech.com avec l'identifiant d'installation, installation de la licence reçue.
- Le serveur de licences est un **projet séparé et privé** (`Nial-Infra-Licensing`). Voir `docs/LICENSING.md`.

## 1.1.0 — 2026-11-10 — version de sécurité

### Ajouts de dernière minute
- Les applications (web, PC, mobile) ne fonctionnent **pas hors ligne** : si le serveur ne répond pas, un écran bloquant « Serveur injoignable » s'affiche et l'app reprend toute seule dès qu'il revient. Aucune donnée n'est conservée sur l'appareil.
- `scripts/update.sh` : mise à jour automatique du serveur (sauvegarde, retour arrière automatique, programmation nocturne).

### Sécurité (voir SECURITY.md pour le détail)
- nodemailer 6 → 10.5 (20+ CVE), Electron 33 → 45, electron-builder 25 → 26, Node 20 → 22 LTS dans les images Docker.
- Anti force brute **par compte** ; les anciennes sessions sont coupées à tout changement de mot de passe.
- En production, refus de créer l'admin avec le mot de passe d'exemple.
- nginx : CSP stricte et en-têtes de sécurité, `X-Forwarded-For` non falsifiable ; API en `no-store`, plafond global de requêtes.
- SMTP : TLS obligatoire sur le port 587 ; Electron : IPC vérifié, permissions refusées ; alerte sur `http://` public ; journal d'audit des mots de passe consultés.
- 2ᵉ passe : refus des secrets d'exemple en production, zod 4, durcissement de `update.sh` et de Docker.
- 19 nouveaux tests de sécurité (IDOR sur 23 routes, jetons falsifiés, injection SQL, CSV, limites).

### Nouveautés (depuis 1.0.0)
- Mot de passe oublié, création de compte, invitations par e-mail à un client, rôles par client.
- Panneau Administration : SMTP, adresse publique, catalogue d'équipements.
- Vue Baies (rack) et vue Schéma sur les mêmes données ; câbles Ethernet (noir) et fibre (orange).

### Mise à jour
Suis `docs/UPDATE.md`. Aucune migration supplémentaire par rapport à 1.0.x + comptes/baies : la migration `002` s'applique seule. Si tu utilises `create-admin`, le mot de passe doit maintenant faire 10 caractères minimum. Après la mise à jour, tout le monde devra se reconnecter une fois si le mot de passe a changé entre-temps.

## 1.0.0
Première version : API PostgreSQL, web, desktop (Windows/macOS), mobile (Android/iOS).
