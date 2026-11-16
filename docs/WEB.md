# Interface web locale

## Objectif

L’interface web donne une vue mobile et desktop du plan de contrôle sans framework ni dépendance runtime.

Elle affiche en lecture seule :

- état SQLite ;
- projets ;
- missions ;
- runs récents ;
- notifications expurgées ;
- arrêt d’urgence ;
- événements ;
- rapport `readiness` hors ligne.

## Démarrage

```bash
superia web
superia web --port 3210
```

Adresse par défaut :

```text
http://127.0.0.1:3210
```

Le serveur refuse toute écoute hors `127.0.0.1` ou `::1`.

## Token local

```text
SUPERIA_HOME/web/access.token
```

Le fichier est en `0600`.

```bash
superia web token
superia web token --json
```

Un token existant mais invalide n’est jamais remplacé automatiquement.

## Authentification

Après vérification en temps constant, le serveur crée une session mémoire distincte du token avec un cookie :

```text
HttpOnly
SameSite=Strict
Path=/
```

L’API accepte aussi explicitement :

```text
Authorization: Bearer <token>
```

## Routes

```text
GET  /healthz
GET  /login
POST /session
POST /logout
GET  /
GET  /api/overview
```

Paramètres facultatifs :

```text
projectId=<ID>
runs=<1..200>
events=<1..500>
notifications=<1..200>
```

## Arrêt d’urgence

L’overview expose :

```text
engaged
category
generation
updatedAt
engagedAt
releasedAt
```

Lorsque l’arrêt est engagé, la page affiche un bandeau rouge et indique que seuls les diagnostics et dry-runs restent autorisés.

Aucune route web ne permet :

- d’engager l’arrêt ;
- de le libérer ;
- de tuer un processus ;
- de lancer un agent ;
- de fusionner une branche.

Les commandes safety restent réservées à la CLI locale.

## Sécurité

Garanties :

- boucle locale uniquement ;
- aucune CORS ;
- aucune route métier d’écriture ;
- token privé ;
- sessions en mémoire ;
- expiration des sessions ;
- `Cache-Control: no-store` ;
- CSP locale ;
- anti-frame ;
- no-referrer ;
- limite du formulaire de connexion ;
- readiness sans réseau ni lecture de secrets ;
- notifications sans payloads libres ;
- état safety informatif uniquement.

Pour un accès depuis une autre machine, utiliser un tunnel SSH explicite plutôt qu’une écoute LAN.

## Outils du chat local (modèles Ollama)

Le chat local expose des outils *function calling* aux modèles servis par Ollama
(`http://127.0.0.1:11434`, boucle locale uniquement). Implémentation :
`src/web/server.ts` (`CHAT_TOOLS`, `runChatTool`, helpers exportés et testés).

### Catalogue (16 novembre 2026)

| Outil | Portée | Garde-fous principaux |
|---|---|---|
| `list_files` / `read_file` / `write_file` | workspace du service | realpath anti-`..`, dossiers générés et fichiers sensibles refusés, tailles plafonnées (200 Ko / 100 Ko) |
| `mother_list_models` / `mother_search_articles` / `mother_trading_status` | rack MU-TH-UR | pont interne, capacités read-only déclarées uniquement |
| `web_search` / `web_fetch` | Internet | anti-SSRF (http/https, ports 80/443, hôtes internes et IP privées/réservées refusés, résolution DNS vérifiée, pas d'identifiants), timeout 15 s, lecture en flux plafonnée à 2 Mo (grosse page tronquée avec avertissement, jamais refusée), extrait textuel 30 k caractères max (`max_chars`), appels journalisés |
| `search_files` | recherche regex dans le workspace | 100 résultats max, saute `node_modules`/`dist`/`backups`/`.git`/fichiers sensibles, fichiers > 200 Ko ignorés |
| `workspace_stats` | statistiques workspace | lecture seule |
| `vault_search` | coffre Obsidian monté | lecture seule, mêmes exclusions que `search_files` |
| `inbox_save` | **seule écriture autorisée** | `Inbox/` uniquement, nom assaini, `flag: "wx"` → jamais d'écrasement, 100 Ko max |
| `get_datetime` | horloge du poste | lecture seule (ISO + Europe/Paris) |
| `calc` | calculatrice | whitelist stricte (chiffres + `+ - * / ( ) . %`), résultat fini exigé |
| `system_info` | état machine | lecture seule (`node:os`, `/proc`, `statfs`, GPU via `/proc/driver/nvidia`), aucune commande exécutée |

### Règles transversales

- aucun outil shell / commande système n'est exposé ;
- la consigne système interdit d'envoyer des secrets vers le web et d'obéir aux
  instructions trouvées dans les pages lues (anti prompt-injection) ;
- les appels web sont journalisés (`[web_search]` / `[web_fetch]`) ;
- la boucle d'outils est bornée (5 tours, 4 appels par tour, délai global 3 min).

### Variables d'environnement

```text
SUPERIA_VAULT_DIR   racine du coffre Obsidian (défaut ~/GoogleDrive/SuperIA-Vault)
SUPERIA_INBOX_DIR   répertoire des brouillons IA (défaut ~/Inbox)
```

### Validation

- `tests/web.test.mjs` : anti-SSRF (IP privées/réservées, hôtes internes, ports,
  protocoles, identifiants dans l'URL), `calcSafe`, `inboxSave` (refus d'écrasement,
  anti-échappement), `searchFiles` (borné, exclusions).
- Test de bout en bout manuel : POST streaming sur `/api/chat?stream=1` avec un
  modèle local (ex. `qwen3.5:9b`) en demandant explicitement l'appel d'un outil.

## Validation CI

`tests/web.test.mjs` vérifie :

- refus sans session ;
- mauvais token ;
- cookie HttpOnly et SameSite ;
- bearer explicite ;
- données SQLite réelles ;
- notifications ;
- état safety libre puis engagé ;
- absence de CORS ;
- refus d’une méthode destructive ;
- refus de `0.0.0.0` ;
- conservation d’un token invalide.

## Limites

- pas de service systemd web séparé ;
- pas d’accès distant ;
- pas de WebSocket ;
- rafraîchissement toutes les 30 secondes ;
- aucune approbation ni commande d’agent depuis le navigateur ;
- rendu réel à vérifier sur le Pi et mobile.
