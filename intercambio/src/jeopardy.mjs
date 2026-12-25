// Jeopardy familiar con varias partidas.
// - Registro "partidas": la lista de partidas (id y nombre).
// - Un registro por partida ("partida-<id>"): su tablero, equipos, jugadores, organizadores y el estado en vivo.
// Los jugadores entran con la misma cuenta del intercambio (nombre + 4 números).
import { randomInt } from 'node:crypto';
import { SAMPLE_BOARD } from './ejemplo.mjs';

export const INDEX_ID = 'partidas';
export const gameId = (id) => `partida-${id}`;

const TIMER_OPTIONS = [10, 20, 30, 60]; // segundos de la cuenta regresiva de una pregunta
const REACTIONS = ['like', 'celebrar', 'enojo', 'marciano', 'corazon'];
const LIMITS = { image: 120_000, images: 260_000, groups: 6, categories: 8, rows: 8, teams: 8, partidas: 20, name: 40, q: 300, a: 300, step: 1000, adjust: 100000 };

export const emptyIndex = () => ({ items: [{ id: '1', name: 'Partida 1' }], next: 2 });

export const emptyGame = () => ({
  board: structuredClone(SAMPLE_BOARD),
  teams: [], // { id, name, score }
  nextTeam: 1,
  members: {}, // nombre sin acentos → { name, team | null, group?: 1-6 }: quienes están asignados a esta partida
  organizers: {}, // nombre sin acentos → nombre: quienes la llevan con su cuenta
  used: {}, // "columna-fila" → true
  // null o { c, r, status: reading | open | answering | done, buzz: {name, team} | null, locked: [equipos], result }
  current: null,
});

/** Registro vacío para un id que todavía no existe (null si no es de este módulo). */
export const freshRecord = (id) => (id === INDEX_ID ? emptyIndex() : id.startsWith('partida-') ? emptyGame() : null);

const cellKey = (c, r) => `${c}-${r}`;
const valueOf = (board, r) => (r + 1) * board.step;

// Rutas que solo puede usar el dueño de la clave general (tocan la lista del intercambio, las partidas o los permisos).
export const ADMIN_ONLY = new Set(
  ['partidas', 'partida-create', 'partida-rename', 'partida-delete', 'organizer-set', 'member-add', 'member-remove'].map(
    (name) => `/api/admin/jeopardy/${name}`,
  ),
);

/** Devuelve las rutas del juego. Recibe las piezas de app.mjs para no depender de ese archivo. */
export function jeopardyRoutes({ AppError, transaction, asPerson, cleanName, nameKey, isSamePerson, load, MAX_PEOPLE }) {
  const text = (value, max, what, required = true) => {
    const t = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (required && !t) throw new AppError(400, `Falta ${what}.`);
    if (t.length > max) throw new AppError(400, `${what[0].toUpperCase()}${what.slice(1)} no puede pasar de ${max} letras.`);
    return t;
  };

  // Foto opcional de una pregunta: JPEG chico en data URL (el navegador la reduce antes de mandarla).
  let photoBytes = 0;
  const photo = (value) => {
    const img = String(value);
    if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(img)) throw new AppError(400, 'La foto debe ser una imagen JPEG.');
    if (img.length > LIMITS.image) throw new AppError(400, 'Una foto es demasiado pesada.');
    photoBytes += img.length;
    if (photoBytes > LIMITS.images) throw new AppError(400, 'Las fotos del juego pesan demasiado en total; usa menos o más chicas.');
    return img;
  };

  function cleanBoard(value) {
    photoBytes = 0;
    const { categories, step, penalty } = value ?? {};
    if (!Array.isArray(categories) || !categories.length || categories.length > LIMITS.categories) {
      throw new AppError(400, `Usa de 1 a ${LIMITS.categories} categorías.`);
    }
    const rows = categories[0]?.clues?.length;
    if (!Number.isInteger(rows) || rows < 1 || rows > LIMITS.rows) throw new AppError(400, `Usa de 1 a ${LIMITS.rows} filas.`);
    const base = Number(step);
    if (!Number.isInteger(base) || base < 1 || base > LIMITS.step) throw new AppError(400, `El valor base va de 1 a ${LIMITS.step}.`);
    return {
      step: base,
      penalty: penalty === true,
      categories: categories.map((category, c) => {
        if (!Array.isArray(category?.clues) || category.clues.length !== rows) {
          throw new AppError(400, 'Todas las categorías necesitan el mismo número de preguntas.');
        }
        return {
          name: text(category.name, LIMITS.name, `el nombre de la categoría ${c + 1}`),
          clues: category.clues.map((clue, r) => ({
            q: text(clue?.q, LIMITS.q, `la pregunta ${r + 1} de la categoría ${c + 1}`),
            a: text(clue?.a, LIMITS.a, `la respuesta ${r + 1} de la categoría ${c + 1}`),
            ...(clue?.img ? { img: photo(clue.img) } : {}),
          })),
        };
      }),
    };
  }

  // ---------- Partidas ----------
  const index = async (store) => (await load(store, INDEX_ID)).state;

  /** Valida el id de partida que manda el cliente y devuelve su nombre y el id de su registro. */
  async function partida(store, body) {
    const id = String(body?.p ?? '');
    const found = (await index(store)).items.find((item) => item.id === id);
    if (!found) throw new AppError(404, 'Esa partida no existe.');
    return { ...found, record: gameId(id) };
  }

  /** Lo que ve cualquiera. Las respuestas solo salen para el organizador o cuando la pregunta termina. */
  function view(state, meta, admin = false) {
    const { board, current } = state;
    const clue = current && board.categories[current.c]?.clues[current.r];
    return {
      id: meta.id,
      name: meta.name,
      step: board.step,
      penalty: board.penalty,
      rows: board.categories[0].clues.length,
      categories: board.categories.map((c) => c.name),
      used: state.used,
      teams: state.teams,
      // El grupo (afinidad de conocimientos) solo lo ve quien organiza.
      players: Object.values(state.members).map((m) => (admin ? m : { name: m.name, team: m.team })),
      organizers: admin ? Object.values(state.organizers ?? {}) : undefined,
      // ¿Hay un Asistente abierto? Con uno abierto, el organizador ve la respuesta ahí y califica sin mostrarla en el tablero.
      assistant: admin ? assistantOpen(state) : undefined,
      timerSeconds: state.timerSeconds ?? 30,
      // Turnos: quién representa a cada equipo en los dados, cómo van los dados y, ya definido, el orden de los equipos.
      turno: state.turno && {
        reps: state.turno.reps,
        rolling: state.turno.rolling,
        rolls: state.turno.rolls,
        last: state.turno.last,
        order: state.turno.order,
        now: state.turno.order ? state.turno.order[state.turno.i % state.turno.order.length] : null,
      },
      // Reacciones recientes de los participantes (flotan en la pantalla del Tablero).
      reactions: (state.reactions ?? []).slice(-12),
      // Sorteo de equipos en curso: solo se ven los nombres que ya salieron de la tómbola.
      sorteo: state.sorteo && {
        total: state.sorteo.plan.length,
        shown: state.sorteo.shown,
        drawn: state.sorteo.plan.slice(0, state.sorteo.shown).map((x) => ({ name: x.name, team: state.teams[x.team]?.id })),
      },
      current: current && {
        c: current.c,
        r: current.r,
        category: board.categories[current.c].name,
        value: valueOf(board, current.r),
        q: clue.q,
        img: clue.img,
        a: admin || current.status === 'done' || current.shown ? clue.a : undefined,
        shown: !!current.shown,
        status: current.status,
        // Cuenta regresiva en marcha: milisegundos que faltan (los relojes de cada pantalla no tienen que coincidir).
        timer: current.timerEnd ? { left: Math.max(0, current.timerEnd - Date.now()) } : undefined,
        buzz: current.buzz,
        locked: current.locked,
        result: current.result, // sin resultado = solo se mostró la respuesta; null = todos fallaron
      },
    };
  }

  const ASSISTANT_MS = 6_000; // el Asistente avisa cada pocos segundos que sigue abierto
  const assistantOpen = (state) => Date.now() - (state.assistantAt ?? 0) < ASSISTANT_MS;
  const teamOf = (state, id) => state.teams.find((t) => t.id === id);
  // Con el orden de turnos definido la partida ya empezó: los equipos quedan fijos hasta reiniciarla.
  const STARTED = 'La partida ya empezó: reiníciala para cambiar los equipos.';
  const playing = (state, status) => {
    if (!state.current) throw new AppError(409, 'No hay una pregunta abierta.');
    if (state.current.status !== status) throw new AppError(409, 'Esa acción ya no aplica a esta pregunta.');
    return state.current;
  };

  /** Cambia una partida y devuelve su vista de organizador. */
  const admin = async (store, body, change) => {
    const meta = await partida(store, body);
    return transaction(store, (state) => (change(state), view(state, meta, true)), meta.record);
  };

  // Participantes posibles: los registrados en el intercambio y los que el organizador espera y aún no se registran.
  const roster = async (store) => {
    const { state } = await load(store);
    const registered = Object.values(state.people).map((p) => p.name).sort((a, b) => a.localeCompare(b, 'es'));
    const pending = (state.expected ?? []).filter((name) => !registered.some((other) => isSamePerson(name, other)));
    return { registered, pending };
  };
  const knownMember = async (store, rawName) => {
    const name = cleanName(rawName);
    const { registered, pending } = await roster(store);
    const known = [...registered, ...pending].find((n) => nameKey(n) === nameKey(name));
    if (!known) throw new AppError(404, 'Esa persona no es parte del intercambio.');
    return known;
  };

  const stateOf = async (store, body) => {
    const meta = await partida(store, body);
    const { state } = await load(store, meta.record);
    return { ...view(state, meta, true), ...(await roster(store)), board: state.board };
  };

  /** Resumen de cada partida (para listas): nombre, equipos, jugadores y organizadores. */
  async function summaries(store) {
    const { items } = await index(store);
    return Promise.all(
      items.map(async (item) => {
        const { state } = await load(store, gameId(item.id));
        return {
          id: item.id,
          name: item.name,
          teams: state.teams.length,
          players: Object.values(state.members).map((m) => m.name),
          organizers: Object.values(state.organizers ?? {}),
        };
      }),
    );
  }

  // Cuando alguien que estaba pendiente se registra (aunque lo haga con apellidos o apodo distinto), conserva su lugar.
  const adopt = async (store, fullName) => {
    const key = nameKey(fullName);
    // Solo se adopta a quien sigue pendiente: quien ya tiene cuenta conserva su lugar aunque el nombre se parezca ("prueba" y "prueba1").
    const taken = new Set(Object.values((await load(store)).state.people).map((person) => nameKey(person.name)));
    for (const item of (await index(store)).items) {
      await transaction(
        store,
        (state) => {
          for (const [oldKey, member] of Object.entries(state.members)) {
            if (oldKey !== key && !taken.has(oldKey) && !state.members[key] && isSamePerson(member.name, fullName)) {
              delete state.members[oldKey];
              state.members[key] = { ...member, name: fullName };
            }
          }
          const organizers = (state.organizers ??= {});
          for (const [oldKey, name] of Object.entries(organizers)) {
            if (oldKey !== key && !taken.has(oldKey) && !organizers[key] && isSamePerson(name, fullName)) {
              delete organizers[oldKey];
              organizers[key] = fullName;
            }
          }
        },
        gameId(item.id),
      );
    }
  };

  /** ¿Quien trae nombre y contraseña organiza esta partida? (valida la contraseña igual que un jugador). */
  const authorize = async (store, credentials, body) => {
    const person = await asPerson(store, credentials ?? {});
    const meta = await partida(store, body);
    const { state } = await load(store, meta.record);
    if (!state.organizers?.[nameKey(person.name)]) throw new AppError(403, 'No organizas esta partida.');
  };

  // Quien organiza una partida no juega en ella: no tiene equipo, no toca el timbre ni tira el dado.
  const NOT_PLAYER = 'Quien organiza la partida no juega en ella.';
  const organizes = (state, name) => !!state.organizers?.[nameKey(name)];

  const assign = (state, name, team) => {
    if (team && organizes(state, name)) throw new AppError(409, NOT_PLAYER);
    if (team && !teamOf(state, team)) throw new AppError(404, 'Ese equipo no existe.');
    if (state.current && state.current.status !== 'done') {
      throw new AppError(409, 'Espera a que termine la pregunta para cambiar de equipo.');
    }
    state.members[nameKey(name)] = { ...state.members[nameKey(name)], name, team: team || null };
  };

  const routes = {
    // ----- Jugadores -----
    '/api/jeopardy/list': async (store) => ({ partidas: await summaries(store) }),

    '/api/jeopardy/state': async (store, body) => {
      const meta = await partida(store, body);
      return view((await load(store, meta.record)).state, meta);
    },

    '/api/jeopardy/join': async (store, body) => {
      const person = await asPerson(store, body);
      const meta = await partida(store, body);
      return transaction(
        store,
        (state) => {
          if (!state.members[nameKey(person.name)]) throw new AppError(403, 'No estás asignado a esta partida.');
          if (!body.team) throw new AppError(400, 'Elige un equipo.');
          assign(state, person.name, String(body.team));
          return view(state, meta);
        },
        meta.record,
      );
    },

    // Una reacción de un participante (👍 🎉 😡 👽 ❤️): flota unos segundos en la pantalla. Máximo una por segundo y persona.
    '/api/jeopardy/react': async (store, body) => {
      if (!REACTIONS.includes(body.kind)) throw new AppError(400, 'Esa reacción no existe.');
      const person = await asPerson(store, body);
      const meta = await partida(store, body);
      return transaction(
        store,
        (state) => {
          const member = state.members[nameKey(person.name)];
          if (!member) throw new AppError(409, 'No estás en esta partida.');
          const now = Date.now();
          if (now - (member.reactedAt ?? 0) < 1000) throw new AppError(429, 'Más despacio.');
          member.reactedAt = now;
          state.reactSeq = (state.reactSeq ?? 0) + 1;
          state.reactions = [...(state.reactions ?? []), { id: state.reactSeq, kind: body.kind, name: person.name }].slice(-12);
          return view(state, meta);
        },
        meta.record,
      );
    },

    '/api/jeopardy/buzz': async (store, body) => {
      const person = await asPerson(store, body);
      const meta = await partida(store, body);
      return transaction(
        store,
        (state) => {
          const cur = state.current;
          if (cur?.status === 'answering') throw new AppError(409, `${cur.buzz.name} se adelantó.`);
          if (cur?.status !== 'open') throw new AppError(409, 'El timbre todavía no está abierto.');
          if (organizes(state, person.name)) throw new AppError(409, NOT_PLAYER);
          const member = state.members[nameKey(person.name)];
          if (!member?.team) throw new AppError(409, 'Primero elige tu equipo.');
          if (cur.locked.includes(member.team)) throw new AppError(409, 'Tu equipo ya falló en esta pregunta.');
          cur.status = 'answering';
          cur.buzz = { name: person.name, team: member.team };
          return view(state, meta);
        },
        meta.record,
      );
    },

    // Partidas que organiza esta cuenta.
    '/api/jeopardy/me': async (store, body) => {
      const person = await asPerson(store, body);
      const mine = [];
      for (const item of (await index(store)).items) {
        const { state } = await load(store, gameId(item.id));
        if (state.organizers?.[nameKey(person.name)]) mine.push({ id: item.id, name: item.name });
      }
      return { partidas: mine, organizer: mine.length > 0 };
    },

    // ----- Solo organizador general: partidas, permisos y miembros -----
    '/api/admin/jeopardy/partidas': async (store) => ({ partidas: await summaries(store), ...(await roster(store)) }),

    '/api/admin/jeopardy/partida-create': async (store, body) => {
      const name = text(body.name, LIMITS.name, 'el nombre de la partida');
      const copy = body.copy ? await partida(store, { p: body.copy }) : null;
      const board = copy ? structuredClone((await load(store, copy.record)).state.board) : null;
      const created = await transaction(
        store,
        (state) => {
          if (state.items.length >= LIMITS.partidas) throw new AppError(409, `Máximo ${LIMITS.partidas} partidas.`);
          if (state.items.some((item) => nameKey(item.name) === nameKey(name))) throw new AppError(409, 'Ya hay una partida con ese nombre.');
          const item = { id: String(state.next++), name };
          state.items.push(item);
          return item;
        },
        INDEX_ID,
      );
      if (board) await transaction(store, (state) => { state.board = board; }, gameId(created.id));
      return { partidas: await summaries(store), created: created.id };
    },

    '/api/admin/jeopardy/partida-rename': async (store, body) => {
      const name = text(body.name, LIMITS.name, 'el nombre de la partida');
      await partida(store, body);
      await transaction(
        store,
        (state) => {
          if (state.items.some((item) => item.id !== body.p && nameKey(item.name) === nameKey(name))) throw new AppError(409, 'Ya hay una partida con ese nombre.');
          state.items.find((item) => item.id === body.p).name = name;
        },
        INDEX_ID,
      );
      return { partidas: await summaries(store) };
    },

    // Solo se quita de la lista; no se puede quedar sin ninguna.
    '/api/admin/jeopardy/partida-delete': async (store, body) => {
      await partida(store, body);
      await transaction(
        store,
        (state) => {
          if (state.items.length <= 1) throw new AppError(409, 'Debe quedar al menos una partida.');
          state.items = state.items.filter((item) => item.id !== body.p);
        },
        INDEX_ID,
      );
      return { partidas: await summaries(store) };
    },

    '/api/admin/jeopardy/organizer-set': async (store, body) => {
      const known = await knownMember(store, body.name);
      await admin(store, body, (state) => {
        const organizers = (state.organizers ??= {});
        const member = state.members[nameKey(known)];
        if (body.on === true && member?.team) {
          // Al volverse organizador deja de jugar: sale de su equipo (y de tirar el dado, si lo iban a hacer por él).
          if (state.turno?.order) throw new AppError(409, `${known} ya está jugando en un equipo y la partida ya empezó.`);
          if (state.current && state.current.status !== 'done') throw new AppError(409, 'Espera a que termine la pregunta.');
          if (state.turno?.reps?.[member.team] === member.name) delete state.turno.reps[member.team];
          member.team = null;
        }
        if (body.on === true) organizers[nameKey(known)] = known;
        else delete organizers[nameKey(known)];
      });
      return { partidas: await summaries(store) };
    },

    // Agregar o quitar miembros cambia la lista del intercambio (es la misma gente).
    '/api/admin/jeopardy/member-add': async (store, body) => {
      const names = String(body.names ?? '').split(/[,\n]/).filter((n) => n.trim()).map(cleanName);
      if (!names.length) throw new AppError(400, 'Escribe al menos un nombre.');
      await transaction(store, (state) => {
        const known = () => [...Object.values(state.people).map((p) => p.name), ...(state.expected ??= [])];
        for (const name of names) {
          if (known().some((other) => isSamePerson(name, other) || isSamePerson(other, name))) throw new AppError(409, `${name} ya está en la lista.`);
          if (known().length >= MAX_PEOPLE) throw new AppError(409, 'La lista está llena.');
          state.expected.push(name);
        }
      });
      return { partidas: await summaries(store), ...(await roster(store)) };
    },

    '/api/admin/jeopardy/member-remove': async (store, body) => {
      const name = cleanName(body.name);
      await transaction(store, (state) => {
        const person = state.people[nameKey(name)];
        if (person && state.drawn) throw new AppError(409, 'El sorteo ya se hizo: anúlalo antes de quitar a alguien del intercambio.');
        const same = (other) => nameKey(other) === nameKey(name) || isSamePerson(other, name);
        if (!person && !(state.expected ?? []).some(same)) throw new AppError(404, 'No está en la lista.');
        delete state.people[nameKey(name)];
        state.expected = (state.expected ?? []).filter((other) => !same(other));
      });
      for (const item of (await index(store)).items) {
        await transaction(
          store,
          (state) => {
            delete state.members[nameKey(name)];
            delete (state.organizers ??= {})[nameKey(name)];
          },
          gameId(item.id),
        );
      }
      return { partidas: await summaries(store), ...(await roster(store)) };
    },

    // ----- Organizador general u organizador de esa partida -----
    '/api/admin/jeopardy/state': (store, body) => stateOf(store, body),

    '/api/admin/jeopardy/save-board': (store, body) => {
      const board = cleanBoard(body.board);
      return admin(store, body, (state) => {
        state.board = board;
        state.used = {};
        state.current = null;
      });
    },

    '/api/admin/jeopardy/team-add': (store, body) => {
      const name = cleanName(body.name);
      return admin(store, body, (state) => {
        if (state.turno?.order) throw new AppError(409, STARTED);
        if (state.teams.length >= LIMITS.teams) throw new AppError(409, `Máximo ${LIMITS.teams} equipos.`);
        if (state.teams.some((t) => nameKey(t.name) === nameKey(name))) throw new AppError(409, 'Ya hay un equipo con ese nombre.');
        state.teams.push({ id: `t${state.nextTeam++}`, name, score: 0 });
      });
    },

    '/api/admin/jeopardy/team-rename': (store, body) => {
      const name = cleanName(body.name);
      return admin(store, body, (state) => {
        const team = teamOf(state, body.id);
        if (!team) throw new AppError(404, 'Ese equipo no existe.');
        if (state.teams.some((t) => t.id !== team.id && nameKey(t.name) === nameKey(name))) throw new AppError(409, 'Ya hay un equipo con ese nombre.');
        team.name = name;
      });
    },

    '/api/admin/jeopardy/team-remove': (store, body) =>
      admin(store, body, (state) => {
        if (state.turno?.order) throw new AppError(409, STARTED);
        if (state.current && state.current.status !== 'done') throw new AppError(409, 'Termina la pregunta primero.');
        if (!teamOf(state, body.id)) throw new AppError(404, 'Ese equipo no existe.');
        state.teams = state.teams.filter((t) => t.id !== body.id);
        state.turno = null;
        for (const member of Object.values(state.members)) if (member.team === body.id) member.team = null;
      }),

    // Mete o saca a alguien de esta partida y le pone equipo (`in: false` lo saca).
    '/api/admin/jeopardy/assign': async (store, body) => {
      const known = await knownMember(store, body.name);
      return admin(store, body, (state) => {
        if (body.in === false) {
          if (state.current && state.current.status !== 'done') throw new AppError(409, 'Espera a que termine la pregunta.');
          delete state.members[nameKey(known)];
          return;
        }
        assign(state, known, body.team || null);
      });
    },

    // Pone a alguien en un grupo de afinidad (1 a 6) o lo quita (`group` vacío). Sin grupo no se reparte al azar.
    '/api/admin/jeopardy/group-set': async (store, body) => {
      const known = await knownMember(store, body.name);
      const group = body.group === null || body.group === '' || body.group === undefined ? null : Number(body.group);
      if (group !== null && (!Number.isInteger(group) || group < 1 || group > LIMITS.groups)) throw new AppError(400, `Los grupos van del 1 al ${LIMITS.groups}.`);
      return admin(store, body, (state) => {
        const member = state.members[nameKey(known)];
        if (!member) throw new AppError(404, 'Esa persona no está en esta partida.');
        if (group === null) delete member.group;
        else member.group = group;
      });
    },

    // Reparte al azar entre los equipos que ya existen: cada grupo se divide parejo, así los equipos quedan equilibrados.
    // Quien no tiene grupo no se mueve.
    '/api/admin/jeopardy/teams-random': (store, body) =>
      admin(store, body, (state) => {
        if (state.current && state.current.status !== 'done') throw new AppError(409, 'Espera a que termine la pregunta.');
        if (state.teams.length < 2) throw new AppError(409, 'Crea al menos dos equipos.');
        const byGroup = new Map();
        for (const member of Object.values(state.members)) {
          if (!member.group) continue;
          if (!byGroup.has(member.group)) byGroup.set(member.group, []);
          byGroup.get(member.group).push(member);
        }
        if (!byGroup.size) throw new AppError(409, 'Nadie tiene grupo todavía.');
        let turn = randomInt(state.teams.length);
        for (const [, people] of [...byGroup].sort((x, y) => x[0] - y[0])) {
          for (let i = people.length - 1; i > 0; i--) {
            const j = randomInt(i + 1);
            [people[i], people[j]] = [people[j], people[i]];
          }
          for (const member of people) member.team = state.teams[turn++ % state.teams.length].id;
        }
      }),

    // Sorteo de equipos «como en el Mundial»: deja los equipos vacíos y prepara el orden en que saldrán los nombres.
    // Cada bombo (grupo) se reparte parejo entre los equipos. Los nombres salen de uno en uno, por turno de equipo
    // (1, 2, 3, 1, 2, 3…), y dentro de cada equipo en cualquier orden.
    // Quien no tiene bombo no entra.
    '/api/admin/jeopardy/sorteo-start': (store, body) => {
      if (!Array.isArray(body.names) || body.names.length < 2 || body.names.length > LIMITS.teams) throw new AppError(400, `Pon entre 2 y ${LIMITS.teams} equipos.`);
      const names = body.names.map(cleanName);
      if (new Set(names.map(nameKey)).size !== names.length) throw new AppError(400, 'Los equipos no pueden repetir nombre.');
      return admin(store, body, (state) => {
        if (state.turno?.order) throw new AppError(409, STARTED);
        if (state.current && state.current.status !== 'done') throw new AppError(409, 'Espera a que termine la pregunta.');
        const bombos = new Map();
        for (const member of Object.values(state.members)) {
          if (!member.group || organizes(state, member.name)) continue; // los organizadores no entran a la tómbola
          if (!bombos.has(member.group)) bombos.set(member.group, []);
          bombos.get(member.group).push(member.name);
        }
        if (!bombos.size) throw new AppError(409, 'Faltan los grupos de las personas: asígnalos en «Equipos y jugadores».');
        // 1) Cada bombo se reparte parejo entre los equipos (así quedan equilibrados).
        const lists = names.map(() => []);
        let turn = randomInt(names.length);
        for (const [, people] of [...bombos].sort((x, y) => x[0] - y[0])) {
          for (let i = people.length - 1; i > 0; i--) {
            const j = randomInt(i + 1);
            [people[i], people[j]] = [people[j], people[i]];
          }
          for (const name of people) lists[turn++ % names.length].push(name);
        }
        // 2) El orden de salida: un nombre para el equipo 1, otro para el 2, otro para el 3… y vuelta a empezar.
        //    Dentro de cada equipo los nombres salen al azar, sin importar de qué bombo sean.
        for (const list of lists) {
          for (let i = list.length - 1; i > 0; i--) {
            const j = randomInt(i + 1);
            [list[i], list[j]] = [list[j], list[i]];
          }
        }
        const plan = [];
        while (lists.some((list) => list.length)) {
          lists.forEach((list, team) => { if (list.length) plan.push({ name: list.pop(), team }); });
        }
        state.teams = names.map((name, i) => ({ id: state.teams[i]?.id ?? `t${state.nextTeam++}`, name, score: 0 }));
        for (const member of Object.values(state.members)) member.team = null;
        state.used = {};
        state.current = null;
        state.sorteo = { plan, shown: 0 };
        state.turno = null;
      });
    },

    // Saca el siguiente nombre de la tómbola y lo mete a su equipo.
    '/api/admin/jeopardy/sorteo-next': (store, body) =>
      admin(store, body, (state) => {
        const sorteo = state.sorteo;
        if (!sorteo) throw new AppError(409, 'No hay un sorteo en curso.');
        if (sorteo.shown >= sorteo.plan.length) throw new AppError(409, 'Ya salieron todos los nombres.');
        const draw = sorteo.plan[sorteo.shown++];
        const member = state.members[nameKey(draw.name)];
        if (member) member.team = state.teams[draw.team].id;
      }),

    // Termina el sorteo (cuando ya salieron todos) y deja ver el tablero.
    '/api/admin/jeopardy/sorteo-end': (store, body) =>
      admin(store, body, (state) => {
        if (state.sorteo && state.sorteo.shown < state.sorteo.plan.length) throw new AppError(409, 'Faltan nombres por salir.');
        state.sorteo = null;
      }),

    // Arma los equipos de una vez: nombres (2 a 8) y a qué equipo va cada persona (posición en la lista de nombres).
    // Los equipos existentes se reutilizan por posición; todos quedan en 0 puntos. Quien no viene en `assign` queda sin equipo.
    '/api/admin/jeopardy/teams-set': (store, body) => {
      if (!Array.isArray(body.names) || body.names.length < 2 || body.names.length > LIMITS.teams) throw new AppError(400, `Pon entre 2 y ${LIMITS.teams} equipos.`);
      const names = body.names.map(cleanName);
      if (new Set(names.map(nameKey)).size !== names.length) throw new AppError(400, 'Los equipos no pueden repetir nombre.');
      const assign = body.assign && typeof body.assign === 'object' ? body.assign : {};
      return admin(store, body, (state) => {
        if (state.turno?.order) throw new AppError(409, STARTED);
        if (state.current && state.current.status !== 'done') throw new AppError(409, 'Espera a que termine la pregunta.');
        const teams = names.map((name, i) => ({ id: state.teams[i]?.id ?? `t${state.nextTeam++}`, name, score: 0 }));
        for (const [person, index] of Object.entries(assign)) {
          if (!state.members[nameKey(person)]) throw new AppError(404, `${person} no está en esta partida.`);
          if (organizes(state, person)) throw new AppError(409, `${person}: ${NOT_PLAYER.toLowerCase()}`);
          if (!Number.isInteger(index) || index < 0 || index >= teams.length) throw new AppError(400, 'Equipo inválido.');
        }
        state.teams = teams;
        state.turno = null;
        for (const [key, member] of Object.entries(state.members)) {
          const hit = Object.entries(assign).find(([person]) => nameKey(person) === key);
          member.team = hit ? teams[hit[1]].id : null;
        }
      });
    },

    '/api/admin/jeopardy/pick': (store, body) =>
      admin(store, body, (state) => {
        const { c, r } = body;
        const rows = state.board.categories[0].clues.length;
        if (!Number.isInteger(c) || !Number.isInteger(r) || c < 0 || r < 0 || c >= state.board.categories.length || r >= rows) {
          throw new AppError(400, 'Esa casilla no existe.');
        }
        if (state.current) throw new AppError(409, 'Cierra la pregunta actual primero.');
        if (state.used[cellKey(c, r)]) throw new AppError(409, 'Esa pregunta ya salió.');
        if (!state.teams.length) throw new AppError(409, 'Crea al menos un equipo.');
        if (!state.turno?.order) throw new AppError(409, 'Primero define el orden de turnos.');
        state.used[cellKey(c, r)] = true;
        state.current = { c, r, status: 'reading', buzz: null, locked: [] };
      }),

    '/api/admin/jeopardy/open': (store, body) => admin(store, body, (state) => {
        // Abrir el timbre corta la cuenta: significa que el equipo del turno se equivocó.
        const cur = playing(state, 'reading');
        cur.status = 'open';
        delete cur.timerEnd;
        // El equipo del turno ya falló: no puede ganarle el timbre a los demás.
        const { order, i } = state.turno;
        cur.locked.push(order[i % order.length]);
      }),

    // El Asistente (pantalla privada del organizador) avisa que sigue abierto.
    '/api/admin/jeopardy/assistant-ping': (store, body) =>
      admin(store, body, (state) => {
        state.assistantAt = body.off === true ? 0 : Date.now();
      }),

    // Acertó o falló. Con un Asistente abierto se califica sin mostrar la respuesta en el tablero; sin Asistente,
    // primero hay que mostrarla. `steal: true` (falló con la respuesta aún oculta): ese equipo queda bloqueado y el timbre
    // se reabre para los demás. Los puntos se aplican solos.
    '/api/admin/jeopardy/judge': (store, body) =>
      admin(store, body, (state) => {
        const cur = playing(state, 'answering');
        if (!cur.shown && !assistantOpen(state)) throw new AppError(409, 'Primero muestra la respuesta, o abre el Asistente para calificar sin mostrarla.');
        const team = teamOf(state, cur.buzz.team);
        const value = valueOf(state.board, cur.r);
        const correct = body.correct === true;
        if (correct) team.score += value;
        else if (state.board.penalty) team.score -= value;
        if (!correct && body.steal === true && !cur.shown) {
          cur.locked.push(team.id);
          cur.buzz = null;
          cur.status = state.teams.some((t) => !cur.locked.includes(t.id)) ? 'open' : 'done';
          if (cur.status === 'done') cur.result = null;
          return;
        }
        cur.result = { team: team.id, name: cur.buzz.name, correct };
        cur.status = 'done';
      }),

    // Con la respuesta ya revelada, el organizador marca si ese equipo acertó o falló y los puntos se aplican solos.
    '/api/admin/jeopardy/award': (store, body) =>
      admin(store, body, (state) => {
        const cur = playing(state, 'done');
        if (cur.result) throw new AppError(409, 'Esta pregunta ya tiene resultado.');
        const team = teamOf(state, body.team);
        if (!team) throw new AppError(404, 'Ese equipo no existe.');
        const value = valueOf(state.board, cur.r);
        if (body.correct === true) {
          team.score += value;
          cur.result = { team: team.id, name: null, correct: true };
        } else {
          if (state.board.penalty) team.score -= value;
          cur.result = { team: team.id, name: null, correct: false };
        }
      }),

    // Nadie supo: se muestra la respuesta.
    // Turnos. 1) El organizador elige a una persona de cada equipo; 2) esas personas tiran un dado en su celular:
    // el que saca más va primero. Los empatados vuelven a tirar entre ellos hasta desempatar.
    '/api/admin/jeopardy/turn-rep': (store, body) =>
      admin(store, body, (state) => {
        const t = (state.turno ??= { reps: {}, slots: null, rolling: [], rolls: {}, last: {}, order: null, i: 0 });
        if (t.slots) throw new AppError(409, 'Ya están los dados: reinícialos para cambiar a alguien.');
        if (!teamOf(state, body.team)) throw new AppError(404, 'Ese equipo no existe.');
        const member = state.members[nameKey(String(body.name ?? ''))];
        if (member && organizes(state, member.name)) throw new AppError(409, NOT_PLAYER);
        if (!member || member.team !== body.team) throw new AppError(409, 'Esa persona no está en ese equipo.');
        if (t.reps[body.team] === member.name) delete t.reps[body.team];
        else t.reps[body.team] = member.name;
      }),

    '/api/admin/jeopardy/turn-start': (store, body) =>
      admin(store, body, (state) => {
        const t = state.turno;
        if (state.teams.length < 2) throw new AppError(409, 'Hacen falta al menos dos equipos.');
        if (!t || state.teams.some((team) => !t.reps[team.id])) throw new AppError(409, 'Elige a una persona de cada equipo.');
        t.slots = [state.teams.map((team) => team.id)];
        t.rolling = [...t.slots[0]];
        t.rolls = {};
        t.last = {};
        t.order = null;
        t.i = 0;
      }),

    // Quita los dados y el orden (se conservan las personas elegidas).
    '/api/admin/jeopardy/turn-reset': (store, body) =>
      admin(store, body, (state) => {
        if (!state.turno) return;
        Object.assign(state.turno, { slots: null, rolling: [], rolls: {}, last: {}, order: null, i: 0 });
      }),

    '/api/admin/jeopardy/turn-next': (store, body) =>
      admin(store, body, (state) => {
        const t = state.turno;
        if (!t?.order) throw new AppError(409, 'Todavía no hay orden de turnos.');
        t.i = (t.i + 1) % t.order.length;
      }),

    // El representante de un equipo tira su dado (valor al azar del 1 al 6).
    '/api/jeopardy/turn-roll': async (store, body) => {
      const person = await asPerson(store, body);
      const meta = await partida(store, body);
      return transaction(
        store,
        (state) => {
          const t = state.turno;
          const member = state.members[nameKey(person.name)];
          if (organizes(state, person.name)) throw new AppError(409, NOT_PLAYER);
          if (!t?.rolling?.length) throw new AppError(409, 'Todavía no se tiran los dados.');
          const team = member?.team;
          if (!team || t.reps[team] !== member.name) throw new AppError(409, 'Solo tira quien representa a su equipo.');
          if (!t.rolling.includes(team)) throw new AppError(409, 'Tu equipo no tiene que tirar ahora.');
          if (t.rolls[team] !== undefined) throw new AppError(409, 'Ya tiraste. Espera a los demás.');
          t.rolls[team] = randomInt(1, 7);
          t.last[team] = t.rolls[team];
          if (t.rolling.every((id) => t.rolls[id] !== undefined)) {
            // Cada grupo empatado se abre en grupos por puntos, de mayor a menor; lo que siga empatado vuelve a tirar.
            t.slots = t.slots.flatMap((slot) => {
              if (slot.length === 1) return [slot];
              const byValue = new Map();
              for (const id of slot) byValue.set(t.rolls[id], [...(byValue.get(t.rolls[id]) ?? []), id]);
              return [...byValue].sort((x, y) => y[0] - x[0]).map(([, ids]) => ids);
            });
            t.rolls = {};
            t.rolling = t.slots.filter((slot) => slot.length > 1).flat();
            if (!t.rolling.length) { t.order = t.slots.flat(); t.i = 0; }
          }
          return view(state, meta);
        },
        meta.record,
      );
    },

    // Quien representa a su equipo en los dados le puede cambiar el nombre desde su celular, mientras no haya orden de turnos.
    '/api/jeopardy/team-rename': async (store, body) => {
      const person = await asPerson(store, body);
      const name = cleanName(body.team);
      const meta = await partida(store, body);
      return transaction(
        store,
        (state) => {
          const member = state.members[nameKey(person.name)];
          const team = teamOf(state, member?.team);
          if (organizes(state, person.name)) throw new AppError(409, NOT_PLAYER);
          if (!team || state.turno?.reps?.[team.id] !== member.name) throw new AppError(409, 'Solo quien tira el dado por su equipo le cambia el nombre.');
          if (state.turno.order) throw new AppError(409, 'La partida ya empezó.');
          if (state.teams.some((t) => t.id !== team.id && nameKey(t.name) === nameKey(name))) throw new AppError(409, 'Ya hay un equipo con ese nombre.');
          team.name = name;
          return view(state, meta);
        },
        meta.record,
      );
    },

    // Duración de la cuenta regresiva: solo 10, 20, 30 segundos o 1 minuto.
    '/api/admin/jeopardy/timer-set': (store, body) => {
      if (!TIMER_OPTIONS.includes(body.seconds)) throw new AppError(400, 'Elige 10, 20, 30 o 60 segundos.');
      return admin(store, body, (state) => {
        state.timerSeconds = body.seconds;
      });
    },

    // Arranca la cuenta regresiva de la pregunta abierta, con la duración elegida.
    '/api/admin/jeopardy/timer-start': (store, body) =>
      admin(store, body, (state) => {
        const cur = state.current;
        if (!cur || cur.status === 'done') throw new AppError(409, 'No hay una pregunta en juego.');
        cur.timerEnd = Date.now() + (state.timerSeconds ?? 30) * 1000;
      }),

    '/api/admin/jeopardy/reveal': (store, body) =>
      admin(store, body, (state) => {
        const cur = state.current;
        if (!cur || cur.status === 'done') throw new AppError(409, 'No hay nada que mostrar.');
        // Con un equipo contestando, la respuesta se muestra y falta que el organizador diga si acertó.
        if (cur.status === 'answering') { cur.shown = true; return; }
        cur.status = 'done';
      }),

    // Cerrar una pregunta que todavía no se leía devuelve la casilla al tablero.
    '/api/admin/jeopardy/close': (store, body) =>
      admin(store, body, (state) => {
        const cur = state.current;
        // Con la cuenta iniciada no se sale hasta que la pregunta termine, sea cual sea el resultado.
        if (cur && cur.status !== 'done' && (cur.status !== 'reading' || cur.timerEnd)) throw new AppError(409, 'Termina la pregunta primero.');
        // Ya con la respuesta a la vista, solo se sale cuando alguien acertó o falló (o todos fallaron): los puntos ya se movieron.
        if (cur?.status === 'done' && cur.result === undefined) throw new AppError(409, 'Primero marca si acertó o falló.');
        if (cur?.status === 'reading') delete state.used[cellKey(cur.c, cur.r)];
        // Una pregunta que sí se jugó pasa el turno al siguiente equipo.
        else if (cur && state.turno?.order) state.turno.i = (state.turno.i + 1) % state.turno.order.length;
        state.current = null;
      }),

    '/api/admin/jeopardy/score': (store, body) => {
      const delta = Number(body.delta);
      if (!Number.isInteger(delta) || Math.abs(delta) > LIMITS.adjust) throw new AppError(400, 'Puntos inválidos.');
      return admin(store, body, (state) => {
        const team = teamOf(state, body.team);
        if (!team) throw new AppError(404, 'Ese equipo no existe.');
        team.score += delta;
      });
    },

    '/api/admin/jeopardy/reset': (store, body) =>
      admin(store, body, (state) => {
        for (const team of state.teams) team.score = 0;
        state.used = {};
        state.current = null;
        // Se borra el orden de turnos: vuelve el armado (equipos y dados) antes de jugar otra vez.
        if (state.turno) Object.assign(state.turno, { slots: null, rolling: [], rolls: {}, last: {}, order: null, i: 0 });
      }),
  };

  return { routes, adopt, authorize };
}
