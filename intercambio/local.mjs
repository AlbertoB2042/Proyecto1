// Para probar en tu compu: node local.mjs  →  http://localhost:3000
// Los datos de prueba se guardan en datos-locales.json (bórralo para empezar de cero).
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createApp } from './src/app.mjs';

const FILE = new URL('./datos-locales.json', import.meta.url);
// Un registro por id. Los archivos viejos (un solo registro) se tratan como el del intercambio.
const read = () => {
  if (!existsSync(FILE)) return {};
  const data = JSON.parse(readFileSync(FILE, 'utf8'));
  return data.state ? { intercambio: data } : data;
};

const store = {
  load: async (id = 'intercambio') => read()[id] ?? { state: null, version: 0 },
  save: async (state, version, id = 'intercambio') => {
    const all = read();
    if ((all[id]?.version ?? 0) !== version) return false;
    writeFileSync(FILE, JSON.stringify({ ...all, [id]: { state, version: version + 1 } }));
    return true;
  },
};

const adminKey = process.env.ADMIN_KEY || 'prueba-local';
const app = createApp({ store, adminKey });

// En tu compu no se piden claves (para ver todo rápido): cualquier clave de organizador y cualquier contraseña valen.
// Con CLAVES=1 se comporta como producción.
const SIN_CLAVES = process.env.CLAVES !== '1';
const PIN = '0000';
const handle = async (req) => {
  if (!SIN_CLAVES || req.method !== 'POST') return withAutofill(await app(req));
  let data;
  try { data = JSON.parse(req.body || '{}') ?? {}; } catch { return app(req); }
  if (data.organizer) data.organizer.pin = PIN; // organizador del juego con su cuenta
  else if (req.path.startsWith('/api/admin/')) data.key = adminKey;
  if ('pin' in data) data.pin = PIN;
  const out = await app({ ...req, body: JSON.stringify(data) });
  // Aquí no hay contraseñas: si falla la entrada es porque ese nombre no está en la familia.
  if (req.path === '/api/login' && out.statusCode === 401) {
    return { ...out, body: JSON.stringify({ error: 'Ese nombre no está en la familia. Escribe uno que exista, o usa «Soy nuevo: registrarme».' }) };
  }
  return out;
};

// La página local rellena sola los campos de contraseña y de clave de organizador.
function withAutofill(out) {
  if (!SIN_CLAVES || !out.headers['content-type']?.startsWith('text/html')) return out;
  const script = `<script>new MutationObserver(() => { for (const i of document.querySelectorAll('input[type=password]')) { if (!i.value) i.value = '${PIN}'; const box = i.closest('label'); if (box && !box.hidden && !box.querySelector('input:not([type=password])')) box.hidden = true; } }).observe(document.body, { childList: true, subtree: true });</script>`;
  return { ...out, body: out.body.replace('</body>', script + '</body>') };
}

// Primera vez: registra a la familia (la lista casi no cambia) y deja dos equipos vacíos.
const FAMILIA = ["Alberto Báez Castro", "Araceli", "Diana", "Erika", "Gerardo", "Guillermo Jimenez", "Irma", "José Ángel", "Mariana", "Mario", "SELENE", "abuelita Virginia", "cocol"];
if (SIN_CLAVES && !existsSync(FILE)) {
  const call = (path, data) => handle({ method: 'POST', path: `/api/${path}`, body: JSON.stringify(data) });
  for (const name of FAMILIA) await call('register', { name, pin: PIN, wishes: { cafe: '' } });
  // Partida 1 ya viene armada: cocol la organiza, hay dos equipos y toda la familia está asignada.
  await call('admin/jeopardy/organizer-set', { p: '1', name: 'cocol', on: true });
  await call('admin/jeopardy/team-add', { p: '1', name: 'Rojos' });
  await call('admin/jeopardy/team-add', { p: '1', name: 'Azules' });
  for (const name of FAMILIA) await call('admin/jeopardy/assign', { p: '1', name });
}
const port = Number(process.env.PORT) || 3000;

createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 800_000) return req.destroy();
  }
  const out = await handle({ method: req.method, path: new URL(req.url, 'http://x').pathname, body });
  res.writeHead(out.statusCode, out.headers).end(out.isBase64Encoded ? Buffer.from(out.body, 'base64') : out.body);
}).listen(port, '127.0.0.1', () => console.log(`http://localhost:${port}  ${SIN_CLAVES ? '(sin claves: escribe cualquier cosa; la familia ya viene registrada)' : `(clave de organizador: ${adminKey})`}`));
