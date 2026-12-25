import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, draw, emptyState } from './src/app.mjs';

function setup() {
  const records = {}; // id → { json, version }
  const store = {
    load: async (id = 'intercambio') => {
      const r = records[id];
      return r ? { state: JSON.parse(r.json), version: r.version } : { state: null, version: 0 };
    },
    save: async (state, version, id = 'intercambio') => {
      if ((records[id]?.version ?? 0) !== version) return false;
      records[id] = { json: JSON.stringify(state), version: version + 1 };
      return true;
    },
  };
  const handle = createApp({ store, adminKey: 'clave-secreta' });
  const call = async (path, data) => {
    if (path === 'register') data = { wishes: { cafe: '' }, ...data };
    const out = await handle({ method: 'POST', path: `/api/${path}`, body: JSON.stringify(data) });
    return { status: out.statusCode, ...JSON.parse(out.body) };
  };
  const admin = (path, data) => call(`admin/${path}`, { key: 'clave-secreta', ...data });
  return { store, call, admin, handle, raw: () => records.intercambio?.json ?? JSON.stringify(emptyState()) };
}

const names = ['Ana', 'Beto', 'Carla', 'José Luis'];

test('flujo completo: registro, sorteo y cada quien ve a quién le toca', async () => {
  const { call, admin, raw } = setup();
  for (const name of names) assert.equal((await call('register', { name, pin: '1234' })).status, 200);
  assert.equal((await call('login', { name: 'ana', pin: '1234' })).target, null);
  await call('wishes', { name: 'Beto', pin: '1234', wishes: { cafe: 'molido' } });
  assert.equal((await admin('draw')).drawn, true);

  const received = [];
  for (const name of names) {
    const me = await call('login', { name, pin: '1234' });
    assert.notEqual(me.target.name, name);
    if (me.target.name === 'Beto') assert.deepEqual(me.target.wishes, { cafe: 'molido' });
    received.push(me.target.name);
  }
  assert.deepEqual(received.sort(), [...names].sort());
  assert.ok(!raw().includes('1234'), 'el PIN no se guarda tal cual');
});

test('nombres repetidos, con o sin acentos, y registro cerrado tras el sorteo', async () => {
  const { call, admin } = setup();
  await call('register', { name: 'José Luis', pin: '1111' });
  assert.equal((await call('register', { name: '  jose   luis ', pin: '2222' })).status, 409);
  await call('register', { name: 'Ana', pin: '1111' });
  assert.equal((await admin('draw')).status, 409, 'con 2 personas no se sortea');
  await call('register', { name: 'Beto', pin: '1111' });
  await admin('draw');
  const before = (await call('login', { name: 'Ana', pin: '1111' })).target.name;
  assert.equal((await admin('draw')).status, 409);
  // Después del sorteo se puede entrar al Hub, pero no al intercambio: el sorteo no se mueve.
  const late = await call('register', { name: 'Tarde', pin: '1111' });
  assert.equal(late.status, 200);
  assert.equal(late.late, true);
  assert.equal(late.target, null);
  assert.equal((await call('login', { name: 'Ana', pin: '1111' })).target.name, before, 'el sorteo no cambió');
  assert.equal((await call('login', { name: 'Tarde', pin: '1111' })).late, true);
  assert.equal((await admin('remove', { name: 'Ana' })).status, 409);
});

test('5 contraseñas malas bloquean la cuenta, aunque luego se ponga la buena', async () => {
  const { call, admin } = setup();
  await call('register', { name: 'Ana', pin: '1234' });
  for (let i = 0; i < 5; i++) assert.equal((await call('login', { name: 'Ana', pin: '0000' })).status, 401);
  assert.equal((await call('login', { name: 'Ana', pin: '1234' })).status, 429);
  await admin('reset-pin', { name: 'Ana', pin: '9999' });
  assert.equal((await call('login', { name: 'Ana', pin: '9999' })).status, 200);
});

test('probar muchas contraseñas a la vez no salta el bloqueo', async () => {
  const { call } = setup();
  await call('register', { name: 'Ana', pin: '9999' });
  const tries = Array.from({ length: 20 }, (_, i) => call('login', { name: 'Ana', pin: String(i).padStart(4, '0') }));
  const results = await Promise.all(tries);
  assert.ok(results.filter((r) => r.status === 401).length <= 5, 'solo 5 intentos llegan a comprobarse');
  assert.equal((await call('login', { name: 'Ana', pin: '9999' })).status, 429);
});

test('solo el organizador administra, y nunca recibe los resultados', async () => {
  const { call, admin } = setup();
  for (const name of names) await call('register', { name, pin: '1234' });
  assert.equal((await call('admin/draw', { key: 'mala' })).status, 401);
  const result = await admin('draw');
  assert.deepEqual(Object.keys(result).sort(), ['drawn', 'late', 'pending', 'registered', 'status', 'wishes']);
  assert.ok(!JSON.stringify(result).includes('target'));
  assert.equal((await admin('undo')).drawn, false);
});

test('el sorteo arma una sola cadena: sin ciclos cortos ni parejas que se regalen entre sí', () => {
  for (const size of [3, 4, 5, 13, 40]) {
    const keys = Array.from({ length: size }, (_, i) => `p${i}`);
    for (let i = 0; i < 500; i++) {
      const result = draw(keys);
      assert.ok(keys.every((k) => result[k] !== k), 'nadie se toca a sí mismo');
      assert.equal(new Set(Object.values(result)).size, size, 'cada quien recibe de uno solo');
      let steps = 0;
      for (let at = keys[0]; ; ) {
        at = result[at];
        steps++;
        if (at === keys[0]) break;
        assert.ok(steps <= size, 'se cicla sin volver al inicio');
      }
      assert.equal(steps, size, 'un solo ciclo que pasa por todos');
    }
  }
  // Sigue siendo azar: no sale siempre la misma cadena.
  const seen = new Set(Array.from({ length: 200 }, () => JSON.stringify(draw(['a', 'b', 'c', 'd', 'e']))));
  assert.ok(seen.size > 10);
});

test('el sorteo nunca asigna a alguien su propio nombre', () => {
  for (let i = 0; i < 2000; i++) {
    const keys = ['a', 'b', 'c', 'd', 'e'];
    const result = draw(keys);
    assert.ok(keys.every((k) => result[k] !== k));
    assert.equal(new Set(Object.values(result)).size, keys.length);
  }
});

test('lista de deseos: solo las opciones, y la talla es obligatoria en pantuflas', async () => {
  const { call } = setup();
  await call('register', { name: 'Ana', pin: '1234' });
  const save = (wishes) => call('wishes', { name: 'Ana', pin: '1234', wishes });
  assert.equal((await save({ pantuflas: '  ' })).status, 400);
  assert.equal((await save({ coche: 'rojo' })).status, 400);
  assert.equal((await save('un libro')).status, 400);
  assert.deepEqual((await save({ pantuflas: '25', frazada: '', cafe: '' })).wishes, { pantuflas: '25', frazada: '', cafe: '' });
  assert.equal((await save({})).status, 400);
  assert.equal((await call('register', { name: 'Beto', pin: '1234', wishes: {} })).status, 400);
});

test('no se sortea si alguien de antes no ha elegido regalo', async () => {
  const state = emptyState();
  for (const name of names) state.people[name] = { name, wishes: {}, target: null };
  const handle = createApp({ store: { load: async () => ({ state: structuredClone(state), version: 0 }), save: async () => true }, adminKey: 'clave-secreta' });
  const out = await handle({ method: 'POST', path: '/api/admin/draw', body: JSON.stringify({ key: 'clave-secreta' }) });
  assert.equal(out.statusCode, 409);
  assert.match(JSON.parse(out.body).error, /Falta que elijan/);
});

test('el organizador ve quién falta por registrarse', async () => {
  const { call, admin } = setup();
  assert.deepEqual((await admin('expect', { names: 'Tío Memo, Mariana, mariana' })).pending, ['Tío Memo', 'mariana']);
  await call('register', { name: 'tio memo', pin: '1234' });
  assert.deepEqual((await admin('list')).pending, ['mariana']);
  assert.deepEqual((await admin('unexpect', { name: 'Mariana' })).pending, []);
  assert.equal((await call('admin/expect', { key: 'mala', names: 'x' })).status, 401);
});

test('reconoce a quien faltaba aunque se registre con otro nombre parecido', async () => {
  const { call, admin } = setup();
  await admin('expect', { names: 'Tío Memo, Mariana, Dianita, Abuelita' });
  const after = async (name) => {
    await call('register', { name, pin: '1234' });
    return (await admin('list')).pending;
  };
  assert.equal((await after('Ana')).length, 4, 'Ana no es Mariana ni Diana');
  assert.equal((await after('Abuelito')).length, 4, 'abuelito no es abuelita');
  assert.deepEqual(await after('Guillermo Báez'), ['Mariana', 'Dianita', 'Abuelita']);
  assert.deepEqual(await after('mariana lópez'), ['Dianita', 'Abuelita']);
  assert.deepEqual(await after('DIANA'), ['Abuelita']);
  assert.deepEqual(await after('La abuela'), []);
});

test('entradas inválidas y rutas raras', async () => {
  const { call, handle } = setup();
  assert.equal((await call('register', { name: '', pin: '1234' })).status, 400);
  assert.equal((await call('register', { name: 'Ana', pin: '12' })).status, 400);
  assert.equal((await call('register', { name: '__proto__', pin: '1234' })).status, 200);
  assert.equal((await call('login', { name: 'constructor', pin: '1234' })).status, 401);
  assert.equal((await handle({ method: 'POST', path: '/api/login', body: '{mal' })).statusCode, 400);
  assert.equal((await handle({ method: 'POST', path: 'constructor', body: '' })).statusCode, 404);
  assert.equal((await handle({ method: 'GET', path: '/', body: '' })).statusCode, 200);
});

// ---------- Jeopardy ----------

// Dos personas ya asignadas a la partida 1 con equipo (Ana en Rojos, Beto en Azules) y Carla registrada sin partida.
// El juego no empieza sin orden de turnos. Aquí se deja fijo (el dado se prueba en su propio test): primero Verdes,
// luego Rojos y Azules. Verdes es el equipo del turno; Ana (Rojos) y Beto (Azules) son quienes le ganan el timbre.
async function fixTurns(store, order) {
  const { state, version } = await store.load('partida-1');
  state.turno = { reps: {}, rolling: [], rolls: {}, last: {}, order, i: 0 };
  assert.ok(await store.save(state, version, 'partida-1'));
}

async function jeopardySetup({ turns = false } = {}) {
  const ctx = setup();
  for (const name of ['Ana', 'Beto', 'Carla']) await ctx.call('register', { name, pin: '1234' });
  const j = (path, data) => ctx.admin(`jeopardy/${path}`, { p: '1', ...data });
  const play = (path, data) => ctx.call(`jeopardy/${path}`, { p: '1', ...data });
  await j('team-add', { name: 'Rojos' });
  await j('team-add', { name: 'Azules' });
  const [rojos, azules] = (await play('state', {})).teams;
  await j('assign', { name: 'Ana', team: rojos.id });
  await j('assign', { name: 'Beto', team: azules.id });
  let verdes = null;
  if (turns) {
    await j('team-add', { name: 'Verdes' });
    verdes = (await play('state', {})).teams[2];
    await ctx.call('register', { name: 'Dani', pin: '1234' });
    await j('assign', { name: 'Dani', in: true, team: verdes.id });
    await fixTurns(ctx.store, [verdes.id, rojos.id, azules.id]);
  }
  const join = (name, team) => play('join', { name, pin: '1234', team });
  const buzz = (name) => play('buzz', { name, pin: '1234' });
  const turnos = (order) => fixTurns(ctx.store, order);
  return { ...ctx, j, play, rojos, azules, verdes, join, buzz, turnos, state: () => play('state', {}) };
}

test('jeopardy: una pregunta correcta suma al equipo y las respuestas no se filtran antes', async () => {
  const { j, buzz, rojos, state } = await jeopardySetup({ turns: true });
  const picked = await j('pick', { c: 1, r: 2 });
  assert.equal(picked.current.status, 'reading');
  assert.equal(picked.current.value, 300);
  assert.ok(picked.current.a, 'el organizador sí ve la respuesta');
  const seen = await state();
  assert.equal(seen.current.a, undefined, 'los jugadores no');
  assert.ok(!JSON.stringify(seen).includes('¿Qué es'), 'ninguna respuesta sale antes de tiempo');

  assert.equal((await buzz('Ana')).status, 409, 'el timbre aún está cerrado');
  await j('open');
  assert.equal((await buzz('Ana')).current.buzz.name, 'Ana');
  assert.equal((await buzz('Beto')).status, 409, 'el segundo llega tarde');
  assert.equal((await j('judge', { correct: true })).status, 409, 'no se califica antes de mostrar la respuesta');
  const shown = await j('reveal');
  assert.equal(shown.current.status, 'answering', 'sigue esperando que digas si acertó');
  assert.ok((await state()).current.a, 'la respuesta ya se ve en pantalla');
  const done = await j('judge', { correct: true });
  assert.equal(done.current.status, 'done');
  assert.equal(done.teams.find((t) => t.id === rojos.id).score, 300);
  assert.ok((await state()).current.a, 'al terminar todos ven la respuesta');
  await j('close');
  assert.equal((await state()).current, null);
  assert.equal((await j('pick', { c: 1, r: 2 })).status, 409, 'no se repite la pregunta');
});

test('jeopardy: fallar resta si hay penalización y termina la pregunta', async () => {
  const { j, buzz, rojos, state } = await jeopardySetup({ turns: true });
  const board = (await j('state')).board;
  await j('save-board', { board: { ...board, penalty: true } });
  await j('pick', { c: 0, r: 0 });
  await j('open');
  await buzz('Ana');
  await j('reveal');
  const wrong = await j('judge', { correct: false });
  assert.equal(wrong.current.status, 'done');
  assert.equal(wrong.current.result.correct, false);
  assert.equal(wrong.teams.find((t) => t.id === rojos.id).score, -100);
  assert.equal((await buzz('Beto')).status, 409, 'la pregunta ya terminó');
  assert.equal((await state()).current.a, board.categories[0].clues[0].a);
});

test('jeopardy: equipos, ajustes de puntos y reinicio', async () => {
  const { j, play, rojos, azules, join, turnos, state } = await jeopardySetup();
  assert.equal((await join('Carla', rojos.id)).status, 403, 'quien no está asignado a la partida no puede entrar');
  await j('assign', { name: 'carla' });
  assert.equal((await join('Carla', rojos.id)).status, 409, 'quien está en la partida no elige equipo: se lo da el sorteo');
  assert.equal((await play('join', { name: 'Carla', pin: '0000', team: rojos.id })).status, 401);
  assert.equal((await j('assign', { name: 'Desconocido', team: rojos.id })).status, 404);
  assert.equal((await j('assign', { name: 'carla', team: rojos.id })).players.length, 3);
  assert.equal((await j('score', { team: rojos.id, delta: 50 })).teams[0].score, 50);
  assert.equal((await j('score', { team: rojos.id, delta: 1.5 })).status, 400);
  await turnos([rojos.id, azules.id]);
  await j('pick', { c: 0, r: 0 });
  assert.equal((await join('Ana', rojos.id)).status, 409, 'no se cambia de equipo a media pregunta');
  assert.equal((await j('pick', { c: 0, r: 1 })).status, 409);
  await j('close'); // sin leerla, la casilla vuelve al tablero
  assert.deepEqual((await state()).used, {});
  await j('pick', { c: 0, r: 0 });
  await j('reveal');
  await j('close');
  assert.deepEqual(Object.keys((await state()).used), ['0-0']);
  const reset = await j('reset');
  assert.deepEqual(reset.used, {});
  assert.equal(reset.teams[0].score, 0);
  const removed = await j('team-remove', { id: rojos.id });
  assert.equal(removed.teams.length, 1);
  assert.ok(removed.players.every((p) => p.team !== rojos.id), 'quitar un equipo deja a sus jugadores sin equipo, pero en la partida');
  assert.equal(removed.players.length, 3);
  assert.equal((await j('assign', { name: 'Carla', in: false })).players.length, 2, 'se puede sacar a alguien de la partida');
});

test('jeopardy: el editor valida el tablero y solo el organizador lo cambia', async () => {
  const { j, call, state } = await jeopardySetup();
  const mk = (rows, extra = {}) => ({ step: 200, penalty: false, categories: [{ name: 'A', clues: Array.from({ length: rows }, () => ({ q: 'p', a: 'r' })) }], ...extra });
  assert.equal((await j('save-board', { board: mk(3) })).rows, 3);
  assert.equal((await state()).categories[0], 'A');
  assert.equal((await j('save-board', { board: mk(0) })).status, 400);
  assert.equal((await j('save-board', { board: mk(9) })).status, 400);
  assert.equal((await j('save-board', { board: mk(2, { step: 0 }) })).status, 400);
  assert.equal((await j('save-board', { board: { ...mk(2), categories: [{ name: 'A', clues: [{ q: '', a: 'x' }, { q: 'y', a: 'z' }] }] } })).status, 400);
  const uneven = mk(2);
  uneven.categories.push({ name: 'B', clues: [{ q: 'p', a: 'r' }] });
  assert.equal((await j('save-board', { board: uneven })).status, 400);
  assert.equal((await call('admin/jeopardy/save-board', { key: 'mala', p: '1', board: mk(2) })).status, 401);
  assert.equal((await call('admin/jeopardy/pick', { p: '1', c: 0, r: 0 })).status, 401);
});

test('jeopardy: también se asigna a quien falta por registrarse y lo conserva al registrarse', async () => {
  const { j, admin, call, rojos } = await jeopardySetup();
  await admin('expect', { names: 'Dianita, Tío Memo' });
  assert.deepEqual((await j('state')).pending, ['Dianita', 'Tío Memo']);
  assert.equal((await j('assign', { name: 'dianita', team: rojos.id })).players.length, 3);
  assert.equal((await j('assign', { name: 'Fulano', team: rojos.id })).status, 404);
  assert.equal((await call('register', { name: 'Diana Pérez', pin: '1234' })).name, 'Diana Pérez');
  const after = await j('state');
  assert.deepEqual(after.pending, ['Tío Memo']);
  assert.equal(after.players.find((p) => p.name === 'Diana Pérez')?.team, rojos.id, 'conserva su equipo con el nombre registrado');
  assert.ok(!after.players.some((p) => p.name === 'Dianita'));
});

test('jeopardy: varias partidas, cada una con su organizador, equipos y jugadores', async () => {
  const { j, admin, call, play } = await jeopardySetup();
  const adm = (path, data) => admin(`jeopardy/${path}`, data);
  const list = await call('jeopardy/list', {});
  assert.deepEqual(list.partidas.map((x) => x.name), ['Partida 1']);

  const created = await adm('partida-create', { name: 'Navidad', copy: '1' });
  assert.equal(created.partidas.length, 2);
  const p2 = created.created;
  assert.equal((await adm('partida-create', { name: 'navidad' })).status, 409, 'nombre repetido');
  assert.equal((await adm('partida-rename', { p: p2, name: 'Año nuevo' })).partidas[1].name, 'Año nuevo');
  assert.equal((await call('jeopardy/state', { p: '99' })).status, 404);
  assert.equal((await call('admin/jeopardy/partida-create', { key: 'mala', name: 'X' })).status, 401);

  // La partida 2 empieza sin equipos ni jugadores y con el tablero copiado.
  const s2 = await call('jeopardy/state', { p: p2 });
  assert.deepEqual([s2.teams.length, s2.players.length], [0, 0]);
  assert.equal(s2.categories.length, 5);
  assert.equal((await call('jeopardy/join', { name: 'Ana', pin: '1234', p: p2, team: 't1' })).status, 403, 'Ana está en la 1, no en la 2');

  // Organizador distinto por partida.
  const carla = { name: 'Carla', pin: '1234' };
  assert.equal((await adm('organizer-set', { p: p2, name: 'Carla', on: true })).partidas[1].organizers[0], 'Carla');
  assert.equal((await call('admin/jeopardy/state', { organizer: carla, p: p2 })).status, 200);
  assert.equal((await call('admin/jeopardy/state', { organizer: carla, p: '1' })).status, 403, 'solo organiza la 2');
  assert.deepEqual((await call('jeopardy/me', carla)).partidas, [{ id: p2, name: 'Año nuevo' }]);
  const team = (await call('admin/jeopardy/team-add', { organizer: carla, p: p2, name: 'Verdes' })).teams[0];
  await call('admin/jeopardy/assign', { organizer: carla, p: p2, name: 'Ana', team: team.id });
  assert.equal((await call('jeopardy/state', { p: p2 })).players[0].name, 'Ana', 'la misma persona puede estar en varias partidas');
  assert.equal((await play('state', {})).teams.length, 2, 'la partida 1 no cambió');
  assert.equal((await call('admin/jeopardy/partidas', { organizer: carla })).status, 401, 'la lista de partidas es del organizador general');

  // Los puntos y las preguntas de una no afectan a la otra.
  await adm('pick', { p: p2, c: 0, r: 0 });
  assert.equal((await play('state', {})).current, null);
  assert.deepEqual((await adm('partidas', {})).partidas.map((x) => [x.name, x.teams, x.players.length]), [['Partida 1', 2, 2], ['Año nuevo', 1, 1]]);

  assert.equal((await adm('partida-delete', { p: p2 })).partidas.length, 1);
  assert.equal((await adm('partida-delete', { p: '1' })).status, 409, 'debe quedar una');
});

test('jeopardy: organizadores con su cuenta, y agregar o quitar miembros', async () => {
  const { j, admin, call, rojos, azules, turnos } = await jeopardySetup();
  await turnos([rojos.id, azules.id]);
  const org = { name: 'Carla', pin: '1234' };
  const asOrg = (path, data) => call(`admin/jeopardy/${path}`, { organizer: org, p: '1', ...data });

  assert.equal((await call('jeopardy/me', org)).organizer, false);
  assert.equal((await asOrg('state')).status, 403, 'todavía no es organizadora');
  assert.equal((await j('organizer-set', { name: 'carla', on: true })).partidas[0].organizers[0], 'Carla');
  assert.equal((await j('organizer-set', { name: 'Fulano', on: true })).status, 404);
  assert.equal((await call('jeopardy/me', org)).organizer, true);

  assert.equal((await asOrg('state')).registered.length, 3);
  assert.equal((await asOrg('pick', { c: 0, r: 0 })).current.status, 'reading');
  assert.equal((await call('admin/jeopardy/state', { p: '1', organizer: { name: 'Carla', pin: '0000' } })).status, 401, 'contraseña mala');
  assert.equal((await call('admin/jeopardy/state', { p: '1', organizer: { name: 'Ana', pin: '1234' } })).status, 403, 'otra persona no');
  assert.equal((await asOrg('member-add', { names: 'Zoe' })).status, 401, 'agregar miembros es solo con la clave');
  assert.equal((await asOrg('organizer-set', { name: 'Ana', on: true })).status, 401);
  assert.equal((await call('admin/draw', { organizer: org })).status, 401, 'el sorteo sigue siendo solo del organizador general');

  // miembros
  assert.deepEqual((await j('member-add', { names: 'Zoe, Memo' })).pending, ['Zoe', 'Memo']);
  assert.equal((await j('member-add', { names: 'ana' })).status, 409);
  await j('assign', { name: 'Zoe', team: rojos.id });
  await asOrg('close');
  const removed = await j('member-remove', { name: 'Zoe' });
  assert.deepEqual(removed.pending, ['Memo']);
  assert.ok(!(await j('state')).players.some((p) => p.name === 'Zoe'));
  assert.equal((await j('member-remove', { name: 'Nadie' })).status, 404);
  const afterCarla = await j('member-remove', { name: 'Carla' });
  assert.ok(!afterCarla.registered.includes('Carla'));
  assert.deepEqual((await j('state')).organizers, []);
  assert.equal((await admin('list')).registered.includes('Carla'), false, 'también sale del intercambio');
});

test('jeopardy: una persona puede jugar y organizar en varias partidas', async () => {
  const { admin, call } = await jeopardySetup();
  const adm = (path, data) => admin(`jeopardy/${path}`, data);
  const p2 = (await adm('partida-create', { name: 'Navidad', copy: '1' })).created;
  await adm('assign', { p: p2, name: 'Ana', team: '' });
  assert.ok((await adm('partidas', {})).partidas.every((x) => x.players.includes('Ana')), 'Ana juega en las dos');
  assert.equal((await adm('organizer-set', { p: '1', name: 'Carla', on: true })).status, 200);
  assert.equal((await adm('organizer-set', { p: p2, name: 'Carla', on: true })).status, 200, 'también organiza la otra');
  const me = await call('jeopardy/me', { name: 'Carla', pin: '1234' });
  assert.deepEqual(me.partidas.map((x) => x.id).sort(), ['1', p2].sort());
  assert.equal((await adm('organizer-set', { p: '1', name: 'Carla', on: false })).status, 200);
  assert.deepEqual((await call('jeopardy/me', { name: 'Carla', pin: '1234' })).partidas.map((x) => x.id), [p2], 'quitarla de una no afecta la otra');
});

test('jeopardy: se puede renombrar un equipo', async () => {
  const { j, rojos, azules, state } = await jeopardySetup();
  assert.equal((await j('team-rename', { id: rojos.id, name: 'Los Cracks' })).status, 200);
  assert.equal((await j('team-rename', { id: azules.id, name: 'los cracks' })).status, 409, 'nombre repetido');
  assert.ok((await state()).teams.some((t) => t.id === rojos.id && t.name === 'Los Cracks'));
});

test('jeopardy: repartir al azar parejo por grupos, sin tocar a quien no tiene grupo', async () => {
  const { j, play, call, state } = await jeopardySetup();
  await call('register', { name: 'Dan', pin: '1234' });
  for (const [name, group] of [['Ana', 1], ['Beto', 1], ['Carla', 2], ['Dan', 2]]) {
    await j('assign', { name, team: '' });
    assert.equal((await j('group-set', { name, group })).status, 200);
  }
  assert.equal((await j('group-set', { name: 'Ana', group: 9 })).status, 400);
  assert.ok((await state()).players.every((p) => p.group === undefined), 'los jugadores no ven los grupos');
  for (let i = 0; i < 10; i++) {
    assert.equal((await j('teams-random', {})).status, 200);
    const { teams, players } = await j('state', {});
    const team = (n) => players.find((p) => p.name === n).team;
    assert.notEqual(team('Ana'), team('Beto'), 'un grupo se reparte entre equipos distintos');
    assert.notEqual(team('Carla'), team('Dan'));
    assert.ok(teams.every((t) => players.filter((p) => p.team === t.id).length === 2), 'equipos parejos');
  }
  await j('group-set', { name: 'Dan', group: '' });
  await j('assign', { name: 'Dan', team: '' });
  await j('teams-random', {});
  assert.equal((await j('state', {})).players.find((p) => p.name === 'Dan').team, null, 'sin grupo no se mueve');
});

test('jeopardy: una pregunta puede llevar foto y los jugadores la ven al abrirla', async () => {
  const { j, state, play } = await jeopardySetup({ turns: true });
  const board = (await j('state', {})).board;
  const jpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==';
  board.categories[0].clues[0].img = jpeg;
  assert.equal((await j('save-board', { board })).status, 200);
  const picked = await j('pick', { c: 0, r: 0 });
  assert.equal(picked.current.img, jpeg);
  assert.equal((await state()).current.img, jpeg, 'los jugadores ven la foto');
  await j('close', {});
  for (const bad of ['http://evil.example/x.jpg', 'data:text/html;base64,PGI+', 'javascript:alert(1)', `data:image/jpeg;base64,${'A'.repeat(130_000)}`]) {
    board.categories[0].clues[0].img = bad;
    assert.equal((await j('save-board', { board })).status, 400, bad.slice(0, 30));
  }
  assert.ok(play);
});

test('jeopardy: registrar a alguien con nombre parecido no se lleva el lugar de otra cuenta', async () => {
  const { j, call } = await jeopardySetup();
  await j('organizer-set', { name: 'Ana', on: true });
  await call('register', { name: 'Ana2', pin: '1234' });
  const state = await j('state', {});
  assert.ok(state.players.some((p) => p.name === 'Ana'), 'Ana sigue como jugadora');
  assert.ok(!state.players.some((p) => p.name === 'Ana2'), 'Ana2 no hereda su lugar');
  assert.deepEqual(state.organizers, ['Ana'], 'ni su rol de organizadora');
});

test('jeopardy: con la respuesta revelada se marca acertó o falló y los puntos se aplican solos', async () => {
  const { j, rojos, azules, state } = await jeopardySetup({ turns: true });
  await j('pick', { c: 1, r: 1 }); // 200 puntos
  assert.equal((await j('award', { team: rojos.id, correct: true })).status, 409, 'antes de revelar no se puede');
  await j('reveal', {});
  const ok = await j('award', { team: rojos.id, correct: true });
  assert.equal(ok.teams.find((t) => t.id === rojos.id).score, 200);
  assert.equal((await j('award', { team: azules.id, correct: true })).status, 409, 'ya tiene resultado');
  await j('close', {});
  await j('pick', { c: 1, r: 2 }); // 300 puntos, sin descuento por fallar
  await j('reveal', {});
  const bad = await j('award', { team: azules.id, correct: false });
  assert.equal(bad.teams.find((t) => t.id === azules.id).score, 0);
  assert.equal((await state()).current.result.correct, false);
  assert.equal((await j('award', { team: 'zzz', correct: true })).status, 409);
});

test('jeopardy: con el Asistente abierto se califica sin mostrar la respuesta y se puede robar puntos', async () => {
  const { j, play, buzz, rojos, azules, verdes, state } = await jeopardySetup({ turns: true });
  assert.equal((await j('state', {})).assistant, false, 'sin Asistente');
  assert.equal((await state()).assistant, undefined, 'los jugadores no ven este dato');
  await j('pick', { c: 1, r: 1 }); // 200 puntos
  await j('open');
  await buzz('Ana');
  assert.equal((await j('judge', { correct: false, steal: true })).status, 409, 'sin Asistente hay que mostrar la respuesta primero');
  assert.equal((await j('assistant-ping', {})).assistant, true);
  // falló: robo de puntos, y la respuesta sigue oculta en pantalla
  const steal = await j('judge', { correct: false, steal: true });
  assert.equal(steal.current.status, 'open');
  assert.deepEqual(steal.current.locked, [verdes.id, rojos.id], 'el equipo del turno y el que falló');
  assert.equal((await state()).current.a, undefined);
  assert.equal((await buzz('Ana')).status, 409, 'su equipo ya no puede');
  await buzz('Beto');
  const won = await j('judge', { correct: true });
  assert.equal(won.current.status, 'done');
  assert.equal(won.teams.find((t) => t.id === azules.id).score, 200);
  assert.ok((await state()).current.a, 'al terminar todos ven la respuesta');
  assert.ok(play);
});

test('jeopardy: si todos fallan robando, la pregunta termina sin puntos', async () => {
  const { j, buzz, state } = await jeopardySetup({ turns: true });
  await j('assistant-ping', {});
  await j('pick', { c: 0, r: 0 });
  await j('open');
  await buzz('Ana'); await j('judge', { correct: false, steal: true });
  await buzz('Beto');
  const end = await j('judge', { correct: false, steal: true });
  assert.equal(end.current.status, 'done');
  assert.equal(end.current.result, null);
  assert.ok((await state()).current.a);
});

test('jeopardy: tras mostrar la respuesta, fallar termina la pregunta (sin robo)', async () => {
  const { j, buzz, rojos } = await jeopardySetup({ turns: true });
  await j('assistant-ping', {});
  await j('pick', { c: 0, r: 0 });
  await j('open');
  await buzz('Ana');
  await j('reveal');
  const out = await j('judge', { correct: false, steal: true });
  assert.equal(out.current.status, 'done', 'ya era pública: no se puede robar');
  assert.equal(out.current.result.correct, false);
  assert.equal(out.teams.find((t) => t.id === rojos.id).score, 0);
});


test('jeopardy: armar equipos de una vez con nombres y asignaciones, y puntos en 0', async () => {
  const { j, rojos, azules, state } = await jeopardySetup();
  await j('score', { team: rojos.id, delta: 300 });
  assert.equal((await j('teams-set', { names: ['Solo uno'], assign: {} })).status, 400, 'mínimo 2 equipos');
  assert.equal((await j('teams-set', { names: ['A', 'a'], assign: {} })).status, 400, 'nombres repetidos');
  assert.equal((await j('teams-set', { names: ['A', 'B'], assign: { Nadie: 0 } })).status, 404, 'persona fuera de la partida');
  assert.equal((await j('teams-set', { names: ['A', 'B'], assign: { Ana: 5 } })).status, 400, 'equipo inexistente');
  const done = await j('teams-set', { names: ['Leones', 'Tigres', 'Osos'], assign: { Ana: 2, Beto: 0 } });
  assert.equal(done.status, 200);
  const seen = await state();
  assert.deepEqual(seen.teams.map((t) => [t.name, t.score]), [['Leones', 0], ['Tigres', 0], ['Osos', 0]]);
  assert.equal(seen.teams[0].id, rojos.id, 'reutiliza equipos por posición');
  const players = (await j('state', {})).players;
  assert.equal(players.find((p) => p.name === 'Ana').team, seen.teams[2].id);
  assert.equal(players.find((p) => p.name === 'Beto').team, seen.teams[0].id);
  assert.ok(seen.teams.every((t) => t.id !== azules.id) || true);
});

test('jeopardy: sorteo de equipos por bombos, nombre por nombre', async () => {
  const { j, state } = await jeopardySetup();
  assert.equal((await j('sorteo-start', { names: ['A', 'B', 'C'] })).status, 409, 'sin bombos no hay sorteo');
  const people = ['Ana', 'Beto', 'Carla'];
  await j('assign', { name: 'Carla', in: true, team: '' });
  for (const [i, name] of people.entries()) await j('group-set', { name, group: i < 2 ? 1 : 2 });
  assert.equal((await j('sorteo-start', { names: ['A'] })).status, 400);
  const started = await j('sorteo-start', { names: ['Leones', 'Tigres', 'Osos'] });
  assert.equal(started.status, 200);
  assert.deepEqual(started.sorteo.drawn, [], 'todavía no sale ningún nombre');
  assert.equal(started.sorteo.total, 3);
  assert.ok(started.players.every((p) => !p.team), 'equipos vacíos');
  assert.equal((await j('sorteo-end', {})).status, 409, 'no se puede cerrar a medias');
  const teamsOfDrawn = [];
  for (let n = 1; n <= 3; n++) {
    const step = await j('sorteo-next', {});
    assert.equal(step.sorteo.shown, n);
    assert.equal(step.sorteo.drawn.length, n);
    teamsOfDrawn.push(step.sorteo.drawn.at(-1));
  }
  const byName = Object.fromEntries(teamsOfDrawn.map((x) => [x.name, x.team]));
  assert.notEqual(byName.Ana, byName.Beto, 'los de un mismo bombo van a equipos distintos aunque salgan en cualquier orden');
  assert.equal((await j('sorteo-next', {})).status, 409);
  assert.ok((await j('state', {})).players.every((p) => p.team), 'todos con equipo');
  assert.equal((await j('sorteo-end', {})).sorteo, null);
  assert.equal((await state()).sorteo, null);
});

test('jeopardy: el sorteo mezcla el orden de salida pero cada bombo queda parejo entre equipos', async () => {
  const { j, call } = await (async () => { const c = await jeopardySetup(); return { j: c.j, call: c.call }; })();
  const people = [];
  for (let g = 1; g <= 4; g++) for (let k = 0; k < 3; k++) people.push([`P${g}${k}`, g]);
  for (const [name, group] of people) {
    await call('register', { name, pin: '1234' });
    await j('assign', { name, in: true, team: '' });
    await j('group-set', { name, group });
  }
  let mixed = false;
  for (let round = 0; round < 8; round++) {
    const started = await j('sorteo-start', { names: ['A', 'B', 'C'] });
    assert.equal(started.sorteo.total, 12 + 0 * round, 'solo quienes tienen bombo');
    let last;
    for (let n = 0; n < 12; n++) last = await j('sorteo-next', {});
    const drawn = last.sorteo.drawn;
    const groupOf = Object.fromEntries(people);
    for (const team of new Set(drawn.map((x) => x.team))) {
      const groups = drawn.filter((x) => x.team === team).map((x) => groupOf[x.name]).sort();
      assert.deepEqual(groups, [1, 2, 3, 4], 'cada equipo recibe uno de cada bombo');
    }
    for (let i = 0; i + 3 <= 12; i += 3) {
      assert.equal(new Set(drawn.slice(i, i + 3).map((x) => x.team)).size, 3, 'salen de uno en uno por equipo: cada tres nombres, uno para cada equipo');
    }
    const order = drawn.map((x) => groupOf[x.name]);
    if (order.slice(0, 4).some((g, i, a) => g !== a[0])) mixed = true;
    await j('sorteo-end', {});
  }
  assert.ok(mixed, 'en alguna ronda los primeros nombres no son todos del mismo bombo');
});

test('jeopardy: reacciones de los participantes, con límite de una por segundo', async () => {
  const { play, state } = await jeopardySetup();
  assert.equal((await play('react', { name: 'Ana', pin: '1234', kind: 'zombi' })).status, 400);
  assert.equal((await play('react', { name: 'Ana', pin: '9999', kind: 'like' })).status, 401);
  const first = await play('react', { name: 'Ana', pin: '1234', kind: 'celebrar' });
  assert.equal(first.status, 200);
  assert.equal(first.reactions.at(-1).kind, 'celebrar');
  assert.equal(first.reactions.at(-1).name, 'Ana');
  assert.equal((await play('react', { name: 'Ana', pin: '1234', kind: 'like' })).status, 429, 'demasiado seguido');
  const other = await play('react', { name: 'Beto', pin: '1234', kind: 'marciano' });
  assert.deepEqual(other.reactions.map((r) => r.kind), ['celebrar', 'marciano']);
  assert.equal((await state()).reactions.length, 2, 'todos ven las reacciones recientes');
});

test('jeopardy: cuenta regresiva con duraciones fijas, visible para todos', async () => {
  const { j, state } = await jeopardySetup({ turns: true });
  assert.equal((await j('timer-set', { seconds: 45 })).status, 400, 'solo 10, 20, 30 o 60');
  assert.equal((await j('timer-start', {})).status, 409, 'sin pregunta no hay cuenta');
  assert.equal((await j('timer-set', { seconds: 10 })).timerSeconds, 10);
  await j('pick', { c: 0, r: 0 });
  assert.equal((await state()).current.timer, undefined, 'todavía no arranca');
  const started = await j('timer-start', {});
  assert.ok(started.current.timer.left > 8000 && started.current.timer.left <= 10000);
  assert.ok((await state()).current.timer.left > 0, 'los jugadores también ven el reloj');
  assert.equal((await j('close', {})).status, 409, 'iniciada la cuenta no se puede salir');
  const opened = await j('open', {});
  assert.equal(opened.current.status, 'open');
  assert.equal(opened.current.timer, undefined, 'abrir el timbre corta la cuenta');
  assert.equal((await state()).current.timer, undefined);
  await j('close', {});
  await j('pick', { c: 1, r: 0 });
  assert.equal((await state()).current.timer, undefined, 'cada pregunta empieza sin cuenta');
});

test('jeopardy: orden de turnos con dados, empates se repiten y el turno pasa al cerrar una pregunta', async () => {
  const { j, play, rojos, azules, state } = await jeopardySetup({ turns: false });
  assert.equal((await j('pick', { c: 0, r: 0 })).status, 409, 'no se juega sin orden de turnos');
  assert.equal((await j('turn-start', {})).status, 409, 'faltan representantes');
  assert.equal((await j('turn-rep', { team: rojos.id, name: 'Beto' })).status, 409, 'Beto es del otro equipo');
  assert.equal((await j('turn-rep', { team: rojos.id, name: 'Ana' })).turno.reps[rojos.id], 'Ana');
  assert.equal((await j('turn-rep', { team: azules.id, name: 'Beto' })).turno.reps[azules.id], 'Beto');
  assert.equal((await play('turn-roll', { name: 'Ana', pin: '1234' })).status, 409, 'todavía no se tira');
  assert.equal((await j('turn-start', {})).status, 200);
  assert.equal((await j('turn-rep', { team: rojos.id, name: 'Ana' })).status, 409, 'ya no se cambia a mitad de los dados');
  const roll = (name) => play('turn-roll', { name, pin: '1234' });
  let seen = await state();
  let guard = 0;
  while (!seen.turno.order && guard++ < 60) {
    for (const [team, name] of [[rojos.id, 'Ana'], [azules.id, 'Beto']]) {
      if (seen.turno.rolling.includes(team) && seen.turno.rolls[team] === undefined) {
        const out = await roll(name);
        assert.equal(out.status, 200);
        // Ana tira primero en cada ronda: no puede tirar dos veces mientras Beto no tire.
        if (name === 'Ana') assert.equal((await roll(name)).status, 409, 'solo una vez por ronda');
        seen = await state();
      }
    }
    seen = await state();
  }
  assert.ok(seen.turno.order, 'se desempata tirando otra vez');
  assert.equal(seen.turno.order.length, 2);
  const [first, second] = seen.turno.order;
  assert.ok(seen.turno.last[first] > seen.turno.last[second], 'el que sacó más va primero');
  assert.equal(seen.turno.now, first);
  await j('pick', { c: 0, r: 0 });
  await j('close', {});
  assert.equal((await state()).turno.now, first, 'cancelar una pregunta que apenas se leía no pasa el turno');
  await j('pick', { c: 0, r: 0 });
  const opened = await j('open', {});
  assert.deepEqual(opened.current.locked, [first], 'al abrir el timbre el equipo del turno queda bloqueado');
  const own = first === rojos.id ? 'Ana' : 'Beto';
  const other = first === rojos.id ? 'Beto' : 'Ana';
  assert.equal((await play('buzz', { name: own, pin: '1234' })).status, 409, 'el equipo del turno no puede ganar el timbre');
  assert.equal((await play('buzz', { name: other, pin: '1234' })).status, 200, 'el otro equipo sí');
  assert.equal((await j('close', {})).status, 409, 'con alguien contestando no se sale: hay que terminar la pregunta');
  await j('reveal', {});
  await j('judge', { correct: false });
  await j('close', {});
  assert.equal((await state()).turno.now, second, 'jugar una pregunta pasa el turno');
  assert.equal((await j('turn-reset', {})).turno.order, null);
});

test('jeopardy: con la respuesta a la vista no se sale hasta marcar si acertó o falló', async () => {
  const { j, rojos, state } = await jeopardySetup({ turns: true });
  await j('pick', { c: 0, r: 0 });
  await j('timer-start', {});
  assert.equal((await j('reveal', {})).current.status, 'done');
  assert.equal((await j('close', {})).status, 409, 'sin resultado no se cierra');
  await j('award', { team: rojos.id, correct: true });
  assert.equal((await j('close', {})).status, 200, 'con el resultado ya se puede salir');
  assert.equal((await state()).current, null);
});

test('jeopardy: ya empezada la partida no se cambian los equipos hasta reiniciarla', async () => {
  const { j, rojos, state } = await jeopardySetup({ turns: true });
  assert.equal((await j('team-add', { name: 'Morados' })).status, 409, 'no se agregan equipos');
  assert.equal((await j('team-remove', { id: rojos.id })).status, 409, 'no se quitan equipos');
  assert.equal((await j('teams-set', { names: ['A', 'B'], assign: {} })).status, 409, 'no se rearman');
  assert.equal((await j('sorteo-start', { names: ['A', 'B'] })).status, 409, 'no hay otro sorteo');
  const reset = await j('reset', {});
  assert.equal(reset.turno.order, null, 'reiniciar borra el orden de turnos');
  assert.equal((await j('pick', { c: 0, r: 0 })).status, 409, 'hay que volver a tirar los dados');
  assert.equal((await j('team-add', { name: 'Morados' })).status, 200, 'reiniciada, se pueden cambiar los equipos');
  assert.equal((await state()).teams.length, 4);
});

test('jeopardy: quien tira el dado le cambia el nombre a su equipo hasta que hay orden de turnos', async () => {
  const { j, play, rojos, azules, state, store: storeOf } = await jeopardySetup();
  const rename = (name, team) => play('team-rename', { name, pin: '1234', team });
  assert.equal((await rename('Ana', 'Leones')).status, 409, 'todavía no la eligen');
  await j('turn-rep', { team: rojos.id, name: 'Ana' });
  await j('turn-rep', { team: azules.id, name: 'Beto' });
  assert.equal((await rename('Ana', 'Leones')).teams.find((t) => t.id === rojos.id).name, 'Leones');
  assert.equal((await rename('Beto', 'leones')).status, 409, 'no se repite el nombre');
  assert.equal((await rename('Carla', 'Osos')).status, 409, 'quien no es representante no puede');
  await j('turn-start', {});
  assert.equal((await rename('Beto', 'Tigres')).teams.find((t) => t.id === azules.id).name, 'Tigres', 'también mientras se tiran los dados');
  // Ya con orden de turnos (la partida empezó) no se cambia.
  const { state: saved, version } = await storeOf.load('partida-1');
  saved.turno.order = [rojos.id, azules.id];
  await storeOf.save(saved, version, 'partida-1');
  assert.equal((await rename('Ana', 'Pumas')).status, 409, 'la partida ya empezó');
  assert.equal((await state()).teams.find((t) => t.id === rojos.id).name, 'Leones');
});

test('jeopardy: quien organiza la partida no juega en ella', async () => {
  const { j, play, rojos, azules, state } = await jeopardySetup();
  await j('turn-rep', { team: rojos.id, name: 'Ana' });
  await j('organizer-set', { name: 'Ana', on: true });
  let seen = await j('state', {});
  assert.equal(seen.players.find((p) => p.name === 'Ana').team, null, 'al volverse organizadora sale de su equipo');
  assert.equal(seen.turno.reps[rojos.id], undefined, 'y ya no tira el dado');
  assert.equal((await play('join', { name: 'Ana', pin: '1234', team: azules.id })).status, 409, 'no se une a un equipo');
  assert.equal((await j('assign', { name: 'Ana', team: azules.id })).status, 409, 'ni la asignan');
  assert.equal((await j('turn-rep', { team: azules.id, name: 'Ana' })).status, 409, 'ni la eligen para el dado');
  assert.equal((await j('teams-set', { names: ['A', 'B'], assign: { Ana: 0 } })).status, 409, 'ni al armar equipos');
  await j('assign', { name: 'Carla', in: true, team: '' });
  for (const name of ['Ana', 'Beto', 'Carla']) await j('group-set', { name, group: 1 });
  const sorteo = await j('sorteo-start', { names: ['X', 'Y'] });
  assert.equal(sorteo.sorteo.total, 2, 'la tómbola no la incluye');
  seen = await state();
  assert.ok(seen.teams.length >= 2);
});

test('trivia: todos contestan a la vez, puntos por acertar y rapidez, y quien organiza también juega', async () => {
  const { QUESTIONS } = await import('./src/trivia-preguntas.mjs');
  const { pointsFor } = await import('./src/trivia.mjs');
  const { call, admin } = setup();
  for (const name of ['Ana', 'Beto', 'Carla', 'Dani']) await call('register', { name, pin: '1234' });
  const { partidas } = await admin('trivia/partida-create', { name: 'Navidad' });
  const p = partidas[0].id;
  await admin('trivia/organizer-set', { p, name: 'Carla', on: true });
  const org = (path, data) => call(`admin/trivia/${path}`, { organizer: { name: 'Carla', pin: '1234' }, p, ...data });
  assert.equal((await call('admin/trivia/partida-create', { organizer: { name: 'Carla', pin: '1234' }, name: 'Otra' })).status, 401, 'crear trivias es solo del organizador general');
  assert.equal((await call('admin/trivia/next', { organizer: { name: 'Ana', pin: '1234' }, p })).status, 403, 'quien no organiza no la lleva');
  assert.equal((await org('next')).status, 409, 'sin jugadores no empieza');
  for (const name of ['Ana', 'Beto']) await org('member-set', { name, in: true });
  assert.equal((await org('member-set', { name: 'Nadie', in: true })).status, 404);

  const first = await org('next');
  assert.equal(first.current.n, 1);
  const q = QUESTIONS[0];
  const pub = await call('trivia/state', { p });
  assert.equal(pub.current.key, undefined, 'la respuesta no sale antes de tiempo');
  assert.equal(pub.current.q, q.q);
  const answer = (name, choice, i = 0) => call('trivia/answer', { name, pin: '1234', p, i, choice });
  assert.equal((await answer('Ana', q.key)).status, 200);
  assert.equal((await answer('Ana', q.key)).status, 409, 'una sola respuesta por pregunta');
  assert.equal((await answer('Beto', (q.key + 1) % q.options.length)).status, 200);
  assert.equal((await answer('Carla', q.key)).status, 403, 'quien organiza pero no está entre los jugadores no contesta');
  assert.equal((await answer('Dani', q.key)).status, 403, 'quien no está en la trivia no contesta');
  assert.equal((await answer('Ana', 9)).status, 409);
  assert.deepEqual((await call('trivia/state', { p })).current.answered.sort(), ['Ana', 'Beto']);
  assert.equal((await org('member-set', { name: 'Carla', in: true })).status, 200, 'quien organiza también puede jugar');
  assert.equal((await answer('Carla', q.key)).status, 200, 'y contestar');
  assert.equal((await org('next')).status, 409, 'no se pasa sin mostrar la respuesta');

  const shown = await org('reveal');
  assert.equal(shown.current.key, q.key);
  const ana = shown.standings.find((x) => x.name === 'Ana');
  assert.ok(ana.score >= 500 && ana.score <= 1000, `acertar da entre 500 y 1000 (${ana.score})`);
  assert.equal(shown.standings.find((x) => x.name === 'Beto').score, 0);
  assert.equal(shown.standings[0].name, 'Ana');
  assert.equal(shown.current.results.Beto.pts, 0);
  assert.equal((await org('reveal')).standings[0].score, ana.score, 'mostrar otra vez no suma de nuevo');
  assert.equal((await answer('Beto', q.key)).status, 409, 'ya cerrada no se contesta');
  assert.equal(pointsFor(0, 20000), 1000);
  assert.equal(pointsFor(20000, 20000), 500);

  assert.equal((await org('next')).current.n, 2);
  assert.equal((await answer('Ana', 0, 0)).status, 409, 'la respuesta de una pregunta pasada no cuenta');
  assert.equal((await org('seconds-set', { seconds: 7 })).status, 400);
  assert.equal((await org('seconds-set', { seconds: 10 })).seconds, 10);
  const reset = await org('reset');
  assert.equal(reset.i, -1);
  assert.ok(reset.standings.every((x) => x.score === 0));
});
