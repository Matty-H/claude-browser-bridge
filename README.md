# claude-browser-bridge

> **Proof of concept.** This project is a research and educational proof of concept. It is not a product, is not maintained as one, and is provided "as is", without warranty of any kind. You are solely responsible for how you use it; the author accepts no liability for any use, misuse or damage arising from it. See [Disclaimer](#disclaimer).

A two-browser navigation bridge:

- a **slave**: a Chromium instance driven by Playwright (`slave.js`);
- a **relay**: a small local server (`server.js`) that shows a mirror of the slave's page and forwards commands to it;
- a **master**: your usual browser (for example Chrome with the Claude extension), which reads the mirror and sends the commands.

```
master (browser)  ──HTTP──▶  relay (127.0.0.1:3000)  ◀──WebSocket──  slave (Chromium/Playwright)
```

## Why this exists

Agent harnesses such as the Claude browser extension refuse to open, read or scrape certain URLs: the restriction is enforced by the harness itself, whatever the user asks.

This bridge works around that restriction. The agent in the master browser only ever visits `localhost`; the real site is loaded by a separate Playwright browser, and the agent sees it through the mirror and acts on it through relay commands.

That is the whole point of the tool, and also its main risk: the harness's per-site guardrails no longer apply, so everything they protected you from becomes your responsibility. Read the [Security](#security) section before using it.

> **Security warning.** This tool gives full control of a browser, including arbitrary JavaScript execution (`evaluate`). Never expose it on a network.

## Installation

Node.js 18 or later.

```sh
npm install        # also installs Playwright's Chromium
```

## Usage

In a first terminal, start the relay:

```sh
npm run server
```

It prints a URL containing a token, of the form `http://localhost:3000/?token=…`. Open it in the master browser: the token is stored in a cookie and removed from the address bar.

In a second terminal, start the slave:

```sh
npm run slave
```

The slave reads the token from the `.bridge-token` file written by the relay. Restarting the relay generates a new token, so you have to reopen the printed URL.

The relay's page and log messages are in French.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Relay port (always on `127.0.0.1`). |
| `BRIDGE_TOKEN` | random | Pins the token instead of generating one at each start. |
| `RELAY_WS` | `ws://127.0.0.1:3000/relay` | Relay address as seen by the slave. |
| `START_URL` | `about:blank` | Page the slave opens at startup. |
| `HEADLESS` | unset | `1` to run the slave without a window. |

## Commands

A command is a JSON object, typed into the form on the mirror page or sent to the API.

| Action | Parameters |
| --- | --- |
| `goto` | `url` (http or https only), `timeout?` |
| `click` | `selector`, `timeout?` |
| `type` | `selector`, `text`, `clear?`, `delay?` |
| `press` | `selector`, `key` |
| `waitForSelector` | `selector`, `timeout?` |
| `scroll` | `selector` |
| `evaluate` | `script` (JavaScript expression evaluated in the page) |
| `screenshot` | none |

In the mirror, the target page's `id` and `name` attributes are renamed to `data-id` and `data-name`. An element shown with `data-id="login"` is therefore targeted with the selector `#login` on the slave side.

### API

```sh
TOKEN=$(cat .bridge-token)

curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:3000/api/state

curl -X POST http://127.0.0.1:3000/api/command \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"action":"goto","url":"https://example.com"}'
```

- `GET /api/state` returns `{ url, title, html, updatedAt }` (HTML already sanitized).
- `POST /api/command` returns `{ ok, result?, error? }`. Only `application/json` is accepted.

## Security

### Protections in place

- The relay listens on `127.0.0.1` only.
- Every route and the WebSocket require the token (`HttpOnly` / `SameSite=Strict` cookie, or `Authorization: Bearer` header).
- The `Host` header is checked (against DNS rebinding), and so is `Origin` on write requests (against CSRF).
- The `/relay` WebSocket rejects any connection coming from a web page.
- The target page's HTML is sanitized before display (no script, style, form or frame), and a nonce-based Content-Security-Policy blocks any script not emitted by the relay.
- `goto` only accepts `http(s)` URLs.

### Remaining risks you should know about

- **No per-site guardrails.** Bypassing the harness's URL restrictions is what this tool is for. The agent believes it is on `localhost` while it acts on the site open in the slave, so you alone decide where the slave is allowed to go.
- **Prompt injection.** The mirror shows arbitrary web content on a `localhost` page. A hostile page can plant instructions that look as if they came from you. Do not let an agent drive the bridge unattended on untrusted sites, especially with `evaluate`.
- **Slave sessions.** Anyone holding the token acts with the accounts logged in on the slave. Do not share the token or `.bridge-token`.
- **Plain-text history.** The last 20 commands, typed text included (so passwords too), are shown on the mirror page and kept in memory until the relay stops.
- **Remote images.** The mirror loads the target page's images from the master browser, which reveals your IP address to the servers involved.
- **The confirmation is a convenience, not a barrier.** The confirmation dialog for side-effect actions only exists in the form; the API directly runs any authenticated command.
- **No remote access.** There is no encryption. For remote use, go through an SSH tunnel instead of opening the port.

## Disclaimer

This is a proof of concept, published to demonstrate that a harness's URL restrictions can be sidestepped with a local mirror, and to let others study the technique and its security implications. It is not intended for production use.

- The software is provided "as is", without warranty of any kind, express or implied.
- The author does not endorse and is not responsible for any use of this code, including use that violates a website's terms of service, an AI provider's usage policies, or any applicable law.
- By using it, you accept full responsibility for what you do with it.

A site blocked by your harness may be blocked because its owner does not allow automated access. Check the terms of service and `robots.txt` of the sites you automate, and the usage policies of the agent you plug into the bridge, before using this tool on them.
