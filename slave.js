const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const WebSocket = require('ws');

const RELAY_WS = process.env.RELAY_WS || 'ws://127.0.0.1:3000/relay';
const START_URL = process.env.START_URL || 'about:blank';
const HEADLESS = process.env.HEADLESS === '1';

// Jeton du relais : variable d'environnement, sinon fichier écrit par server.js.
function readToken() {
  if (process.env.BRIDGE_TOKEN) return process.env.BRIDGE_TOKEN;
  try {
    return fs.readFileSync(path.join(__dirname, '.bridge-token'), 'utf8').trim();
  } catch {
    return null;
  }
}

function assertHttpUrl(value) {
  let protocol;
  try {
    protocol = new URL(value).protocol;
  } catch {
    throw new Error('goto : URL invalide');
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error('goto : seules les URL http(s) sont autorisées');
  }
}

(async () => {
  const browser = await chromium.launch({ headless: HEADLESS });
  const page = await browser.newPage();

  let ws;
  let closing = false;

  async function sendSnapshot() {
    try {
      const html = await page.content();
      const title = await page.title();
      ws.send(JSON.stringify({ type: 'snapshot', url: page.url(), title, html }));
    } catch {
      // page en cours de navigation, on retentera au prochain evenement
    }
  }

  function connect() {
    // Relu à chaque tentative : le relais génère un nouveau jeton à chaque démarrage.
    const token = readToken();
    if (!token) {
      console.error('Jeton introuvable : lancez d’abord le relais (npm run server) ou définissez BRIDGE_TOKEN.');
      setTimeout(connect, 2000);
      return;
    }
    ws = new WebSocket(RELAY_WS, { headers: { Authorization: `Bearer ${token}` } });

    ws.on('open', async () => {
      console.log('Connecte au relais :', RELAY_WS);
      if (page.url() === 'about:blank' && START_URL !== 'about:blank') {
        await page.goto(START_URL, { waitUntil: 'domcontentloaded' }).catch((e) => console.error('goto initial:', e.message));
      }
      sendSnapshot();
    });

    ws.on('message', async (data) => {
      let cmd;
      try {
        cmd = JSON.parse(data);
      } catch {
        return;
      }
      const result = { id: cmd.id, type: 'result', action: cmd.action, ok: true };
      try {
        result.result = await runAction(page, cmd);
      } catch (e) {
        result.ok = false;
        result.error = e.message;
      }
      ws.send(JSON.stringify(result));
      sendSnapshot();
    });

    ws.on('close', () => {
      if (closing) return;
      console.log('Relais deconnecte, nouvelle tentative dans 2s...');
      setTimeout(connect, 2000);
    });

    ws.on('error', (e) => console.error('WS erreur:', e.message));
  }

  page.on('load', sendSnapshot);
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) sendSnapshot();
  });

  connect();

  process.on('SIGINT', async () => {
    closing = true;
    await browser.close();
    process.exit(0);
  });
})();

async function runAction(page, cmd) {
  switch (cmd.action) {
    case 'goto':
      assertHttpUrl(cmd.url);
      await page.goto(cmd.url, { waitUntil: 'domcontentloaded', timeout: cmd.timeout || 30000 });
      return null;
    case 'click':
      await page.click(cmd.selector, { timeout: cmd.timeout || 10000 });
      return null;
    case 'type':
      if (cmd.clear) await page.fill(cmd.selector, '');
      await page.type(cmd.selector, cmd.text, { delay: cmd.delay ?? 20 });
      return null;
    case 'press':
      await page.press(cmd.selector, cmd.key);
      return null;
    case 'waitForSelector':
      await page.waitForSelector(cmd.selector, { timeout: cmd.timeout || 10000 });
      return null;
    case 'scroll':
      await page.locator(cmd.selector).scrollIntoViewIfNeeded();
      return null;
    case 'evaluate':
      return await page.evaluate(cmd.script);
    case 'screenshot': {
      const buf = await page.screenshot();
      return buf.toString('base64');
    }
    default:
      throw new Error(`action inconnue: ${cmd.action}`);
  }
}
