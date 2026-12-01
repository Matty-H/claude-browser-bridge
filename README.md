# claude-browser-bridge

Pont de navigation à deux navigateurs :

- un **esclave** : un Chromium piloté par Playwright (`slave.js`) ;
- un **relais** : un petit serveur local (`server.js`) qui affiche un miroir de la page de l'esclave et lui transmet des commandes ;
- un **maître** : votre navigateur habituel (par exemple Chrome avec l'extension Claude), qui lit le miroir et envoie les commandes.

```
maître (navigateur)  ──HTTP──▶  relais (127.0.0.1:3000)  ◀──WebSocket──  esclave (Chromium/Playwright)
```

> **Avertissement de sécurité.** Cet outil donne le contrôle complet d'un navigateur, y compris l'exécution de JavaScript arbitraire (`evaluate`). Lisez la section [Sécurité](#sécurité) avant de l'utiliser, et ne l'exposez jamais sur un réseau.

## Installation

Node.js 18 ou plus récent.

```sh
npm install        # installe aussi le Chromium de Playwright
```

## Utilisation

Dans un premier terminal, lancez le relais :

```sh
npm run server
```

Il affiche une URL contenant un jeton, de la forme `http://localhost:3000/?token=…`. Ouvrez-la dans le navigateur maître : le jeton est déposé dans un cookie et disparaît de la barre d'adresse.

Dans un second terminal, lancez l'esclave :

```sh
npm run slave
```

L'esclave lit le jeton dans le fichier `.bridge-token` écrit par le relais. Relancer le relais génère un nouveau jeton : il faut alors rouvrir l'URL affichée.

### Variables d'environnement

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `PORT` | `3000` | Port du relais (toujours sur `127.0.0.1`). |
| `BRIDGE_TOKEN` | aléatoire | Fixe le jeton au lieu d'en générer un à chaque démarrage. |
| `RELAY_WS` | `ws://127.0.0.1:3000/relay` | Adresse du relais vue par l'esclave. |
| `START_URL` | `about:blank` | Page ouverte par l'esclave au démarrage. |
| `HEADLESS` | non défini | `1` pour lancer l'esclave sans fenêtre. |

## Commandes

Une commande est un objet JSON, saisi dans le formulaire de la page miroir ou envoyé à l'API.

| Action | Paramètres |
| --- | --- |
| `goto` | `url` (http ou https uniquement), `timeout?` |
| `click` | `selector`, `timeout?` |
| `type` | `selector`, `text`, `clear?`, `delay?` |
| `press` | `selector`, `key` |
| `waitForSelector` | `selector`, `timeout?` |
| `scroll` | `selector` |
| `evaluate` | `script` (expression JavaScript évaluée dans la page) |
| `screenshot` | aucun |

Dans le miroir, les attributs `id` et `name` de la page cible sont renommés en `data-id` et `data-name`. Un élément affiché avec `data-id="login"` se cible donc avec le sélecteur `#login` côté esclave.

### API

```sh
TOKEN=$(cat .bridge-token)

curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3000/api/state

curl -X POST http://127.0.0.1:3000/api/command \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"action":"goto","url":"https://example.com"}'
```

- `GET /api/state` renvoie `{ url, title, html, updatedAt }` (HTML déjà nettoyé).
- `POST /api/command` renvoie `{ ok, result?, error? }`. Seul `application/json` est accepté.

## Sécurité

### Protections en place

- Le relais n'écoute que sur `127.0.0.1`.
- Toutes les routes et le WebSocket exigent le jeton (cookie `HttpOnly` / `SameSite=Strict`, ou en-tête `Authorization: Bearer`).
- L'en-tête `Host` est vérifié (contre le DNS rebinding), ainsi que `Origin` sur les requêtes d'écriture (contre le CSRF).
- Le WebSocket `/relay` refuse toute connexion provenant d'une page web.
- Le HTML de la page cible est nettoyé avant affichage (ni script, ni style, ni formulaire, ni cadre), et une Content-Security-Policy à nonce bloque tout script non émis par le relais.
- `goto` n'accepte que des URL `http(s)`.

### Risques qui restent, à connaître

- **Injection de prompt.** Le miroir montre du contenu web arbitraire sur une page `localhost`. Si un agent IA lit ce miroir, une page hostile peut y glisser des instructions qui semblent venir de vous. Ne laissez pas un agent piloter le pont sans surveillance sur des sites non fiables, surtout avec `evaluate`.
- **Contournement des permissions par site.** L'agent du navigateur maître ne voit que `localhost`, mais agit en réalité sur le site ouvert dans l'esclave. Les garde-fous par site de votre extension ne s'appliquent donc pas : c'est à vous de décider où l'esclave a le droit d'aller.
- **Sessions de l'esclave.** Toute personne disposant du jeton agit avec les comptes connectés dans l'esclave. Ne partagez ni le jeton ni `.bridge-token`.
- **Historique en clair.** Les 20 dernières commandes, texte tapé compris (donc les mots de passe), sont affichées sur la page miroir et gardées en mémoire jusqu'à l'arrêt du relais.
- **Images distantes.** Le miroir charge les images de la page cible depuis le navigateur maître, ce qui révèle votre adresse IP aux serveurs concernés.
- **La confirmation est une aide, pas une barrière.** La boîte de confirmation des actions à effet de bord n'existe que dans le formulaire ; l'API exécute directement toute commande authentifiée.
- **Pas d'accès distant.** Aucun chiffrement n'est prévu. Pour un usage à distance, passez par un tunnel SSH plutôt que d'ouvrir le port.

Respectez les conditions d'utilisation des sites que vous automatisez.
