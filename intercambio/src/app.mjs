import { randomBytes, randomInt, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { jeopardyRoutes, freshRecord, ADMIN_ONLY } from './jeopardy.mjs';
import { triviaRoutes, triviaFresh, TRIVIA_ADMIN_ONLY } from './trivia.mjs';

const PAGE = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
// Música del Tablero (electro swing, comprimida para caber en una respuesta de Lambda).
const MUSIC = readFileSync(new URL('./musica.ogg', import.meta.url)).toString('base64');

const MAX_PEOPLE = 60;
const MIN_PEOPLE = 3;
const MAX_NAME = 40;
const MAX_DETAIL = 200;
// Opciones de la lista de deseos; `required` obliga a escribir el detalle.
const WISHES = { pantuflas: { required: true }, frazada: {}, cafe: {} };
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;

class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** "  José   Luis " y "jose luis" son la misma persona. */
function nameKey(name) {
  return name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

// Apodos que no se pueden deducir con una regla.
const ALIASES = { memo: 'guillermo', abue: 'abuela' };
const TITLES = /^(tio|tia|primo|prima|don|dona)$/;

/** Palabras comparables de un nombre: sin acentos, sin "tío/tía" y sin diminutivo (Dianita = Diana). */
function nameWords(name) {
  const words = nameKey(name).match(/[a-zñ]+/g) ?? [];
  const own = words.filter((w) => !TITLES.test(w));
  return (own.length ? own : words).map((w) => {
    const word = w.replace(/^(.{3,}[enr])cit[oa]$/, '$1').replace(/^(.{3,})it([oa])$/, '$1$2');
    return Object.hasOwn(ALIASES, word) ? ALIASES[word] : word;
  });
}

/** ¿El registro corresponde a la persona esperada? Vale aunque traiga apellidos. */
function isSamePerson(expected, registered) {
  const words = nameWords(registered);
  const wanted = nameWords(expected);
  return wanted.length > 0 && wanted.every((w) => words.includes(w));
}

function cleanName(value) {
  const name = String(value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!name) throw new AppError(400, 'Escribe tu nombre.');
  if (name.length > MAX_NAME) throw new AppError(400, `El nombre no puede pasar de ${MAX_NAME} letras.`);
  return name;
}

function cleanPin(value) {
  const pin = String(value ?? '');
  if (!/^\d{4}$/.test(pin)) throw new AppError(400, 'La contraseña son 4 números.');
  return pin;
}

function hashPin(pin, salt = randomBytes(16).toString('hex')) {
  return { salt, hash: scryptSync(pin, salt, 32).toString('hex') };
}

function pinMatches(pin, person) {
  return timingSafeEqual(Buffer.from(hashPin(pin, person.salt).hash, 'hex'), Buffer.from(person.hash, 'hex'));
}

function findPerson(state, name) {
  const key = nameKey(name);
  return Object.hasOwn(state.people, key) ? state.people[key] : undefined;
}

/**
 * Sorteo en una sola cadena: se ordena a todos al azar y cada quien le regala a quien sigue en la fila
 * (el último le regala al primero). Nadie se toca a sí mismo y no hay ciclos cortos ni parejas que se regalen entre sí.
 */
export function draw(keys) {
  const order = [...keys];
  for (let i = order.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return Object.fromEntries(order.map((key, i) => [key, order[(i + 1) % order.length]]));
}

function cleanWishes(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError(400, 'Lista de deseos inválida.');
  const wishes = {};
  for (const [id, detail] of Object.entries(value)) {
    if (!Object.hasOwn(WISHES, id)) throw new AppError(400, 'Esa opción no existe.');
    const text = String(detail ?? '').trim();
    if (text.length > MAX_DETAIL) throw new AppError(400, `El detalle no puede pasar de ${MAX_DETAIL} letras.`);
    if (WISHES[id].required && !text) throw new AppError(400, 'Escribe tu talla para las pantuflas.');
    wishes[id] = text;
  }
  if (!Object.keys(wishes).length) throw new AppError(400, 'Elige al menos un regalo de la lista de deseos.');
  return wishes;
}

// Los registros hechos antes de que hubiera opciones guardaban texto libre.
const wishesOf = (person) => (typeof person.wishes === 'object' ? person.wishes : {});

function personView(state, person) {
  const target = state.drawn && person.target ? state.people[person.target] : null;
  return {
    name: person.name,
    wishes: wishesOf(person),
    drawn: state.drawn,
    late: !!person.late,
    registered: sortedNames(state),
    target: target ? { name: target.name, wishes: wishesOf(target) } : null,
  };
}

function sortedNames(state) {
  return Object.values(state.people).map((p) => p.name).sort((a, b) => a.localeCompare(b, 'es'));
}

// El organizador ve los pedidos de cada quien, pero nunca a quién le tocó.
const adminView = (state) => ({
  drawn: state.drawn,
  // Se registraron después del sorteo: están en el Hub pero no en el intercambio.
  late: Object.values(state.people).filter((p) => p.late).map((p) => p.name),
  registered: sortedNames(state),
  // Personas que el organizador espera y todavía no se registran.
  pending: (state.expected ?? []).filter((name) => !sortedNames(state).some((other) => isSamePerson(name, other))),
  wishes: Object.fromEntries(Object.values(state.people).map((p) => [p.name, wishesOf(p)])),
});

/** Lee un registro; si todavía no existe, devuelve uno vacío. */
async function load(store, id = 'intercambio') {
  const record = await store.load(id);
  return { ...record, state: record.state ?? freshRecord(id) ?? triviaFresh(id) ?? emptyState() };
}

/**
 * Aplica `change` sobre el estado y lo guarda solo si nadie lo cambió mientras tanto.
 * Si hubo choque, vuelve a leer y repite. Así los intentos de PIN en paralelo se cuentan todos.
 */
async function transaction(store, change, id = 'intercambio') {
  for (let attempt = 0; attempt < 25; attempt++) {
    const { state, version } = await load(store, id);
    const result = change(state);
    if (await store.save(state, version, id)) {
      if (result instanceof AppError) throw result;
      return result;
    }
    await new Promise((r) => setTimeout(r, randomInt(10, 60)));
  }
  throw new AppError(503, 'Hay mucha gente a la vez. Intenta de nuevo.');
}

/** Entra con nombre y PIN y, si es correcto, ejecuta `action`. Los errores de PIN se devuelven (no se lanzan) para que el intento quede guardado. */
function asPerson(store, body, action) {
  const name = cleanName(body.name);
  const pin = cleanPin(body.pin);
  return transaction(store, (state) => {
    const person = findPerson(state, name);
    if (!person) throw new AppError(401, 'Nombre o contraseña incorrectos.');
    if (person.lockedUntil > Date.now()) throw new AppError(429, 'Demasiados intentos. Espera 15 minutos.');
    if (!pinMatches(pin, person)) {
      person.fails += 1;
      if (person.fails >= MAX_FAILS) {
        person.fails = 0;
        person.lockedUntil = Date.now() + LOCK_MS;
      }
      return new AppError(401, 'Nombre o contraseña incorrectos.');
    }
    person.fails = 0;
    person.lockedUntil = 0;
    action?.(person, state);
    return personView(state, person);
  });
}

function checkAdmin(key, adminKey) {
  const digest = (v) => createHash('sha256').update(String(v ?? '')).digest();
  if (!adminKey || !timingSafeEqual(digest(key), digest(adminKey))) {
    throw new AppError(401, 'Clave de organizador incorrecta.');
  }
}

const routes = {
  '/api/register': (store, body) => {
    const name = cleanName(body.name);
    const pin = cleanPin(body.pin);
    const wishes = cleanWishes(body.wishes);
    return transaction(store, (state) => {
      if (findPerson(state, name)) throw new AppError(409, 'Ese nombre ya está registrado. Si eres tú, entra con tu contraseña.');
      if (Object.keys(state.people).length >= MAX_PEOPLE) throw new AppError(409, 'La lista está llena.');
      // Después del sorteo se puede entrar al Hub (Jeopardy), pero no al intercambio que ya se sorteó.
      const person = { name, ...hashPin(pin), wishes, fails: 0, lockedUntil: 0, target: null, ...(state.drawn ? { late: true } : {}) };
      state.people[nameKey(name)] = person;
      return personView(state, person);
    });
  },

  '/api/login': (store, body) => asPerson(store, body),

  '/api/wishes': (store, body) => {
    const wishes = cleanWishes(body.wishes);
    return asPerson(store, body, (person) => {
      person.wishes = wishes;
    });
  },

  '/api/admin/list': async (store) => adminView((await load(store)).state),

  '/api/admin/expect': (store, body) => {
    const names = String(body.names ?? '').split(/[,\n]/).filter((n) => n.trim()).map(cleanName);
    if (!names.length) throw new AppError(400, 'Escribe al menos un nombre.');
    return transaction(store, (state) => {
      const all = new Map([...(state.expected ?? []), ...names].map((name) => [nameKey(name), name]));
      if (all.size > MAX_PEOPLE) throw new AppError(409, 'La lista está llena.');
      state.expected = [...all.values()];
      return adminView(state);
    });
  },

  '/api/admin/unexpect': (store, body) => {
    const key = nameKey(cleanName(body.name));
    return transaction(store, (state) => {
      state.expected = (state.expected ?? []).filter((name) => nameKey(name) !== key);
      return adminView(state);
    });
  },

  '/api/admin/draw': (store) =>
    transaction(store, (state) => {
      if (state.drawn) throw new AppError(409, 'El sorteo ya está hecho.');
      const keys = Object.keys(state.people);
      if (keys.length < MIN_PEOPLE) throw new AppError(409, `Se necesitan al menos ${MIN_PEOPLE} personas.`);
      const missing = Object.values(state.people).filter((p) => !Object.keys(wishesOf(p)).length).map((p) => p.name);
      if (missing.length) throw new AppError(409, `Falta que elijan su regalo: ${missing.join(', ')}.`);
      const targets = draw(keys);
      for (const key of keys) state.people[key].target = targets[key];
      state.drawn = true;
      return adminView(state);
    }),

  '/api/admin/undo': (store) =>
    transaction(store, (state) => {
      for (const person of Object.values(state.people)) { person.target = null; delete person.late; }
      state.drawn = false;
      return adminView(state);
    }),

  '/api/admin/remove': (store, body) =>
    transaction(store, (state) => {
      if (state.drawn) throw new AppError(409, 'Primero anula el sorteo para quitar a alguien.');
      const name = cleanName(body.name);
      if (!findPerson(state, name)) throw new AppError(404, 'No está en la lista.');
      delete state.people[nameKey(name)];
      return adminView(state);
    }),

  '/api/admin/reset-pin': (store, body) => {
    const name = cleanName(body.name);
    const pin = cleanPin(body.pin);
    return transaction(store, (state) => {
      const person = findPerson(state, name);
      if (!person) throw new AppError(404, 'No está en la lista.');
      Object.assign(person, hashPin(pin), { fails: 0, lockedUntil: 0 });
      return adminView(state);
    });
  },
};

const game = jeopardyRoutes({ AppError, transaction, asPerson, cleanName, nameKey, isSamePerson, load, MAX_PEOPLE });
Object.assign(routes, game.routes);
const register = routes['/api/register'];
routes['/api/register'] = async (store, body) => {
  const person = await register(store, body);
  await game.adopt(store, person.name).catch(console.error); // el juego no debe estorbar al registro
  return person;
};
const trivia = triviaRoutes({ AppError, transaction, asPerson, cleanName, nameKey, load });
Object.assign(routes, trivia.routes);

// Qué se intentaba hacer, para que un error inesperado diga en qué acción falló (y no un «algo falló» genérico).
const ACTIONS = {
  register: 'registrarte', login: 'entrar', wishes: 'guardar tu lista de deseos',
  'admin/list': 'ver el registro', 'admin/expect': 'agregar personas esperadas', 'admin/unexpect': 'quitar una persona esperada',
  'admin/draw': 'hacer el sorteo del intercambio', 'admin/undo': 'anular el sorteo', 'admin/remove': 'quitar a una persona',
  'admin/reset-pin': 'cambiar una contraseña',
  'jeopardy/list': 'ver las partidas', 'jeopardy/me': 'revisar tu cuenta', 'jeopardy/state': 'actualizar la partida',
  'jeopardy/join': 'unirte a un equipo', 'jeopardy/buzz': 'tocar el timbre', 'jeopardy/react': 'mandar una reacción',
  'jeopardy/turn-roll': 'tirar el dado', 'jeopardy/team-rename': 'cambiar el nombre del equipo',
  'admin/jeopardy/partidas': 'ver las partidas', 'admin/jeopardy/partida-create': 'crear la partida',
  'admin/jeopardy/partida-rename': 'renombrar la partida', 'admin/jeopardy/partida-delete': 'borrar la partida',
  'admin/jeopardy/organizer-set': 'cambiar los organizadores', 'admin/jeopardy/member-add': 'agregar personas',
  'admin/jeopardy/member-remove': 'quitar a una persona', 'admin/jeopardy/state': 'actualizar la partida',
  'admin/jeopardy/save-board': 'guardar las preguntas', 'admin/jeopardy/team-add': 'agregar un equipo',
  'admin/jeopardy/team-rename': 'cambiar el nombre del equipo', 'admin/jeopardy/team-remove': 'quitar un equipo',
  'admin/jeopardy/assign': 'asignar a una persona', 'admin/jeopardy/group-set': 'cambiar el grupo de una persona',
  'admin/jeopardy/teams-random': 'repartir los equipos al azar', 'admin/jeopardy/teams-set': 'armar los equipos',
  'admin/jeopardy/sorteo-start': 'preparar el sorteo de equipos', 'admin/jeopardy/sorteo-next': 'sacar un nombre de la tómbola',
  'admin/jeopardy/sorteo-end': 'terminar el sorteo de equipos', 'admin/jeopardy/pick': 'escoger la pregunta',
  'admin/jeopardy/open': 'abrir el timbre', 'admin/jeopardy/reveal': 'mostrar la respuesta', 'admin/jeopardy/judge': 'calificar la respuesta',
  'admin/jeopardy/award': 'marcar si acertó o falló', 'admin/jeopardy/close': 'cerrar la pregunta', 'admin/jeopardy/score': 'ajustar los puntos',
  'admin/jeopardy/reset': 'reiniciar la partida', 'admin/jeopardy/assistant-ping': 'conectar el Asistente',
  'admin/jeopardy/timer-set': 'cambiar la duración de la cuenta', 'admin/jeopardy/timer-start': 'iniciar la cuenta',
  'admin/jeopardy/turn-rep': 'elegir quién tira el dado', 'admin/jeopardy/turn-start': 'empezar los dados',
  'admin/jeopardy/turn-reset': 'repetir los dados', 'admin/jeopardy/turn-next': 'pasar el turno',
  'trivia/list': 'ver las trivias', 'trivia/state': 'actualizar la trivia', 'trivia/me': 'revisar tu cuenta',
  'trivia/answer': 'mandar tu respuesta', 'admin/trivia/partidas': 'ver las trivias', 'admin/trivia/partida-create': 'crear la trivia',
  'admin/trivia/partida-delete': 'borrar la trivia', 'admin/trivia/organizer-set': 'cambiar los organizadores de la trivia',
  'admin/trivia/state': 'actualizar la trivia', 'admin/trivia/member-set': 'cambiar los jugadores de la trivia',
  'admin/trivia/seconds-set': 'cambiar el tiempo por pregunta', 'admin/trivia/next': 'pasar a la siguiente pregunta',
  'admin/trivia/reveal': 'mostrar la respuesta', 'admin/trivia/reset': 'reiniciar la trivia',
};

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy':
    "default-src 'none'; img-src https://baezjimenez.com data:; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; media-src 'self'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

const reply = (statusCode, type, body) => ({
  statusCode,
  headers: { ...SECURITY_HEADERS, 'content-type': type },
  body,
});
const json = (status, data) => reply(status, 'application/json; charset=utf-8', JSON.stringify(data));

export function createApp({ store, adminKey }) {
  return async function handle({ method, path, body }) {
    try {
      if (method === 'GET' && path === '/') return reply(200, 'text/html; charset=utf-8', PAGE);
      if (method === 'GET' && path === '/musica.ogg') {
        const out = reply(200, 'audio/ogg', MUSIC);
        return { ...out, headers: { ...out.headers, 'cache-control': 'public, max-age=86400' }, isBase64Encoded: true };
      }
      const route = method === 'POST' && Object.hasOwn(routes, path) ? routes[path] : null;
      if (!route) return json(404, { error: `No existe la acción ${method} ${path}.` });
      let data;
      try {
        data = JSON.parse(body || '{}') ?? {};
      } catch {
        throw new AppError(400, 'La petición llegó mal formada (no es JSON válido).');
      }
      if (path.startsWith('/api/admin/')) {
        // El panel del juego también lo puede usar un organizador del juego con su cuenta (nombre y contraseña).
        const asOrganizer = data.organizer && path.startsWith('/api/admin/jeopardy/') && !ADMIN_ONLY.has(path);
        const asTriviaOrganizer = data.organizer && path.startsWith('/api/admin/trivia/') && !TRIVIA_ADMIN_ONLY.has(path);
        if (asOrganizer) await game.authorize(store, data.organizer, data);
        else if (asTriviaOrganizer) await trivia.authorize(store, data.organizer, data);
        else checkAdmin(data.key, adminKey);
      }
      return json(200, await route(store, data));
    } catch (error) {
      if (error instanceof AppError) return json(error.status, { error: error.message });
      console.error(path, error);
      // Error inesperado (un fallo del programa o de la base de datos): se dice qué se intentaba y la causa técnica.
      const action = ACTIONS[path.replace(/^\/api\//, '')] ?? path;
      return json(500, { error: `Error del servidor al ${action}: ${error?.message ?? error}` });
    }
  };
}

export const emptyState = () => ({ drawn: false, people: {} });
