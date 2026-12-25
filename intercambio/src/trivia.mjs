// Trivia familiar: las 200 preguntas de opción múltiple, una tras otra. Todos contestan a la vez en su celular y
// gana puntos quien acierta, más mientras más rápido conteste.
// - Registro "trivias": la lista de partidas de trivia (id y nombre).
// - Un registro por partida ("trivia-<id>"): jugadores, organizadores, puntos y la pregunta en curso.
// Igual que en Jeopardy: el organizador general crea las partidas y asigna organizador y jugadores; el organizador
// la lleva con su cuenta y quien organiza no juega.
import { QUESTIONS } from './trivia-preguntas.mjs';

export const TRIVIA_INDEX = 'trivias';
const recordOf = (id) => `trivia-${id}`;
export const TRIVIA_SECONDS = [10, 15, 20, 30];
const DEFAULT_SECONDS = 20;
const GRACE_MS = 1500; // la respuesta que sale justo al terminar el tiempo todavía cuenta (el internet tarda)
const MAX_PARTIDAS = 20;

const emptyIndex = () => ({ items: [], next: 1 });
const emptyGame = () => ({
  members: {}, // nombre sin acentos → { name }
  organizers: {}, // nombre sin acentos → nombre
  scores: {}, // nombre sin acentos → puntos
  seconds: DEFAULT_SECONDS,
  i: -1, // pregunta en curso (-1: todavía no empieza)
  // null o { status: open | revealed, start, end, answers: { clave: { c, ms } }, gained: { clave: puntos } }
  q: null,
  done: false,
});

/** Registro vacío para un id de este módulo (null si no es suyo). */
export const triviaFresh = (id) => (id === TRIVIA_INDEX ? emptyIndex() : id.startsWith('trivia-') ? emptyGame() : null);

// Rutas que solo puede usar el dueño de la clave general.
export const TRIVIA_ADMIN_ONLY = new Set(['partidas', 'partida-create', 'partida-delete', 'organizer-set'].map((n) => `/api/admin/trivia/${n}`));

/** Puntos de una respuesta correcta: 1000 si contesta al instante y baja hasta 500 al acabarse el tiempo. */
export const pointsFor = (ms, durationMs) => Math.round(1000 - 500 * Math.min(1, Math.max(0, ms / durationMs)));

export function triviaRoutes({ AppError, transaction, asPerson, cleanName, nameKey, load }) {
  const index = async (store) => (await load(store, TRIVIA_INDEX)).state;

  async function partida(store, body) {
    const id = String(body?.p ?? '');
    const found = (await index(store)).items.find((item) => item.id === id);
    if (!found) throw new AppError(404, 'Esa trivia no existe.');
    return { ...found, record: recordOf(id) };
  }

  const nameOf = (state, key) => state.members[key]?.name ?? key;
  const organizes = (state, name) => !!state.organizers[nameKey(name)];

  /** Lo que ve cualquiera. La respuesta correcta y lo que eligió cada quien solo salen al revelar (o al organizador). */
  function view(state, meta, admin = false) {
    const q = state.q;
    const question = state.i >= 0 && state.i < QUESTIONS.length ? QUESTIONS[state.i] : null;
    const revealed = q?.status === 'revealed';
    const standings = Object.values(state.members)
      .map((m) => ({ name: m.name, score: state.scores[nameKey(m.name)] ?? 0 }))
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'es'));
    return {
      id: meta.id,
      name: meta.name,
      total: QUESTIONS.length,
      seconds: state.seconds,
      players: Object.values(state.members).map((m) => m.name),
      organizers: Object.values(state.organizers),
      standings,
      done: state.done,
      i: state.i,
      current: question && q && {
        n: state.i + 1,
        round: question.round,
        topic: question.topic,
        q: question.q,
        options: question.options,
        status: q.status,
        // Lo que falta (ms): cada pantalla corre su propio reloj con esto.
        timer: { left: q.status === 'open' ? Math.max(0, q.end - Date.now()) : 0, total: state.seconds * 1000 },
        answered: Object.keys(q.answers).map((key) => nameOf(state, key)),
        key: revealed || admin ? question.key : undefined,
        note: revealed ? question.note : undefined,
        // Al revelar: qué eligió cada quien y cuántos puntos ganó.
        results: revealed
          ? Object.fromEntries(Object.entries(q.answers).map(([key, a]) => [nameOf(state, key), { c: a.c, pts: q.gained[key] ?? 0 }]))
          : undefined,
      },
    };
  }

  const admin = async (store, body, change) => {
    const meta = await partida(store, body);
    return transaction(store, (state) => (change(state), view(state, meta, true)), meta.record);
  };

  // Solo pueden jugar quienes ya tienen cuenta (se registraron en el Hub).
  const registered = async (store) => Object.values((await load(store)).state.people).map((p) => p.name).sort((a, b) => a.localeCompare(b, 'es'));
  const knownPerson = async (store, rawName) => {
    const name = cleanName(rawName);
    const known = (await registered(store)).find((n) => nameKey(n) === nameKey(name));
    if (!known) throw new AppError(404, 'Esa persona no tiene cuenta en el Hub.');
    return known;
  };

  async function summaries(store) {
    const { items } = await index(store);
    return Promise.all(items.map(async (item) => {
      const { state } = await load(store, recordOf(item.id));
      return { id: item.id, name: item.name, players: Object.values(state.members).map((m) => m.name), organizers: Object.values(state.organizers) };
    }));
  }

  /** Abre la pregunta `i` con el reloj corriendo. */
  const open = (state, i) => {
    const now = Date.now();
    state.i = i;
    state.q = { status: 'open', start: now, end: now + state.seconds * 1000, answers: {}, gained: {} };
  };

  /** Cierra la pregunta en curso y reparte los puntos. Si ya estaba revelada no hace nada. */
  const reveal = (state) => {
    const q = state.q;
    if (!q || q.status !== 'open') return;
    const { key } = QUESTIONS[state.i];
    const duration = q.end - q.start;
    for (const [who, a] of Object.entries(q.answers)) {
      const pts = a.c === key ? pointsFor(a.ms, duration) : 0;
      q.gained[who] = pts;
      state.scores[who] = (state.scores[who] ?? 0) + pts;
    }
    q.status = 'revealed';
  };

  // ¿Quien trae nombre y contraseña organiza esta trivia?
  const authorize = async (store, credentials, body) => {
    const person = await asPerson(store, credentials ?? {});
    const meta = await partida(store, body);
    const { state } = await load(store, meta.record);
    if (!organizes(state, person.name)) throw new AppError(403, 'No organizas esta trivia.');
  };

  const routes = {
    // ----- Jugadores -----
    '/api/trivia/list': async (store) => ({ partidas: await summaries(store) }),

    '/api/trivia/state': async (store, body) => {
      const meta = await partida(store, body);
      return view((await load(store, meta.record)).state, meta);
    },

    // Trivias que organiza esta cuenta.
    '/api/trivia/me': async (store, body) => {
      const person = await asPerson(store, body);
      const mine = [];
      for (const item of (await index(store)).items) {
        const { state } = await load(store, recordOf(item.id));
        if (organizes(state, person.name)) mine.push({ id: item.id, name: item.name });
      }
      return { partidas: mine, organizer: mine.length > 0 };
    },

    '/api/trivia/answer': async (store, body) => {
      const person = await asPerson(store, body);
      const meta = await partida(store, body);
      return transaction(store, (state) => {
        const key = nameKey(person.name);
        if (organizes(state, person.name)) throw new AppError(409, 'Quien organiza la trivia no juega en ella.');
        if (!state.members[key]) throw new AppError(403, 'No estás en esta trivia.');
        const q = state.q;
        if (!q || q.status !== 'open') throw new AppError(409, 'Esta pregunta ya se cerró.');
        if (Number(body.i) !== state.i) throw new AppError(409, 'Esa pregunta ya pasó.');
        const now = Date.now();
        if (now > q.end + GRACE_MS) throw new AppError(409, 'Se acabó el tiempo.');
        if (q.answers[key]) throw new AppError(409, 'Ya contestaste esta pregunta.');
        const c = Number(body.choice);
        if (!Number.isInteger(c) || c < 0 || c >= QUESTIONS[state.i].options.length) throw new AppError(400, 'Esa opción no existe.');
        q.answers[key] = { c, ms: Math.min(now, q.end) - q.start };
        return view(state, meta);
      }, meta.record);
    },

    // ----- Solo organizador general: partidas y organizadores -----
    '/api/admin/trivia/partidas': async (store) => ({ partidas: await summaries(store), registered: await registered(store) }),

    '/api/admin/trivia/partida-create': async (store, body) => {
      const name = cleanName(body.name);
      await transaction(store, (state) => {
        if (state.items.length >= MAX_PARTIDAS) throw new AppError(409, `Máximo ${MAX_PARTIDAS} trivias.`);
        if (state.items.some((item) => nameKey(item.name) === nameKey(name))) throw new AppError(409, 'Ya hay una trivia con ese nombre.');
        state.items.push({ id: String(state.next++), name });
      }, TRIVIA_INDEX);
      return { partidas: await summaries(store), registered: await registered(store) };
    },

    // Solo se quita de la lista.
    '/api/admin/trivia/partida-delete': async (store, body) => {
      await partida(store, body);
      await transaction(store, (state) => { state.items = state.items.filter((item) => item.id !== body.p); }, TRIVIA_INDEX);
      return { partidas: await summaries(store), registered: await registered(store) };
    },

    // Quien organiza no juega: al volverse organizador sale de los jugadores.
    '/api/admin/trivia/organizer-set': async (store, body) => {
      const known = await knownPerson(store, body.name);
      const meta = await partida(store, body);
      await transaction(store, (state) => {
        const key = nameKey(known);
        if (body.on) {
          state.organizers[key] = known;
          delete state.members[key];
          delete state.scores[key];
        } else delete state.organizers[key];
      }, meta.record);
      return { partidas: await summaries(store), registered: await registered(store) };
    },

    // ----- Organizador (general o de la trivia) -----
    '/api/admin/trivia/state': async (store, body) => {
      const meta = await partida(store, body);
      return { ...view((await load(store, meta.record)).state, meta, true), registered: await registered(store) };
    },

    // Mete o saca a alguien de los jugadores.
    '/api/admin/trivia/member-set': async (store, body) => {
      const known = await knownPerson(store, body.name);
      return admin(store, body, (state) => {
        const key = nameKey(known);
        if (body.in) {
          if (organizes(state, known)) throw new AppError(409, 'Quien organiza la trivia no juega en ella.');
          state.members[key] = { name: known };
        } else {
          delete state.members[key];
          delete state.scores[key];
        }
      });
    },

    '/api/admin/trivia/seconds-set': (store, body) => admin(store, body, (state) => {
      const seconds = Number(body.seconds);
      if (!TRIVIA_SECONDS.includes(seconds)) throw new AppError(400, `El tiempo puede ser ${TRIVIA_SECONDS.join(', ')} segundos.`);
      state.seconds = seconds;
    }),

    // Empieza la trivia o pasa a la siguiente pregunta. Después de la última, se termina.
    '/api/admin/trivia/next': (store, body) => admin(store, body, (state) => {
      if (state.done) throw new AppError(409, 'La trivia ya terminó: reiníciala para jugar otra vez.');
      if (state.q?.status === 'open') throw new AppError(409, 'Primero muestra la respuesta de esta pregunta.');
      if (!Object.keys(state.members).length) throw new AppError(409, 'Agrega jugadores antes de empezar.');
      if (state.i + 1 >= QUESTIONS.length) {
        state.q = null;
        state.done = true;
        return;
      }
      open(state, state.i + 1);
    }),

    '/api/admin/trivia/reveal': (store, body) => admin(store, body, (state) => {
      if (!state.q) throw new AppError(409, 'No hay una pregunta abierta.');
      reveal(state);
    }),

    '/api/admin/trivia/reset': (store, body) => admin(store, body, (state) => {
      Object.assign(state, { scores: {}, i: -1, q: null, done: false });
    }),
  };

  return { routes, authorize };
}
