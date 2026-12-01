const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const sanitizeHtml = require('sanitize-html');

const PORT = Number(process.env.PORT) || 3000;
// Le relais n'écoute que sur la boucle locale : il donne le contrôle complet
// d'un navigateur, il ne doit jamais être joignable depuis le réseau.
const HOST = '127.0.0.1';
const COMMAND_TIMEOUT_MS = 15000;
const TOKEN_FILE = path.join(__dirname, '.bridge-token');
const COOKIE_NAME = 'bridge_token';

// Jeton partagé entre le relais, l'esclave et le navigateur maître.
const TOKEN = process.env.BRIDGE_TOKEN || crypto.randomBytes(24).toString('hex');
fs.writeFileSync(TOKEN_FILE, TOKEN + '\n', { mode: 0o600 });
fs.chmodSync(TOKEN_FILE, 0o600);

const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);
const ACTIONS = new Set(['goto', 'click', 'type', 'press', 'waitForSelector', 'scroll', 'evaluate', 'screenshot']);

function tokenMatches(candidate) {
  if (typeof candidate !== 'string') return false;
  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function bearerToken(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  return m ? m[1] : null;
}

function isHttpUrl(value) {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function validateCommand(cmd) {
  if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) return 'la commande doit être un objet JSON';
  if (!ACTIONS.has(cmd.action)) return 'action inconnue';
  if (cmd.action === 'goto' && !isHttpUrl(cmd.url)) return 'goto : seules les URL http(s) sont autorisées';
  return null;
}

const app = express();
app.disable('x-powered-by');

// Protection contre le DNS rebinding : on n'accepte que nos propres noms d'hôte.
app.use((req, res, next) => {
  if (!ALLOWED_HOSTS.has(req.headers.host)) return res.status(403).send('Hôte refusé');
  res.set({
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  });
  next();
});

// Première visite : http://localhost:PORT/?token=… dépose le cookie de session.
app.get('/', (req, res, next) => {
  if (typeof req.query.token !== 'string') return next();
  if (!tokenMatches(req.query.token)) return res.status(401).send('Jeton invalide');
  res.cookie(COOKIE_NAME, TOKEN, { httpOnly: true, sameSite: 'strict', path: '/' });
  res.redirect('/');
});

// Tout le reste exige le jeton (cookie pour le navigateur, Bearer pour les scripts).
app.use((req, res, next) => {
  if (tokenMatches(readCookie(req, COOKIE_NAME)) || tokenMatches(bearerToken(req))) return next();
  if (req.path === '/') {
    return res
      .status(401)
      .send('Non authentifié : ouvrez l’URL avec jeton affichée dans le terminal du relais.');
  }
  res.status(401).json({ ok: false, error: 'non authentifié' });
});

// Anti-CSRF : une requête d'écriture venant d'une autre origine est refusée.
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return res.status(403).json({ ok: false, error: 'origine refusée' });
  }
  next();
});

app.use(express.json());

// --- État partagé -----------------------------------------------------
let slaveSocket = null;
let state = {
  url: null,
  title: null,
  html: '<p><em>En attente de connexion de l’esclave…</em></p>',
  updatedAt: null,
};
let log = []; // historique des dernières commandes envoyées
const pending = new Map(); // id de commande -> { resolve, timer }

// Le contenu de l'esclave est inséré dans la page du relais : il vient de
// sites arbitraires et doit être traité comme hostile.
//  - pas de <script>, <style>, <form>, <iframe> (liste blanche de balises) ;
//  - pas d'attribut style (une page pourrait recouvrir le panneau de commande) ;
//  - id / name sont renommés en data-id / data-name : ils restent lisibles pour
//    écrire des sélecteurs, mais ne peuvent plus détourner getElementById.
function sanitize(html) {
  return sanitizeHtml(html, {
    allowedTags: sanitizeHtml.defaults.allowedTags.concat(['img']),
    allowedAttributes: {
      '*': ['class', 'data-id', 'data-name', 'href', 'src', 'alt', 'title', 'value', 'placeholder', 'type', 'role', 'aria-label', 'target', 'rel'],
    },
    allowedSchemes: ['http', 'https'],
    allowedSchemesByTag: { img: ['http', 'https', 'data'] },
    transformTags: {
      '*': (tagName, attribs) => {
        const out = { ...attribs };
        if (out.id !== undefined) out['data-id'] = out.id;
        if (out.name !== undefined) out['data-name'] = out.name;
        delete out.id;
        delete out.name;
        if (tagName === 'a') {
          out.target = '_blank';
          out.rel = 'noopener noreferrer';
        }
        return { tagName, attribs: out };
      },
    },
  });
}

// --- Canal esclave (WebSocket) -----------------------------------------
const server = app.listen(PORT, HOST, () => {
  console.log(`Relais sur http://localhost:${PORT} (boucle locale uniquement)`);
  console.log(`Ouvrez dans le navigateur maître : http://localhost:${PORT}/?token=${TOKEN}`);
  console.log(`Jeton écrit dans ${TOKEN_FILE} (lu automatiquement par slave.js)`);
});

const wss = new WebSocketServer({
  server,
  path: '/relay',
  verifyClient: ({ req }) => {
    // Un navigateur envoie toujours Origin sur un WebSocket ; l'esclave (Node) non.
    // On refuse donc toute page web, même si elle connaissait le jeton.
    if (req.headers.origin) return false;
    if (!ALLOWED_HOSTS.has(req.headers.host)) return false;
    return tokenMatches(bearerToken(req));
  },
});

wss.on('connection', (ws) => {
  console.log('Esclave connecté.');
  if (slaveSocket && slaveSocket !== ws) slaveSocket.close();
  slaveSocket = ws;

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'snapshot') {
      state = {
        url: typeof msg.url === 'string' ? msg.url : null,
        title: typeof msg.title === 'string' ? msg.title : null,
        html: sanitize(typeof msg.html === 'string' ? msg.html : ''),
        updatedAt: new Date().toISOString(),
      };
      return;
    }

    if (msg.type === 'result' && pending.has(msg.id)) {
      const { resolve, timer } = pending.get(msg.id);
      clearTimeout(timer);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  ws.on('close', () => {
    console.log('Esclave déconnecté.');
    if (slaveSocket === ws) slaveSocket = null;
  });
});

// --- API pour le maître --------------------------------------------------
function sendCommand(cmd) {
  if (!slaveSocket || slaveSocket.readyState !== 1) {
    return Promise.resolve({ ok: false, error: 'esclave non connecté' });
  }
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, error: 'timeout en attendant la réponse de l’esclave' });
    }, COMMAND_TIMEOUT_MS);
    pending.set(id, { resolve, timer });
    slaveSocket.send(JSON.stringify({ ...cmd, id }));
  });
}

app.get('/api/state', (req, res) => res.json(state));

app.post('/api/command', async (req, res) => {
  // JSON uniquement : un formulaire HTML tiers ne peut pas produire ce Content-Type.
  if (!req.is('application/json')) {
    return res.status(415).json({ ok: false, error: 'Content-Type application/json requis' });
  }
  const cmd = req.body;
  const invalid = validateCommand(cmd);
  if (invalid) return res.status(400).json({ ok: false, error: invalid });

  const result = await sendCommand(cmd);
  log.unshift({ ts: new Date().toISOString(), cmd, result });
  log = log.slice(0, 20);
  res.json(result);
});

// --- Page miroir ----------------------------------------------------------
app.get('/', (req, res) => {
  const nonce = crypto.randomBytes(16).toString('base64');
  const logRows = log
    .map(
      (entry) => `<tr>
        <td>${entry.ts}</td>
        <td><code>${escapeHtml(JSON.stringify(entry.cmd))}</code></td>
        <td>${entry.result.ok ? 'OK' : 'ERREUR: ' + escapeHtml(entry.result.error || '')}</td>
      </tr>`
    )
    .join('');
  const lastResultHtml = renderLastResult(log[0]);

  // Défense en profondeur : même si la sanitisation était contournée, seuls les
  // scripts et styles portant ce nonce peuvent s'exécuter.
  res.set(
    'Content-Security-Policy',
    [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      'img-src http: https: data:',
      "connect-src 'self'",
      "form-action 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join('; ')
  );

  res.send(`<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<title>Pont de navigation — miroir esclave</title>
<style nonce="${nonce}">
  body { font-family: system-ui, sans-serif; margin: 0; display: grid; grid-template-columns: 1fr 360px; height: 100vh; }
  #mirror-pane { overflow: auto; padding: 16px; border-right: 1px solid #ccc; }
  #control-pane { overflow: auto; padding: 16px; }
  #meta { font-size: 12px; color: #666; margin-bottom: 8px; word-break: break-all; }
  #mirror { border: 1px dashed #ccc; padding: 8px; overflow: hidden; contain: paint; }
  #mirror img { max-width: 100%; }
  #last-result img { max-width: 100%; }
  textarea { width: 100%; height: 100px; font-family: monospace; }
  table { width: 100%; font-size: 12px; border-collapse: collapse; }
  td { border-bottom: 1px solid #eee; padding: 4px; vertical-align: top; }
  .error { color: #b00020; }
  .examples { font-size: 12px; color: #666; }
</style>
</head>
<body>
  <div id="mirror-pane">
    <div id="meta">${escapeHtml(state.url || '(aucune page)')} — maj ${state.updatedAt || '-'}</div>
    <div id="mirror">${state.html}</div>
  </div>
  <div id="control-pane">
    <h2>Commande</h2>
    <p class="error" id="cmd-error"></p>
    <form id="cmd-form">
      <textarea name="cmd" id="cmd-input" autofocus placeholder='{"action":"screenshot"}'></textarea>
      <button type="submit">Envoyer</button>
    </form>
    <p class="examples">
      Actions : goto{url}, click{selector}, type{selector,text,clear?}, press{selector,key},
      waitForSelector{selector,timeout?}, scroll{selector}, evaluate{script}, screenshot{}
      <br>Le champ est vide par défaut — le texte grisé n'est qu'un exemple, il ne sera pas envoyé si vous ne tapez rien.
      <br>Dans le miroir, les attributs id et name de la page cible apparaissent sous data-id et data-name.
    </p>
    <h2>Dernier résultat</h2>
    <div id="last-result">${lastResultHtml}</div>
    <h2>Historique</h2>
    <table>${logRows}</table>
  </div>
  <script nonce="${nonce}">
    // Actions à effet de bord sur le site cible : on demande confirmation avant envoi.
    const SIDE_EFFECT_ACTIONS = new Set(['click', 'type', 'press', 'goto', 'evaluate']);
    const form = document.getElementById('cmd-form');
    const input = document.getElementById('cmd-input');
    const errorEl = document.getElementById('cmd-error');

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errorEl.textContent = '';
      let cmd;
      try {
        cmd = JSON.parse(input.value);
      } catch {
        errorEl.textContent = 'JSON de commande invalide';
        return;
      }
      if (cmd && SIDE_EFFECT_ACTIONS.has(cmd.action)) {
        if (!confirm('Action avec effet de bord sur le site cible : ' + cmd.action + '. Confirmer ?')) return;
      }
      try {
        const r = await fetch('/api/command', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cmd),
        });
        if (!r.ok) {
          const body = await r.json().catch(() => ({}));
          errorEl.textContent = body.error || 'HTTP ' + r.status;
          return;
        }
        location.reload();
      } catch (err) {
        errorEl.textContent = 'Relais injoignable : ' + err.message;
      }
    });

    // Script du relais lui-même (pas du site cible) : rafraîchit le miroir sans recharger la page.
    // s.html a déjà été sanitisé côté serveur.
    setInterval(async () => {
      try {
        const r = await fetch('/api/state');
        if (!r.ok) return;
        const s = await r.json();
        document.getElementById('mirror').innerHTML = s.html;
        document.getElementById('meta').textContent = (s.url || '(aucune page)') + ' — maj ' + (s.updatedAt || '-');
      } catch {
        // relais momentanément injoignable : on retentera au prochain tick
      }
    }, 2000);
  </script>
</body>
</html>`);
});

function renderLastResult(entry) {
  if (!entry) return '<p class="examples">(aucune commande envoyée)</p>';
  const { cmd, result } = entry;
  if (!result.ok) {
    return `<p class="error">ERREUR (${escapeHtml(cmd.action || '?')}) : ${escapeHtml(result.error || '')}</p>`;
  }
  if (cmd.action === 'screenshot' && typeof result.result === 'string' && /^[A-Za-z0-9+/=]+$/.test(result.result)) {
    return `<img alt="capture" src="data:image/png;base64,${result.result}">`;
  }
  if (result.result !== undefined && result.result !== null) {
    return `<pre>${escapeHtml(JSON.stringify(result.result, null, 2))}</pre>`;
  }
  return '<p>OK (pas de valeur de retour)</p>';
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
