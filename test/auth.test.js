import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import Session from '../src/models/Session.js';
import User from '../src/models/User.js';
import { createOrder, ProductUnavailableError } from '../src/services/order.service.js';
import { readIndicators } from '../src/services/indicator.service.js';

const database = 'restaurant_manager_auth_test_' + randomUUID().replaceAll('-', '');
const mongoUri = `mongodb://127.0.0.1:27127/${database}?directConnection=true`;
const origin = 'http://localhost:5173';
const secret = randomBytes(32).toString('hex');
const password = randomBytes(24).toString('hex') + 'é'.repeat(12);
const blocked = { code: 'RATE_LIMITED', message: 'Demasiadas solicitudes. Inténtalo de nuevo más tarde.' };
const invalid = { message: 'Credenciales inválidas' };
let ownsTestDatabase = false;

before(async () => {
  await mongoose.connect(mongoUri, {
    autoIndex: false, autoCreate: false, monitorCommands: true, serverSelectionTimeoutMS: 3_000
  });
  const { db } = mongoose.connection;
  assert.equal(db.databaseName, database);
  const hello = await db.admin().command({ hello: 1 });
  assert.ok(hello.setName && hello.isWritablePrimary && hello.logicalSessionTimeoutMinutes,
    'Las pruebas requieren un primario de replica set local con sesiones');
  assert.deepEqual(await db.listCollections({}, { nameOnly: true }).toArray(), []);
  ownsTestDatabase = true;
  await User.createCollection();
  await Session.createCollection();
  await User.createIndexes();
  await Session.createIndexes();
  await User.init();
  await Session.init();
  await User.create(['admin', 'camarero', 'cocina'].map((role) => ({
    email: `${role}@example.test`, password, role
  })));
});

after(async () => {
  try {
    if (ownsTestDatabase) {
      const { db } = mongoose.connection;
      assert.equal(db.databaseName, database);
      assert.equal(await mongoose.connection.dropDatabase(), true);
      assert.deepEqual(await db.listCollections({}, { nameOnly: true }).toArray(), []);
    }
  } finally {
    await mongoose.disconnect();
  }
});

async function startApi(t, extraSecrets = [], uri = mongoUri) {
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  const closed = once(reservation, 'close');
  reservation.close();
  await closed;

  const backend = fileURLToPath(new URL('../', import.meta.url));
  const child = spawn(process.execPath, ['src/app.js'], {
    cwd: backend,
    env: {
      ...process.env, NODE_ENV: 'production', JWT_SECRET: secret, MONGOURI: uri,
      HOST: '127.0.0.1', PORT: String(port), FRONTEND_ORIGIN: origin
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  const finished = new Promise((resolve) => child.once('close', resolve));
  let spawnFailed = false;
  child.once('error', () => { spawnFailed = true; });
  const logs = [];
  const sensitive = [password, secret, uri, ...extraSecrets];
  child.stdout.on('data', (chunk) => logs.push(chunk));
  child.stderr.on('data', (chunk) => logs.push(chunk));
  t.after(async () => {
    child.kill();
    await finished;
    const output = Buffer.concat(logs).toString();
    assert.ok(!sensitive.some((value) => output.includes(value)), 'Datos sensibles en el log');
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 25_000;
  let ready = false;
  while (!spawnFailed && child.exitCode === null && Date.now() < deadline) {
    ready = Buffer.concat(logs).includes(`Servidor listo en el puerto ${port}`);
    if (ready) break;
    await delay(50);
  }
  assert.ok(ready, 'La entrada src/app.js no arrancó en loopback');

  return async (path, { method = 'GET', body, json, cookie, csrf, headers: extraHeaders } = {}) => {
    const headers = new Headers({ Origin: origin, ...extraHeaders });
    if (json !== undefined) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(json);
    }
    if (cookie) headers.set('Cookie', cookie);
    if (csrf) headers.set('X-CSRF-Token', csrf);
    const response = await fetch(base + '/api' + path, {
      method, headers, body, signal: AbortSignal.timeout(5_000)
    });
    const setCookie = response.headers.get('set-cookie');
    const data = response.headers.get('content-type')?.startsWith('text/csv')
      ? Buffer.from(await response.arrayBuffer()).toString('utf8')
      : await response.json();
    assert.ok(response.headers.get('cache-control') === 'no-store');
    const cookiePair = setCookie?.split(';')[0];
    const token = cookiePair?.slice(cookiePair.indexOf('=') + 1);
    if (token) sensitive.push(token);
    if (typeof data.csrfToken === 'string' && data.csrfToken) sensitive.push(data.csrfToken);
    const responseBody = JSON.stringify(data);
    assert.ok(![password, secret, uri, token, ...extraSecrets].some((value) => value && responseBody.includes(value)), 'Datos sensibles en la respuesta');
    return { status: response.status, headers: response.headers, data, setCookie, cookie: cookiePair };
  };
}

const login = (api, email, candidate = password, headers) => api('/auth/login', {
  method: 'POST', json: { email, password: candidate }, headers
});

test('siembra fixtures en una base aislada, conserva cambios y autentica los tres roles', async (t) => {
  const name = 'restaurant_manager_seed_test_' + randomUUID().replaceAll('-', '');
  const db = mongoose.connection.getClient().db(name);
  const uri = `mongodb://127.0.0.1:27127/${name}?directConnection=true`;
  const passwords = Object.fromEntries(['admin', 'camarero', 'cocina'].map(role => [role, randomBytes(24).toString('hex')]));
  const injected = Object.fromEntries(Object.entries(passwords).map(([role, key]) => [`FIXTURE_PASSWORD_${role.toUpperCase()}`, key]));
  t.after(() => db.dropDatabase());

  function runSeed(overrides = {}) {
    const result = spawnSync(process.execPath, ['--run', 'seed:fixtures'], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      env: { ...process.env, ...injected, NODE_ENV: 'test', MONGOURI: uri, ...overrides },
      encoding: 'utf8', timeout: 15_000, windowsHide: true,
    });
    assert.ok(!result.error, 'El proceso de sembrado debe terminar');
    assert.ok(![...Object.values(passwords), uri].some(value =>
      (result.stdout + result.stderr).includes(value)), 'Datos sensibles en el log del sembrado');
    return result;
  }

  for (const overrides of [
    { NODE_ENV: 'production' },
    { NODE_ENV: 'development' },
    { MONGOURI: 'mongodb://127.0.0.2:27127/' + name },
    { MONGOURI: 'mongodb://127.0.0.1:27017/' + name },
    { MONGOURI: 'mongodb://127.0.0.1:27127/restaurant_manager' },
    { MONGOURI: 'mongodb://127.0.0.1:27127/restaurant_manager_dev' },
    { MONGOURI: uri + '&directConnection=false' },
  ]) {
    const result = runSeed(overrides);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usa NODE_ENV/);
  }
  assert.equal(runSeed({ FIXTURE_PASSWORD_ADMIN: '' }).status, 1);
  assert.deepEqual(await db.listCollections().toArray(), []);

  // A reserved table number occupied by existing data aborts the whole seed.
  const tables = db.collection('tables');
  await tables.insertOne({ number: 901, capacity: 8, status: 'libre' });
  assert.equal(runSeed().status, 1);
  for (const collection of ['fixtureSeeds', 'users', 'categories', 'products', 'orders', 'tableopenings']) {
    assert.equal(await db.collection(collection).countDocuments(), 0);
  }
  assert.equal(await tables.countDocuments({ number: 901, capacity: 8 }), 1);
  await tables.deleteOne({ number: 901 });

  const first = runSeed();
  assert.equal(first.status, 0, 'El primer sembrado debe completarse');
  assert.match(first.stdout, /creados/);
  await tables.updateOne({ number: 901 }, { $set: { capacity: 6 } });
  const counts = { fixtureSeeds: 1, users: 3, categories: 2, products: 2, tables: 4, orders: 4, tableopenings: 4 };
  const snapshot = () => Promise.all(Object.keys(counts).map(async collection =>
    JSON.stringify(await db.collection(collection).find().sort({ _id: 1 }).toArray())));
  const before = await snapshot();
  const second = runSeed({ FIXTURE_PASSWORD_ADMIN: randomBytes(24).toString('hex') });
  assert.equal(second.status, 0);
  assert.match(second.stdout, /ya aplicados/);
  assert.ok((await snapshot()).every((value, index) => value === before[index]), 'La segunda ejecución debe preservar todos los documentos');
  for (const [collection, count] of Object.entries(counts)) {
    assert.equal(await db.collection(collection).countDocuments(), count, collection);
  }

  const api = await startApi(t, Object.values(passwords), uri);
  const sessions = {};
  for (const [role, key] of Object.entries(passwords)) {
    const result = await login(api, `fixture-${role}@example.test`, key);
    assert.equal(result.status, 200);
    assert.equal(result.data.user.role, role);
    sessions[role] = { cookie: result.cookie };
    const verify = await api('/auth/verify', sessions[role]);
    assert.equal(verify.status, 200);
    assert.equal(verify.data.user.role, role);
  }

  for (const path of ['/tables', '/products', '/categories', '/orders/kitchen', '/orders/ready', '/sales']) {
    const denied = await api(path);
    assert.equal(denied.status, 401, path);
    assert.equal(denied.data.code, 'SESSION_INVALID');
  }
  for (const [path, role] of [['/orders/kitchen', 'camarero'], ['/sales', 'camarero'], ['/sales', 'cocina'], ['/products', 'cocina']]) {
    const denied = await api(path, sessions[role]);
    assert.equal(denied.status, 403, path);
    assert.equal(denied.data.code, 'FORBIDDEN');
  }

  const products = await api('/products', sessions.camarero);
  assert.equal(products.status, 200);
  assert.equal(products.data.length, 2);
  const kitchen = await api('/orders/kitchen', sessions.cocina);
  assert.equal(kitchen.status, 200);
  assert.deepEqual(kitchen.data.orders.map(order => order.status).sort(), ['cocinando', 'pendiente']);
  const ready = await api('/orders/ready', sessions.camarero);
  assert.equal(ready.data.orders.length, 1);
  const floor = await api('/tables', sessions.camarero);
  assert.equal(floor.status, 200);
  assert.deepEqual(floor.data.map(table => [table.number, table.status]),
    [[901, 'ocupada'], [902, 'ocupada'], [903, 'ocupada'], [904, 'libre']]);

  const sales = await api('/sales', sessions.admin);
  assert.equal(sales.status, 200);
  assert.equal(sales.data.sales.length, 1);
  const [sale] = sales.data.sales;
  const account = await api(`/orders/${sale.order}/account`, sessions.camarero);
  assert.equal(account.status, 200);
  assert.equal(account.data.totalMinor, 3100);
  assert.equal(account.data.sale.amountMinor, sale.amountMinor);
  assert.equal(account.data.sale.payment, account.data.payment._id);
  assert.equal(account.data.canRegisterPayment, false);
  const opening = await db.collection('tableopenings').findOne({ order: new mongoose.Types.ObjectId(sale.order) });
  assert.ok(opening.releasedAt instanceof Date);
  assert.deepEqual(opening.history.map(event => event.action), ['open', 'assign', 'order', 'release']);
});

test('persiste preferencias propias y cambia la contraseña revocando todas las sesiones', async (t) => {
  const replacement = randomBytes(24).toString('hex');
  const api = await startApi(t, [replacement]);
  const email = 'perfil@example.test';
  const account = await User.create({ email, password, role: 'camarero' });
  t.after(() => User.deleteOne({ _id: account._id }));
  // A legacy account has neither preferences nor an authentication version.
  await User.collection.updateOne({ _id: account._id }, { $unset: { preferences: 1, authVersion: 1 } });
  const first = await login(api, email);
  const second = await login(api, email);
  const other = await login(api, 'cocina@example.test');
  const auth = ({ cookie, data }) => ({ cookie, csrf: data.csrfToken });
  const update = (json, session = auth(first)) => api('/auth/profile/preferences', { method: 'PATCH', json, ...session });
  const change = (json, session = auth(first)) => api('/auth/profile/password', { method: 'POST', json, ...session });
  const verify = (session) => api('/auth/verify', auth(session));
  const defaults = { displayName: '', showEmail: false };
  assert.deepEqual(first.data.user.preferences, defaults);
  assert.deepEqual((await verify(first)).data.user.preferences, defaults);
  assert.equal((await update({ showEmail: true }, {})).status, 401);
  assert.equal((await update({ showEmail: true }, { cookie: first.cookie })).data.code, 'CSRF_INVALID');
  for (const payload of [
    { displayName: 'Nombre', role: 'admin' }, { isActive: false }, { permissions: ['administration:write'] },
    { email: 'otro@example.test' }, { id: other.data.user.id }, { authVersion: 'custom' },
    { preferences: { showEmail: true } }, { showEmail: 'true' }, { displayName: 'x'.repeat(61) },
  ]) {
    assert.equal((await update(payload)).data.code, 'INVALID_PREFERENCES');
  }
  const preferences = { displayName: 'Perfil sintético', showEmail: true };
  assert.deepEqual((await update({ displayName: `  ${preferences.displayName}  ` })).data.preferences,
    { ...preferences, showEmail: false });
  assert.deepEqual((await update({ showEmail: true })).data.preferences, preferences);
  assert.deepEqual((await verify(second)).data.user.preferences, preferences);
  assert.deepEqual((await verify(other)).data.user.preferences, defaults);

  assert.equal((await change({ currentPassword: password, newPassword: replacement }, {})).status, 401);
  assert.equal((await change({ currentPassword: password, newPassword: replacement }, { cookie: first.cookie })).data.code, 'CSRF_INVALID');
  assert.equal((await change({ currentPassword: password, newPassword: replacement, role: 'admin' })).data.code, 'INVALID_PASSWORD_CHANGE');
  assert.equal((await change({ currentPassword: password, newPassword: 'é'.repeat(37) })).data.code, 'INVALID_PASSWORD_CHANGE');
  assert.equal((await change({ currentPassword: randomUUID(), newPassword: replacement })).data.code, 'CURRENT_PASSWORD_INVALID');
  assert.equal((await change({ currentPassword: password, newPassword: password })).data.code, 'PASSWORD_UNCHANGED');
  assert.equal((await verify(first)).status, 200);
  assert.equal((await verify(second)).status, 200);
  const results = await Promise.all([change({ currentPassword: password, newPassword: replacement }),
    change({ currentPassword: password, newPassword: replacement }, auth(second))]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 401]);
  assert.match(results.find(({ status }) => status === 200).setCookie, /Expires=Thu, 01 Jan 1970/i);
  assert.equal((await verify(first)).data.code, 'SESSION_INVALID');
  assert.equal((await verify(second)).data.code, 'SESSION_INVALID');
  assert.equal((await update({ displayName: '' }, auth(second))).data.code, 'SESSION_INVALID');
  assert.equal((await verify(other)).status, 200);
  assert.equal((await login(api, email)).status, 401);
  const latest = await login(api, email, replacement);
  assert.equal(latest.status, 200);
  assert.equal(latest.data.user.role, 'camarero');
  assert.deepEqual(latest.data.user.preferences, preferences);
  const persisted = await User.findById(account._id).select('+password').lean();
  assert.ok(persisted.password !== replacement && /^\$2/.test(persisted.password), 'Hash persistido');
  assert.deepEqual((await update(defaults, auth(latest))).data.preferences, defaults);
  assert.deepEqual((await verify(latest)).data.user.preferences, defaults);
  assert.equal((await api('/auth/logout', { method: 'POST', ...auth(other) })).status, 200);
});

test('administra empleados en privado y conserva sesiones, referencias e invariante administrativa', async (t) => {
  const { db } = mongoose.connection;
  const hello = await db.admin().command({ hello: 1 });
  assert.ok(hello.setName && hello.isWritablePrimary);
  const api = await startApi(t);
  const directory = '/auth/employees';
  const email = 'empleado-sintetico@example.test';
  const secondEmail = 'admin-sintetico@example.test';
  const credentials = { email, password, role: 'camarero' };
  const admin = await login(api, 'admin@example.test');
  const waiter = await login(api, 'camarero@example.test');
  const kitchen = await login(api, 'cocina@example.test');
  t.after(() => Session.deleteMany({
    _id: { $in: [admin, waiter, kitchen].map(({ cookie }) => jwt.decode(cookie.split('=')[1]).jti) },
  }));
  const call = (user, method = 'GET', json, id) => api(directory + (id ? '/' + id : ''), {
    method, json, cookie: user?.cookie, csrf: user?.data.csrfToken
  });
  const verify = (user) => api('/auth/verify', { cookie: user.cookie });
  const id = admin.data.user.id;

  for (const [method, json, target] of [
    ['GET'], ['POST', credentials], ['PATCH', { isActive: false }, id],
  ]) {
    assert.equal((await call(null, method, json, target)).data.code, 'SESSION_INVALID');
    for (const user of [waiter, kitchen]) {
      assert.equal((await call(user, method, json, target)).data.code, 'FORBIDDEN');
    }
  }
  assert.equal((await api(directory, { method: 'POST', json: credentials, cookie: admin.cookie })).data.code,
    'CSRF_INVALID');
  assert.equal((await api(directory, { method: 'POST', body: 'x', cookie: admin.cookie,
    csrf: admin.data.csrfToken })).status, 415);
  for (const bad of [{ email, role: 'cocina' }, { ...credentials, role: 'owner' },
    { ...credentials, password: 'é'.repeat(37) }, { ...credentials, isActive: false }]) {
    assert.equal((await call(admin, 'POST', bad)).data.code, 'INVALID_EMPLOYEE');
  }
  assert.equal((await call(admin, 'PATCH', { password }, id)).data.code, 'INVALID_EMPLOYEE_UPDATE');
  assert.equal((await call(admin, 'PATCH', { isActive: 'false' }, id)).status, 400);
  assert.equal((await call(admin, 'PATCH', { role: 'cocina' }, 'malformado')).status, 400);
  assert.equal((await call(admin, 'PATCH', { role: 'cocina' }, new mongoose.Types.ObjectId().toString())).status, 404);
  for (const changes of [{ isActive: false }, { role: 'cocina' }]) {
    assert.equal((await call(admin, 'PATCH', changes, id)).data.code, 'LAST_ACTIVE_ADMIN');
  }
  assert.equal((await verify(admin)).status, 200);

  const attempts = await Promise.all([
    call(admin, 'POST', { ...credentials, email: `  ${email.toUpperCase()}  ` }),
    call(admin, 'POST', credentials),
  ]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [201, 409]);
  assert.equal(attempts.find(({ status }) => status === 409).data.code, 'EMPLOYEE_EMAIL_EXISTS');
  const { employee } = attempts.find(({ status }) => status === 201).data;
  const target = employee.id;
  assert.deepEqual(employee, { id: target, email, role: 'camarero', isActive: true });
  const persisted = await User.findById(target).select('+password').orFail();
  assert.ok(persisted.password !== password && await persisted.verifyPassword(password));
  const accounts = await call(admin);
  assert.equal(accounts.status, 200);
  for (const row of accounts.data.employees) {
    assert.deepEqual(Object.keys(row).sort(), ['email', 'id', 'isActive', 'role']);
  }
  const orders = db.collection('orders');
  const { insertedId: order } = await orders.insertOne({ user: persisted._id });
  t.after(() => orders.deleteOne({ _id: order }));
  const [first, second] = await Promise.all([login(api, email), login(api, email)]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal((await call(admin, 'PATCH', { role: 'camarero' }, target)).status, 200);
  assert.equal((await verify(first)).status, 200);
  const oldSession = await Session.findOne({ userId: target }).lean().orFail();
  const changed = await call(admin, 'PATCH', { role: 'cocina' }, target);
  assert.deepEqual(changed.data.employee, { ...employee, role: 'cocina' });
  assert.equal(await Session.countDocuments({ userId: target }), 0);
  for (const current of [first, second]) assert.equal((await verify(current)).data.code, 'SESSION_INVALID');

  // A login that read the user before the change could persist its session after deletion.
  await Session.collection.insertOne(oldSession);
  try {
    const oldCookie = [first, second].find(({ cookie }) => jwt.decode(cookie.split('=')[1]).jti === oldSession._id);
    assert.equal((await verify(oldCookie)).data.code, 'SESSION_INVALID');
  } finally {
    await Session.deleteOne({ _id: oldSession._id });
  }
  const signedIn = await login(api, email);
  assert.equal(signedIn.data.user.role, 'cocina');
  assert.equal((await call(admin, 'PATCH', { isActive: false }, target)).data.employee.isActive, false);
  assert.equal((await verify(signedIn)).data.code, 'SESSION_INVALID');
  assert.equal((await login(api, email)).status, 401);
  assert.equal((await call(admin, 'PATCH', { isActive: true }, target)).data.employee.isActive, true);
  assert.equal((await verify(signedIn)).data.code, 'SESSION_INVALID');
  assert.equal((await login(api, email)).status, 200);
  const original = await orders.findOne({ _id: order });
  assert.equal(String(original.user), target);
  assert.equal((await User.findById(original.user)).email, email);

  const createdAdmin = await call(admin, 'POST', { email: secondEmail, role: 'admin', password });
  assert.equal(createdAdmin.status, 201);
  const alternative = await login(api, secondEmail);
  const adminIds = [id, createdAdmin.data.employee.id];
  try {
    const responses = await Promise.all([
      call(admin, 'PATCH', { isActive: false }, adminIds[0]),
      call(alternative, 'PATCH', { role: 'cocina' }, adminIds[1]),
    ]);
    assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409]);
    const winner = responses.findIndex(({ status }) => status === 200);
    assert.equal(responses[1 - winner].data.code, 'LAST_ACTIVE_ADMIN');
    const admins = [admin, alternative];
    assert.equal((await verify(admins[winner])).data.code, 'SESSION_INVALID');
    assert.equal((await call(admins[1 - winner])).status, 200);
    assert.equal(await User.countDocuments({ role: 'admin', isActive: { $ne: false } }), 1);
  } finally {
    await User.updateOne({ _id: id }, { $set: { role: 'admin', isActive: true }, $unset: { authVersion: 1 } });
    await Session.deleteMany({ userId: { $in: [target, adminIds[1]] } });
    await User.deleteMany({ _id: { $in: [target, adminIds[1]] } });
  }
});

test('una sesión revocada durante cambios administrativos concurrentes pierde el permiso de escritura', async (t) => {
  const api = await startApi(t);
  const peer = await User.create({ email: 'admin-concurrente@example.test', password, role: 'admin' });
  const original = await User.findOne({ email: 'admin@example.test' }).orFail();
  t.after(async () => {
    await User.updateOne({ _id: original._id }, { $set: { role: 'admin' }, $unset: { authVersion: 1 } });
    await Session.deleteMany({ userId: { $in: [original._id, peer._id] } });
    await User.deleteOne({ _id: peer._id });
  });
  const [first, second] = await Promise.all([login(api, original.email), login(api, peer.email)]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const demote = (actor, target) => api(`/auth/employees/${target}`, {
    method: 'PATCH', json: { role: 'cocina' }, cookie: actor.cookie, csrf: actor.data.csrfToken,
  });
  const responses = await Promise.all([demote(first, peer.id), demote(second, original.id)]);
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 401]);
  assert.equal(responses.find(({ status }) => status === 401).data.code, 'SESSION_INVALID');
  assert.equal(await User.countDocuments({ role: 'admin', isActive: { $ne: false } }), 1);
});

test('indicadores administrativos agregan ventas, ranking, ceros y límites de Madrid', async (t) => {
  const api = await startApi(t);
  const signIn = async (role) => {
    const response = await login(api, `${role}@example.test`);
    const { cookie } = response;
    const { jti } = jwt.decode(cookie.slice(cookie.indexOf('=') + 1));
    t.after(() => Session.deleteOne({ _id: jti }));
    return response;
  };
  const anonymous = await api('/indicators');
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.data.code, 'SESSION_INVALID');
  for (const role of ['camarero', 'cocina']) {
    const user = await signIn(role);
    const denied = await api('/indicators', { cookie: user.cookie });
    assert.equal(denied.status, 403);
    assert.equal(denied.data.code, 'FORBIDDEN');
  }
  const admin = await signIn('admin');
  const get = () => api('/indicators', { cookie: admin.cookie });
  const empty = await get();
  assert.equal(empty.status, 200);
  assert.match(empty.data.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(empty.data, {
    date: empty.data.date,
    timeZone: 'Europe/Madrid',
    sales: {
      count: 0, amountMinor: '0', currency: 'USD',
      series: empty.data.sales.series,
      topProducts: [],
    },
    orders: { count: 0, cancelled: 0 },
    occupancy: { occupied: 0, total: 0 },
  });
  assert.equal(empty.data.sales.series.length, 7);
  assert.deepEqual(empty.data.sales.series.at(-1), { date: empty.data.date, count: 0, amountMinor: '0' });
  for (const day of empty.data.sales.series) {
    assert.equal(day.count, 0);
    assert.equal(day.amountMinor, '0');
  }

  const db = mongoose.connection.db;
  const orders = db.collection('orders');
  const tables = db.collection('tables');
  const at = (value) => new Date(value);
  const sale = (value, amountMinor) => ({ at: at(value), amountMinor, currency: 'USD' });
  const start = '2026-03-28T23:00:00Z';
  const end = '2026-03-29T22:00:00Z';
  const inside = '2026-03-29T21:59:59.999Z';
  const prior = '2026-03-28T22:59:59.999Z';
  const first = '2026-03-22T23:00:00Z';
  const exact = Number.MAX_SAFE_INTEGER;
  const firstProduct = new mongoose.Types.ObjectId();
  const secondProduct = new mongoose.Types.ObjectId();
  const line = (product, productName, quantity) => ({ product, productName, quantity });
  const inserted = await orders.insertMany([
    { status: 'cerrado', createdAt: at(prior), sale: sale(start, exact),
      items: [line(firstProduct, 'Nombre anterior', exact), line(secondProduct, 'Segundo', exact)] },
    { status: 'cerrado', createdAt: at(start), sale: sale(inside, exact),
      items: [line(firstProduct, 'Nombre renovado', 2), line(secondProduct, 'Segundo', 2),
        line(secondProduct, 'Inválido', 1.5), line(firstProduct, undefined, 23)] },
    { status: 'cerrado', createdAt: at(inside), sale: sale(inside, 1250) },
    { status: 'cerrado', createdAt: at(prior), sale: sale(prior, 500) },
    { status: 'cerrado', sale: sale(first, 600),
      items: Array.from({ length: 5 }, (_, i) => line(new mongoose.Types.ObjectId(), 'Sintético', 5 - i)) },
    { status: 'cerrado', sale: sale('2026-03-22T22:59:59.999Z', 700),
      items: [line(secondProduct, 'Fuera del período', 100)] },
    { status: 'cerrado', createdAt: at(end), sale: sale(end, 500),
      items: [line(secondProduct, 'Fuera del período', 100)] },
    { status: 'cancelado', createdAt: at(start), sale: sale(inside, 500),
      items: [line(secondProduct, 'Cancelado', 100)] },
    { status: 'cerrado', sale: { ...sale(inside, 500), currency: 'EUR' },
      items: [line(secondProduct, 'Otra moneda', 100)] },
    { status: 'servido', createdAt: at(start), payment: { at: at(start), amountMinor: 500 } },
    { createdAt: at(inside) },
  ]);
  const room = await tables.insertMany([
    { number: 9281, status: 'ocupada' }, { number: 9282, status: 'libre' }, { number: 9283, status: 'libre' },
  ]);
  t.after(async () => {
    await orders.deleteMany({ _id: { $in: Object.values(inserted.insertedIds) } });
    await tables.deleteMany({ _id: { $in: Object.values(room.insertedIds) } });
  });
  const spring = await readIndicators(at('2026-03-28T23:30:00Z'));
  const usd = (count, amountMinor) => ({ currency: 'USD', count, amountMinor });
  const total = [{ currency: 'EUR', count: 1, amountMinor: '500' }, usd(3, '18014398509483232')];
  assert.deepEqual(spring, {
    date: '2026-03-29',
    timeZone: 'Europe/Madrid',
    sales: {
      count: 4, totals: total,
      series: [
        { date: '2026-03-23', count: 1, totals: [usd(1, '600')] },
        { date: '2026-03-24', count: 0, totals: [] },
        { date: '2026-03-25', count: 0, totals: [] },
        { date: '2026-03-26', count: 0, totals: [] },
        { date: '2026-03-27', count: 0, totals: [] },
        { date: '2026-03-28', count: 1, totals: [usd(1, '500')] },
        { date: '2026-03-29', count: 4, totals: total },
      ],
      topProducts: spring.sales.topProducts,
    },
    orders: { count: 4, cancelled: 1 },
    occupancy: { occupied: 1, total: 3 },
  });
  assert.deepEqual(spring.sales.topProducts.slice(0, 2), [
    { productId: secondProduct.toString(), name: 'Otra moneda', quantity: '9007199254741093' },
    { productId: firstProduct.toString(), name: 'Nombre renovado', quantity: '9007199254740993' },
  ]);
  assert.deepEqual(spring.sales.topProducts.map(row => row.quantity).slice(2), ['5', '4', '3']);
  await orders.deleteMany({ _id: { $in: Object.values(inserted.insertedIds) } });
  const recent = await orders.insertOne({ status: 'cerrado', sale: sale(new Date(), 900),
    items: [line(firstProduct, 'Nombre actual', 3)] });
  t.after(() => orders.deleteOne({ _id: recent.insertedId }));
  await tables.updateOne({ _id: room.insertedIds[0] }, { $set: { status: 'libre' } });
  const current = await get();
  assert.equal(current.status, 200);
  assert.deepEqual(current.data.sales.series.at(-1), { date: current.data.date, count: 1, amountMinor: '900' });
  assert.deepEqual(current.data.sales.topProducts, [
    { productId: firstProduct.toString(), name: 'Nombre actual', quantity: '3' },
  ]);
  assert.deepEqual(current.data.occupancy, { occupied: 0, total: 3 });
  await tables.updateOne({ _id: room.insertedIds[1] }, { $set: { status: 'ocupada' } });
  assert.deepEqual((await get()).data.occupancy, { occupied: 1, total: 3 });

  const damaged = await orders.insertOne({ status: 'cerrado', sale: sale(new Date(), 'dato legado inválido') });
  t.after(() => orders.deleteOne({ _id: damaged.insertedId }));
  const failure = await get();
  assert.equal(failure.status, 500);
  assert.deepEqual(failure.data, {
    code: 'INDICATORS_UNAVAILABLE', message: 'No se pudieron cargar los indicadores',
  });

  const adminId = admin.data.user.id;
  await User.updateOne({ _id: adminId }, { role: 'camarero' });
  try {
    const denied = await get();
    assert.equal(denied.status, 403);
    assert.equal(denied.data.code, 'FORBIDDEN');
  } finally {
    await User.updateOne({ _id: adminId }, { role: 'admin' });
  }
});

test('prepara líneas con trazabilidad, compatibilidad legada y concurrencia', async (t) => {
  const api = await startApi(t);
  const users = await User.create(['cocina', 'camarero', 'admin']
    .map(role => ({ role, email: `prepare-${role}@example.test`, password })));
  t.after(async () => {
    const userIds = users.map(user => user._id);
    await Session.deleteMany({ userId: { $in: userIds } });
    await User.deleteMany({ _id: { $in: userIds } });
  });
  const [kitchen, waiter, admin] = await Promise.all(users.map(user => login(api, user.email)));
  const { ObjectId } = mongoose.Types;
  const orders = mongoose.connection.db.collection('orders');
  const lines = Array.from({ length: 3 }, () => ({
    _id: new ObjectId(), product: new ObjectId(), productName: 'Plato sintético', quantity: 2,
    unitPriceMinor: 125, lineTotalMinor: 250
  }));
  const fixture = {
    user: new ObjectId(waiter.data.user.id), table: new ObjectId(), total: 7.5,
    currency: 'USD', totalMinor: 750, createdAt: new Date(), notes: 'Sin salsa'
  };
  t.after(() => orders.deleteMany({ table: fixture.table }));
  const { insertedId: orderId } = await orders.insertOne({ ...fixture, status: 'pendiente', items: lines });
  const path = (line) => `/orders/${orderId}/items/${line}/status`;
  const request = (session, endpoint, json) => api(endpoint, {
    method: json ? 'PATCH' : 'GET', json, cookie: session.cookie, csrf: session.data.csrfToken
  });
  const advance = (index, status) => request(kitchen, path(lines[index]._id), { status });
  const queue = async () => (await request(kitchen, '/orders/kitchen')).data.orders;
  const safeProjection = (order) => {
    for (const key of ['user', 'total', 'totalMinor', 'statusHistory', 'preparationRevision']) {
      assert.ok(!Object.hasOwn(order, key));
    }
    for (const item of order.items) {
      for (const key of ['unitPriceMinor', 'lineTotalMinor', 'preparationHistory']) {
        assert.ok(!Object.hasOwn(item, key));
      }
    }
  };

  const endpoint = path(lines[0]._id);
  const json = { status: 'cocinando' };
  assert.equal((await api(endpoint, { method: 'PATCH', json })).data.code, 'SESSION_INVALID');
  assert.equal((await api(endpoint, { method: 'PATCH', json, cookie: kitchen.cookie })).data.code, 'CSRF_INVALID');
  assert.equal((await request(waiter, endpoint, json)).data.code, 'FORBIDDEN');
  assert.equal((await request(kitchen, endpoint, { ...json, actor: waiter.data.user.id })).status, 400);
  assert.equal((await request(kitchen, endpoint, { status: 'servido' })).status, 400);
  assert.equal((await request(kitchen, path('invalid'), json)).status, 400);
  assert.equal((await request(kitchen, path(new ObjectId()), json)).data.code, 'ORDER_LINE_NOT_FOUND');
  assert.equal((await advance(0, 'listo')).data.code, 'ORDER_LINE_STATUS_CONFLICT');
  assert.ok(!(await orders.findOne({ _id: orderId })).statusHistory);

  const pending = (await queue()).find(row => row._id === String(orderId));
  assert.deepEqual(pending.items.map(item => item.preparationStatus), Array(3).fill('pendiente'));
  const started = await Promise.all([advance(0, 'cocinando'), advance(0, 'cocinando')]);
  assert.ok(started.every(response => response.status === 200));
  assert.deepEqual(started[0].data.items.map(item => item.preparationStatus), ['cocinando', 'pendiente', 'pendiente']);
  safeProjection(started[0].data);
  const partial = await advance(0, 'listo');
  assert.equal(partial.data.status, 'cocinando');
  assert.deepEqual(partial.data.items.map(item => item.preparationStatus), ['listo', 'pendiente', 'pendiente']);
  assert.equal((await advance(0, 'cocinando')).status, 409);

  const concurrentStarts = await Promise.all([advance(1, 'cocinando'), advance(2, 'cocinando')]);
  assert.ok(concurrentStarts.every(response => response.status === 200));
  const concurrentFinishes = await Promise.all([advance(1, 'listo'), advance(2, 'listo')]);
  assert.ok(concurrentFinishes.every(response => response.status === 200));
  assert.equal((await advance(2, 'listo')).data.status, 'listo');
  assert.ok(!(await queue()).some(row => row._id === String(orderId)));
  const completed = (await request(admin, `/orders/${orderId}`)).data;
  assert.equal(completed.status, 'listo');
  assert.equal(completed.totalMinor, 750);
  assert.deepEqual(completed.statusHistory.map(({ from, to }) => [from, to]),
    [['pendiente', 'cocinando'], ['cocinando', 'listo']]);
  for (const item of completed.items) {
    assert.equal(item.preparationStatus, 'listo');
    assert.deepEqual(item.preparationHistory.map(({ from, to, actor }) => [from, to, actor]), [
      ['pendiente', 'cocinando', kitchen.data.user.id], ['cocinando', 'listo', kitchen.data.user.id]
    ]);
    assert.ok(item.preparationHistory.every(event => Number.isFinite(Date.parse(event.at))));
  }
  assert.equal((await request(waiter, `/orders/${orderId}/status`, { status: 'servido' })).status, 200);
  assert.equal((await advance(2, 'listo')).status, 409);

  for (const status of [undefined, 'cocinando']) {
    const { _id, ...legacyLine } = lines[0];
    const { insertedId } = await orders.insertOne({
      ...fixture, ...(status && { status }), items: [legacyLine]
    });
    const legacy = () => queue().then(rows => rows.find(row => row._id === String(insertedId)));
    const before = await legacy();
    assert.equal(before.items[0].preparationStatus, status ?? 'pendiente');
    assert.equal((await legacy()).items[0]._id, before.items[0]._id);
    const updated = await request(admin, `/orders/${insertedId}/items/${before.items[0]._id}/status`,
      { status: status === 'cocinando' ? 'listo' : 'cocinando' });
    assert.equal(updated.status, 200);
    safeProjection(updated.data);
    const stored = await orders.findOne({ _id: insertedId });
    assert.equal(String(stored.items[0]._id), before.items[0]._id);
    assert.equal(stored.items[0].preparationHistory.length, 1);
  }
});

test('valida tipo, estructura, formato y tamaño de las solicitudes', async (t) => {
  const api = await startApi(t);
  const initialSessions = await Session.countDocuments();
  for (const json of [
    [], { email: { invalid: true }, password }, { email: 'sin-arroba', password },
    { email: 'a'.repeat(250) + '@example.test', password },
    { email: 'admin@example.test', password: [] },
    { email: 'admin@example.test', password: password + 'a' }
  ]) {
    const response = await api('/auth/login', { method: 'POST', json });
    assert.equal(response.status, 400);
    assert.deepEqual(Object.keys(response.data), ['message']);
    assert.ok(response.setCookie === null);
  }

  for (const [body, contentType, status, encoding] of [
    ['{"password":"' + password, 'application/json', 400],
    ['x'.repeat(4097), 'application/json', 413],
    ['email=admin', 'application/x-www-form-urlencoded', 415],
    [gzipSync('{}'), 'application/json', 415, 'gzip']
  ]) {
    const headers = { 'Content-Type': contentType };
    if (encoding) headers['Content-Encoding'] = encoding;
    const response = await api('/auth/login', { method: 'POST', body, headers });
    assert.equal(response.status, status);
    assert.deepEqual(Object.keys(response.data), ['message']);
    assert.ok(response.setCookie === null);
  }
  assert.equal(await Session.countDocuments(), initialSessions);
});

test('devuelve errores JSON sin detalles del analizador en la API operativa', async (t) => {
  const marker = 'marcador sintético';
  const api = await startApi(t, [marker]);
  const admin = await login(api, 'admin@example.test');
  assert.equal(admin.status, 200);
  t.after(() => Session.deleteOne({ csrfToken: admin.data.csrfToken }));
  for (const [body, contentType, status] of [
    ['{"name":"' + marker, 'application/json', 400],
    [JSON.stringify({ name: 'x'.repeat(102400) }), 'application/json', 413],
    ['{}', 'application/json; charset=iso-8859-1', 415],
  ]) {
    const response = await api('/categories', {
      method: 'POST', body, headers: { 'Content-Type': contentType },
      cookie: admin.cookie, csrf: admin.data.csrfToken
    });
    assert.equal(response.status, status);
    assert.deepEqual(response.data, { message: 'Cuerpo de la solicitud no válido' });
  }
});

test('prohíbe el acceso anónimo y verifica CSRF y rol en todas las rutas privadas', async (t) => {
  const api = await startApi(t);
  const roles = ['admin', 'camarero', 'cocina'];
  const sessions = Object.fromEntries(await Promise.all(roles.map(async role => [
    role, await login(api, `${role}@example.test`)
  ])));
  const csrfTokens = [];
  t.after(() => Session.deleteMany({ csrfToken: { $in: csrfTokens } }));
  for (const session of Object.values(sessions)) {
    assert.equal(session.status, 200);
    csrfTokens.push(session.data.csrfToken);
  }
  const admin = ['admin'];
  const service = ['admin', 'camarero'];
  const kitchen = ['admin', 'cocina'];
  const id = '000000000000000000000001';
  const opening = `/tables/${id}/opening`;
  const routes = [
    ['GET', '/auth/verify', roles],
    ['POST', '/auth/logout', roles],
    ['PATCH', '/auth/profile/preferences', roles],
    ['POST', '/auth/profile/password', roles],
    ['GET', '/auth/employees', admin],
    ['POST', '/auth/employees', admin],
    ['PATCH', `/auth/employees/${id}`, admin],
    ...['products', 'categories', 'tables'].flatMap(resource => [
      ['GET', `/${resource}`, service],
      ['POST', `/${resource}`, admin],
      ['PUT', `/${resource}/${id}`, admin],
      ['DELETE', `/${resource}/${id}`, admin],
    ]),
    ['GET', '/tables/waiters', service],
    ['GET', `/tables/${id}`, service],
    ['POST', opening, service],
    ['PATCH', `${opening}/${id}/assignment`, service],
    ['POST', `${opening}/${id}/transfer`, service],
    ['DELETE', `${opening}/${id}`, service],
    ['GET', '/orders', roles],
    ['GET', `/orders/${id}`, roles],
    ['GET', '/orders/kitchen', kitchen],
    ['GET', '/orders/ready', service],
    ['GET', `/orders/${id}/account`, service],
    ['POST', `/orders/${id}/payment`, service],
    ['POST', '/orders', service],
    ['PATCH', `/orders/${id}`, service],
    ['PATCH', `/orders/${id}/status`, service, { status: 'servido' }],
    ['PATCH', `/orders/${id}/status`, kitchen, { status: 'cocinando' }],
    ['PATCH', `/orders/${id}/items/${id}/status`, kitchen],
    ['PATCH', `/orders/${id}/cancel`, service],
    ['GET', '/sales', admin],
    ['GET', '/sales/export.csv', admin],
    ['GET', '/indicators', admin],
    ['GET', '/restaurant-settings/operation', roles],
    ['GET', '/restaurant-settings', admin],
    ['PUT', '/restaurant-settings', admin],
  ];

  for (const [method, path, permitted, body = {}] of routes) {
    const request = method === 'GET' ? { method } : { method, json: body };
    const label = `${method} ${path}`;
    const anonymous = await api(path, request);
    assert.equal(anonymous.status, 401, label);
    assert.equal(anonymous.data.code, 'SESSION_INVALID', label);
    if (method !== 'GET') {
      const missingCsrf = await api(path, { ...request, cookie: sessions.admin.cookie });
      assert.equal(missingCsrf.status, 403, label);
      assert.equal(missingCsrf.data.code, 'CSRF_INVALID', label);
    }
    for (const role of roles.filter(role => !permitted.includes(role))) {
      const { cookie, data: { csrfToken } } = sessions[role];
      const denied = await api(path, { ...request, cookie, csrf: csrfToken });
      assert.equal(denied.status, 403, `${label} (${role})`);
      assert.equal(denied.data.code, 'FORBIDDEN', `${label} (${role})`);
    }
  }
});

test('unifica credenciales incorrectas y limita intentos antes de procesar el cuerpo', async (t) => {
  const api = await startApi(t);
  for (let attempt = 0; attempt < 10; attempt++) {
    const email = attempt % 2 ? 'admin@example.test' : 'ausente@example.test';
    const response = await login(api, email, randomUUID(), { 'X-Forwarded-For': `192.0.2.${attempt + 1}` });
    assert.equal(response.status, 401);
    assert.deepEqual(response.data, invalid);
    assert.ok(response.setCookie === null);
  }
  const response = await api('/auth/login', {
    method: 'POST', body: '{', headers: { 'Content-Type': 'application/json' }
  });
  assert.equal(response.status, 429);
  assert.deepEqual(response.data, blocked);
  assert.ok(Number(response.headers.get('retry-after')) > 0 && Number(response.headers.get('retry-after')) <= 900);
  assert.deepEqual((await api('/auth/verify')).data.code, 'SESSION_INVALID');
});

test('limita el volumen total de autenticación por dirección', async (t) => {
  const api = await startApi(t);
  for (let request = 0; request < 120; request++) {
    assert.equal((await api('/auth/verify')).status, 401);
  }
  const response = await login(api, 'admin@example.test');
  assert.equal(response.status, 429);
  assert.deepEqual(response.data, blocked);
  assert.ok(Number(response.headers.get('retry-after')) > 0 && Number(response.headers.get('retry-after')) <= 60);
});

test('verifica cookies, permisos vigentes, CSRF, expiración y revocación', async (t) => {
  const api = await startApi(t);
  for (const resource of ['products', 'categories', 'orders', 'tables']) {
    const methods = [['GET', ''], ['POST', '']];
    if (resource === 'orders') methods.push(['PATCH', '/example/status']);
    else methods.push(['PUT', '/example'], ['DELETE', '/example']);
    for (const [method, suffix] of methods) {
      const response = await api(`/${resource}${suffix}`, { method });
      assert.equal(response.status, 401);
      assert.equal(response.data.code, 'SESSION_INVALID');
    }
  }

  for (const role of ['admin', 'camarero', 'cocina']) {
    const response = await login(api, `  ${role.toUpperCase()}@EXAMPLE.TEST  `);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
    assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
    assert.ok(response.cookie?.startsWith('__Host-restaurant_session='));
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/']) {
      assert.ok(response.setCookie.split('; ').includes(attribute));
    }
    assert.deepEqual(Object.keys(response.data).sort(), ['csrfToken', 'expiresAt', 'message', 'user']);
    const { user, csrfToken, expiresAt } = response.data;
    assert.deepEqual(Object.keys(user).sort(), ['email', 'id', 'orderTransitions', 'permissions', 'preferences', 'role']);
    assert.equal(user.role, role);
    assert.ok(Array.isArray(user.permissions) && Array.isArray(user.orderTransitions));
    assert.ok(typeof csrfToken === 'string' && csrfToken.length > 0 && Date.parse(expiresAt) > Date.now());
    const { cookie } = response;
    const verified = await api('/auth/verify', { cookie });
    assert.equal(verified.status, 200);
    assert.ok(JSON.stringify(verified.data) === JSON.stringify({ user, csrfToken, expiresAt }), 'Contrato de verificación');
    assert.equal((await api('/orders', { cookie })).status, 200);
    const catalog = await api('/products', { cookie });
    assert.equal(catalog.status, role === 'cocina' ? 403 : 200);
    if (role === 'cocina') assert.equal(catalog.data.code, 'FORBIDDEN');

    if (role === 'admin') {
      const session = await Session.findOne({ userId: user.id }).orFail();
      const expiredToken = jwt.sign({ jti: session.id, exp: Math.floor(Date.now() / 1000) - 1 }, secret, { algorithm: 'HS256' });
      assert.equal((await api('/auth/verify', { cookie: '__Host-restaurant_session=' + expiredToken })).data.code, 'SESSION_INVALID');
      await Session.updateOne({ _id: session.id }, { expiresAt: new Date(0) });
      assert.equal((await api('/auth/verify', { cookie })).data.code, 'SESSION_INVALID');
    } else if (role === 'camarero') {
      await User.updateOne({ _id: user.id }, { role: 'cocina' });
      const denied = await api('/products', { cookie });
      assert.equal(denied.status, 403);
      assert.equal(denied.data.code, 'FORBIDDEN');
      await User.updateOne({ _id: user.id }, { role });
    } else {
      const noCsrf = await api('/auth/logout', { method: 'POST', cookie });
      assert.equal(noCsrf.status, 403);
      assert.equal(noCsrf.data.code, 'CSRF_INVALID');
      const logout = await api('/auth/logout', { method: 'POST', cookie, csrf: csrfToken });
      assert.equal(logout.status, 200);
      assert.ok(logout.cookie === '__Host-restaurant_session=');
      assert.equal(await Session.countDocuments({ userId: user.id }), 0);
      assert.equal((await api('/auth/verify', { cookie })).data.code, 'SESSION_INVALID');
    }
  }
});

test('responde con un error genérico ante un fallo de persistencia de la sesión', async (t) => {
  const api = await startApi(t);
  const db = mongoose.connection.db;
  await db.command({ collMod: Session.collection.name, validator: { expiresAt: { $type: 'string' } } });
  t.after(() => db.command({ collMod: Session.collection.name, validator: {} }));
  const response = await login(api, 'admin@example.test');
  assert.equal(response.status, 500);
  assert.deepEqual(response.data, { message: 'Error al iniciar sesión' });
  assert.ok(response.setCookie === null);
});

test('mantiene los contratos de catálogo y pedidos desde la API con los índices activos', async (t) => {
  const api = await startApi(t);
  const admin = await login(api, 'admin@example.test');
  const waiter = await login(api, 'camarero@example.test');
  const kitchen = await login(api, 'cocina@example.test');
  const preparationTransitions = [
    { from: 'pendiente', to: 'cocinando' },
    { from: 'cocinando', to: 'listo' }
  ];
  const servingTransition = { from: 'listo', to: 'servido' };
  assert.deepEqual(admin.data.user.orderTransitions, [...preparationTransitions, servingTransition]);
  assert.deepEqual(waiter.data.user.orderTransitions, [servingTransition]);
  assert.deepEqual(kitchen.data.user.orderTransitions, preparationTransitions);
  const request = (user, path, method, json) => api(path, {
    method, json, cookie: user.cookie, csrf: user.data.csrfToken
  });
  const category = await request(admin, '/categories', 'POST', { name: ' Entrantes ' });
  assert.equal(category.status, 201);
  assert.equal(category.data.name, 'entrantes');
  const productData = {
    name: 'Sopa', price: 1.005, category: category.data._id,
    description: 'Sopa de temporada', allergens: [' apio '], isAvailable: true
  };
  const product = await request(admin, '/products', 'POST', productData);
  assert.equal(product.status, 201);
  assert.equal(product.data.description, productData.description);
  assert.deepEqual(product.data.allergens, ['apio']);
  assert.equal(product.data.isAvailable, true);
  const table = await request(admin, '/tables', 'POST', { number: 12, capacity: 2 });
  assert.equal(table.status, 201);

  for (const [path, payload] of [
    ['/categories', { name: 'ENTRANTES' }], ['/products', productData], ['/tables', { number: 12, capacity: 4 }]
  ]) {
    const denied = await request(waiter, path, 'POST', payload);
    assert.equal(denied.status, 403);
    assert.equal(denied.data.code, 'FORBIDDEN');
    const duplicate = await request(admin, path, 'POST', payload);
    assert.equal(duplicate.status, 400);
    assert.deepEqual(Object.keys(duplicate.data), ['message']);
    assert.ok(!/(E11000|index:|restaurant_manager)/.test(duplicate.data.message));
  }

  const catalog = await request(waiter, '/products', 'GET');
  assert.equal(catalog.status, 200);
  assert.deepEqual(catalog.data[0].category, { _id: category.data._id, name: 'entrantes' });
  const item = { product: product.data._id, quantity: 2 };
  const payload = { table: table.data._id, items: [item] };
  assert.equal((await request(kitchen, '/orders', 'POST', payload)).status, 403);
  for (const field of ['total', 'totalMinor', 'currency', 'pricingSource']) {
    assert.equal((await request(waiter, '/orders', 'POST', { ...payload, [field]: 0 })).status, 400);
  }
  for (const field of ['price', 'unitPriceMinor', 'lineTotalMinor', 'productName']) {
    assert.equal((await request(waiter, '/orders', 'POST', { ...payload, items: [{ ...item, [field]: 0 }] })).status, 400);
  }
  for (const quantity of [0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await request(waiter, '/orders', 'POST', { ...payload, items: [{ ...item, quantity }] })).status, 400);
  }
  const overflowLine = await request(waiter, '/orders', 'POST', {
    ...payload, items: [{ ...item, quantity: Number.MAX_SAFE_INTEGER }]
  });
  assert.equal(overflowLine.status, 400);
  assert.match(overflowLine.data.message, /importe de una línea/);
  const largeItem = { ...item, quantity: Math.floor(Number.MAX_SAFE_INTEGER / 101) };
  const overflowTotal = await request(waiter, '/orders', 'POST', { ...payload, items: [largeItem, item] });
  assert.equal(overflowTotal.status, 400);
  assert.match(overflowTotal.data.message, /total del pedido/);

  const db = mongoose.connection.db;
  const tableId = new mongoose.Types.ObjectId(table.data._id);
  const orders = db.collection('orders');
  const tables = db.collection('tables');
  const occupied = { code: 'TABLE_OCCUPIED', message: 'La mesa ya tiene un pedido activo' };

  await db.command({ collMod: 'orders', validator: { table: { $ne: tableId } } });
  try {
    const failed = await request(waiter, '/orders', 'POST', payload);
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.data, { message: 'No se pudo crear el pedido' });
    assert.equal(await orders.countDocuments({ table: tableId }), 0);
    assert.equal((await tables.findOne({ _id: tableId })).status, 'libre');
  } finally {
    await db.command({ collMod: 'orders', validator: {} });
  }

  const openings = await Promise.all(Array.from({ length: 8 }, () => request(waiter, '/orders', 'POST', payload)));
  assert.deepEqual(openings.map(({ status }) => status).sort(), [201, 409, 409, 409, 409, 409, 409, 409]);
  for (const conflict of openings.filter(({ status }) => status === 409)) assert.deepEqual(conflict.data, occupied);
  assert.equal(await orders.countDocuments({ table: tableId }), 1);
  assert.equal((await tables.findOne({ _id: tableId })).status, 'ocupada');
  const tablePath = `/tables/${tableId}`;
  assert.equal((await request(waiter, tablePath)).data.status, 'ocupada');
  assert.equal((await request(admin, tablePath, 'PUT', { status: 'libre' })).status, 400);
  assert.equal((await request(admin, tablePath, 'PUT', { $set: { status: 'libre' } })).status, 400);
  assert.equal((await request(waiter, tablePath, 'DELETE')).status, 403);
  const activeTableDelete = await request(admin, tablePath, 'DELETE');
  assert.equal(activeTableDelete.status, 409);
  assert.deepEqual(activeTableDelete.data, occupied);

  const order = openings.find(({ status }) => status === 201);
  assert.equal(order.status, 201);
  const snapshot = order.data.order;
  assert.equal(snapshot.total, 2.02);
  assert.equal(snapshot.totalMinor, 202);
  assert.equal(snapshot.currency, 'USD');
  assert.equal(snapshot.pricingSource, 'snapshot');
  assert.equal(snapshot.items[0].unitPriceMinor, 101);
  assert.equal(snapshot.items[0].lineTotalMinor, 202);

  const productPath = `/products/${product.data._id}`;
  for (const invalidFields of [
    { price: -1 }, { price: 1e20 }, { price: '9' }, { price: true }, { $inc: { price: 1e20 } },
    { allergens: 'apio' }, { allergens: [1] }, { isAvailable: 'false' }
  ]) {
    assert.equal((await request(admin, productPath, 'PUT', invalidFields)).status, 400);
  }
  const newCategory = await request(admin, '/categories', 'POST', { name: 'Sopas' });
  assert.equal(newCategory.status, 201);
  const changes = {
    name: 'Sopa nueva', price: 9, category: newCategory.data._id,
    description: 'Receta actualizada', allergens: ['leche'], isAvailable: false
  };
  const edited = await request(admin, productPath, 'PUT', changes);
  assert.equal(edited.status, 200);
  for (const [field, value] of Object.entries(changes)) assert.deepEqual(edited.data[field], value);
  assert.equal((await request(admin, productPath, 'PUT', { isAvailable: true })).status, 200);
  const list = await request(waiter, '/orders', 'GET');
  assert.equal(list.status, 200);
  assert.equal(list.data.length, 1);
  const [historical] = list.data;
  assert.equal(historical.totalMinor, 202);
  assert.equal(historical.items[0].lineTotalMinor, 202);
  assert.equal(historical.items[0].productName, 'Sopa');
  assert.ok(!Object.hasOwn(historical.items[0].product, 'price'));

  const forbidden = await request(waiter, `/orders/${order.data.order._id}/status`, 'PATCH', { status: 'cocinando' });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.data.code, 'FORBIDDEN');
  const kitchenOrders = await request(kitchen, '/orders', 'GET');
  assert.equal(kitchenOrders.status, 200);
  const [visibleOrder] = kitchenOrders.data;
  assert.equal(visibleOrder._id, order.data.order._id);
  assert.equal(visibleOrder.table.number, 12);
  assert.equal(visibleOrder.items[0].productName, 'Sopa');
  assert.ok(Date.parse(visibleOrder.createdAt) > 0);

  const orderPath = `/orders/${snapshot._id}/status`;
  const patch = (user, status) => request(user, orderPath, 'PATCH', { status });
  assert.equal((await api(orderPath, { method: 'PATCH', json: { status: 'cocinando' } })).status, 401);
  assert.equal((await api(orderPath, {
    method: 'PATCH', json: { status: 'cocinando' }, cookie: kitchen.cookie
  })).data.code, 'CSRF_INVALID');
  assert.equal((await request(kitchen, orderPath, 'PATCH', { status: 'cocinando', totalMinor: 0 })).status, 400);
  assert.equal((await patch(admin, 'cancelado')).status, 400);
  assert.equal((await patch(admin, 'cerrado')).status, 400);
  assert.equal((await patch(admin, 'listo')).status, 409);
  assert.equal((await patch(waiter, 'servido')).status, 409);
  assert.equal(await orders.countDocuments({ table: tableId, status: 'pendiente', statusHistory: { $exists: false } }), 1);
  const preparations = await Promise.all([patch(kitchen, 'cocinando'), patch(kitchen, 'cocinando')]);
  assert.deepEqual(preparations.map(({ status }) => status).sort(), [200, 409]);
  const patched = preparations.find(({ status }) => status === 200);
  assert.equal(patched.status, 200);
  for (const restricted of [visibleOrder, patched.data]) {
    for (const key of ['total', 'totalMinor', 'currency', 'pricingSource', 'statusHistory']) {
      assert.ok(!Object.hasOwn(restricted, key));
    }
    for (const key of ['unitPriceMinor', 'lineTotalMinor']) assert.ok(!Object.hasOwn(restricted.items[0], key));
    assert.ok(!Object.hasOwn(restricted.items[0].product, 'price'));
  }

  const otherTable = await request(admin, '/tables', 'POST', { number: 13, capacity: 2 });
  assert.equal(otherTable.status, 201);
  const legacy = await orders.insertOne({
    user: new mongoose.Types.ObjectId(waiter.data.user.id),
    table: otherTable.data._id.toUpperCase(),
    items: [{ product: new mongoose.Types.ObjectId(product.data._id), quantity: 2 }],
    total: 3.14159
  });
  const legacyConflict = await request(waiter, '/orders', 'POST', { ...payload, table: otherTable.data._id });
  assert.equal(legacyConflict.status, 409);
  assert.deepEqual(legacyConflict.data, occupied);
  const legacyDelete = await request(admin, `/tables/${otherTable.data._id}`, 'DELETE');
  assert.equal(legacyDelete.status, 409);
  assert.deepEqual(legacyDelete.data, occupied);
  assert.equal((await tables.findOne({ _id: new mongoose.Types.ObjectId(otherTable.data._id) })).status, 'libre');
  const missingTotal = await orders.insertOne({ status: 'pendiente', items: [] });
  const legacyList = await request(waiter, '/orders', 'GET');
  const old = legacyList.data.find(({ _id }) => _id === String(legacy.insertedId));
  assert.equal(old.status, 'pendiente');
  assert.equal(old.total, 3.14159);
  assert.equal(old.pricingSource, 'legacy_unknown');
  assert.ok(!Object.hasOwn(old, 'totalMinor') && !Object.hasOwn(old, 'currency'));
  assert.ok(!Object.hasOwn(old.items[0], 'lineTotalMinor') && !Object.hasOwn(old.items[0].product, 'price'));
  const unknown = legacyList.data.find(({ _id }) => _id === String(missingTotal.insertedId));
  assert.equal(unknown.pricingSource, 'legacy_unknown');
  assert.ok(!Object.hasOwn(unknown, 'total'));
  const legacyPreparation = await request(kitchen, `/orders/${legacy.insertedId}/status`, 'PATCH', { status: 'cocinando' });
  assert.equal(legacyPreparation.status, 200);
  assert.equal((await orders.findOne({ _id: legacy.insertedId })).statusHistory[0].from, 'pendiente');

  const updated = await patch(admin, 'listo');
  assert.equal(updated.status, 200);
  assert.equal(updated.data.items[0].productName, 'Sopa');
  assert.equal(updated.data.items[0].lineTotalMinor, 202);
  assert.equal((await patch(kitchen, 'servido')).status, 403);
  assert.equal((await patch(admin, 'cocinando')).status, 409);

  const orderId = new mongoose.Types.ObjectId(snapshot._id);
  const readyPath = '/orders/ready';
  assert.equal((await api(readyPath)).data.code, 'SESSION_INVALID');
  assert.equal((await request(kitchen, readyPath, 'GET')).data.code, 'FORBIDDEN');
  assert.equal((await api(orderPath, { method: 'PATCH', json: { status: 'servido' } })).data.code, 'SESSION_INVALID');
  assert.equal((await api(orderPath, {
    method: 'PATCH', json: { status: 'servido' }, cookie: waiter.cookie
  })).data.code, 'CSRF_INVALID');
  const readyFor = async (client) => {
    const response = await request(client, readyPath, 'GET');
    assert.equal(response.status, 200);
    return response.data.orders.find(({ _id }) => _id === snapshot._id);
  };
  const ready = await Promise.all([readyFor(waiter), readyFor(admin)]);
  assert.deepEqual(ready[0], ready[1]);
  assert.deepEqual(ready[0], {
    _id: snapshot._id, table: { _id: String(tableId), number: 12 },
    status: 'listo', createdAt: snapshot.createdAt, items: [{ quantity: snapshot.items[0].quantity }]
  });
  await db.command({ collMod: 'orders', validator: { $or: [{ _id: { $ne: orderId } }, { 'statusHistory.to': { $ne: 'servido' } }] } });
  try {
    const failed = await patch(waiter, 'servido');
    assert.equal(failed.status, 500);
    assert.deepEqual(failed.data, { message: 'No se pudo actualizar el pedido' });
    const unchanged = await orders.findOne({ _id: orderId });
    assert.equal(unchanged.status, 'listo');
    assert.equal(unchanged.statusHistory.length, 2);
    assert.equal((await tables.findOne({ _id: tableId })).status, 'ocupada');
  } finally {
    await db.command({ collMod: 'orders', validator: {} });
  }

  const services = await Promise.all([patch(waiter, 'servido'), patch(admin, 'servido')]);
  assert.deepEqual(services.map(({ status }) => status).sort(), [200, 409]);
  const [winner, loser] = services[0].status === 200 ? [waiter, admin] : [admin, waiter];
  const served = services.find(({ status }) => status === 200);
  assert.equal(served.data.status, 'servido');
  assert.equal(served.data.table.status, 'ocupada');
  const history = served.data.statusHistory;
  assert.deepEqual(history.map(({ from, to, actor }) => [from, to, actor]), [
    ['pendiente', 'cocinando', kitchen.data.user.id],
    ['cocinando', 'listo', admin.data.user.id],
    ['listo', 'servido', winner.data.user.id]
  ]);
  assert.ok(history.every(({ at }, i) => Date.parse(at) >= Date.parse(i ? history[i - 1].at : snapshot.createdAt)));
  assert.equal((await patch(kitchen, 'listo')).status, 404);
  const reopened = await request(waiter, '/orders', 'POST', payload);
  assert.equal(reopened.status, 409);
  assert.deepEqual(reopened.data, occupied);
  const stale = await patch(loser, 'servido');
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, 'ORDER_STATUS_CONFLICT');
  assert.deepEqual(await Promise.all([readyFor(waiter), readyFor(admin)]), [undefined, undefined]);
  assert.equal((await tables.findOne({ _id: tableId })).status, 'ocupada');
  assert.equal((await request(admin, tablePath, 'DELETE')).status, 409);

  // El guardado del pedido sigue impidiendo duplicados aunque una mesa quede libre por datos inconsistentes.
  await tables.updateOne({ _id: tableId }, { $set: { status: 'libre' } });
  assert.deepEqual((await request(waiter, '/orders', 'POST', payload)).data, occupied);
  assert.equal((await request(admin, tablePath, 'DELETE')).status, 409);
  await tables.updateOne({ _id: tableId }, { $set: { status: 'ocupada' } });

  const historicTable = await request(admin, '/tables', 'POST', { number: 14, capacity: 2 });
  const historicalServed = await orders.insertOne({
    user: new mongoose.Types.ObjectId(waiter.data.user.id),
    table: new mongoose.Types.ObjectId(historicTable.data._id), items: [], total: 0, status: 'servido'
  });
  const openedAfterLegacyService = await request(waiter, '/orders', 'POST', { ...payload, table: historicTable.data._id });
  assert.equal(openedAfterLegacyService.status, 201);
  assert.equal(openedAfterLegacyService.data.order.totalMinor, 1800);
  assert.ok(await orders.findOne({ _id: historicalServed.insertedId }));

  const archived = await request(admin, productPath, 'DELETE');
  assert.equal(archived.status, 200);
  assert.deepEqual(archived.data, { message: 'Plato archivado', archived: true });
  assert.deepEqual((await request(admin, productPath, 'DELETE')).data, archived.data);
  const afterArchive = await request(waiter, '/orders', 'GET');
  const servedHistory = afterArchive.data.find(({ _id }) => _id === snapshot._id);
  assert.deepEqual(servedHistory.statusHistory, history);
  assert.equal(servedHistory.items[0].product._id, product.data._id);
  assert.equal(servedHistory.items[0].productName, 'Sopa');
  assert.equal(servedHistory.items[0].lineTotalMinor, 202);
  assert.equal((await request(waiter, '/products', 'GET')).data[0].isAvailable, false);

  const freshTable = await request(admin, '/tables', 'POST', { number: 15, capacity: 2 });
  const unavailable = await request(waiter, '/orders', 'POST', { ...payload, table: freshTable.data._id });
  assert.equal(unavailable.status, 409);
  assert.equal(unavailable.data.code, 'PRODUCT_UNAVAILABLE');
  assert.equal((await tables.findOne({ _id: new mongoose.Types.ObjectId(freshTable.data._id) })).status, 'libre');
  assert.equal((await request(admin, `/categories/${newCategory.data._id}`, 'DELETE')).data.code, 'CATEGORY_IN_USE');
});

test('protege referencias legadas y serializa la creación frente a cambios de catálogo', async (t) => {
  const api = await startApi(t);
  const admin = await login(api, 'admin@example.test');
  const waiter = await login(api, 'camarero@example.test');
  const request = (user, path, method, json) => api(path, {
    method, json, cookie: user.cookie, csrf: user.data.csrfToken
  });
  const create = async (path, data) => {
    const result = await request(admin, path, 'POST', data);
    assert.equal(result.status, 201);
    return result.data._id;
  };
  const category = await create('/categories', { name: 'Integridad' });
  const product = await create('/products', { name: 'Bocado', price: 2, category });
  const table = await create('/tables', { number: 20, capacity: 2 });
  const legacyTable = await create('/tables', { number: 21, capacity: 2 });
  const legacyCategory = await create('/categories', { name: 'Legada' });
  const legacyProduct = new mongoose.Types.ObjectId();
  const db = mongoose.connection.db;
  const products = db.collection('products');
  const orders = db.collection('orders');
  await products.insertOne({
    _id: legacyProduct, name: 'Plato legado', price: 3, category: legacyCategory.toUpperCase()
  });
  await orders.insertOne({
    status: 'servido', table: legacyTable.toUpperCase(),
    items: [{ product: String(legacyProduct).toUpperCase(), quantity: 1 }], total: 3
  });

  for (const [path, code] of [
    [`/categories/${legacyCategory}`, 'CATEGORY_IN_USE'], [`/tables/${legacyTable}`, 'TABLE_IN_USE']
  ]) {
    assert.equal((await api(path, { method: 'DELETE' })).status, 401);
    assert.equal((await request(waiter, path, 'DELETE')).status, 403);
    const conflict = await request(admin, path, 'DELETE');
    assert.equal(conflict.status, 409);
    assert.equal(conflict.data.code, code);
  }
  const legacyPath = `/products/${legacyProduct}`;
  const legacyCatalog = await request(waiter, '/products', 'GET');
  assert.deepEqual(legacyCatalog.data.find(({ _id }) => _id === String(legacyProduct)).allergens, []);
  const legacyEdit = await request(admin, legacyPath, 'PUT', { allergens: ['trigo'] });
  assert.equal(legacyEdit.status, 200);
  assert.deepEqual(legacyEdit.data.allergens, ['trigo']);
  assert.equal((await api(legacyPath, { method: 'DELETE' })).status, 401);
  assert.equal((await request(waiter, legacyPath, 'DELETE')).status, 403);
  const payload = { table, items: [{ product: legacyProduct, quantity: 1 }] };
  assert.equal((await api('/orders', { method: 'POST', json: payload })).status, 401);
  assert.equal((await api('/orders', { method: 'POST', json: payload, cookie: waiter.cookie })).data.code,
    'CSRF_INVALID');
  const opened = await request(waiter, '/orders', 'POST', {
    ...payload, table: await create('/tables', { number: 22, capacity: 2 })
  });
  assert.equal(opened.status, 201);
  assert.equal(opened.data.order.totalMinor, 300);
  // Se elimina el pedido nuevo para que solo quede la referencia de texto en esta prueba.
  await orders.deleteOne({ _id: new mongoose.Types.ObjectId(opened.data.order._id) });
  assert.equal((await request(admin, legacyPath, 'DELETE')).data.archived, true);

  const productId = new mongoose.Types.ObjectId(product);
  const session = await mongoose.startSession();
  const client = mongoose.connection.getClient();
  let onConflict;
  try {
    session.startTransaction();
    await products.updateOne({ _id: productId }, { $set: { isAvailable: false } }, { session });
    const writeConflict = new Promise((resolve) => {
      onConflict = ({ commandName, failure }) => {
        if (commandName === 'findAndModify' && failure.code === 112) resolve('conflict');
      };
      client.on('commandFailed', onConflict);
    });
    const opening = createOrder(waiter.data.user.id, [{ product, quantity: 1 }], table);
    const outcome = opening.then(() => 'created', () => 'rejected');
    const first = await Promise.race([writeConflict, outcome, delay(2_000, 'timeout', { ref: false })]);
    await session.commitTransaction();
    assert.equal(await outcome, 'rejected');
    await assert.rejects(opening, ProductUnavailableError);
    assert.equal(first, 'conflict');
    const tableId = new mongoose.Types.ObjectId(table);
    assert.equal(await orders.countDocuments({ table: tableId }), 0);
    assert.equal((await db.collection('tables').findOne({ _id: tableId })).status, 'libre');
  } finally {
    if (onConflict) client.off('commandFailed', onConflict);
    await session.endSession();
  }

  const productPath = `/products/${product}`;
  assert.equal((await api(productPath, { method: 'PUT', json: { isAvailable: true } })).status, 401);
  assert.equal((await request(waiter, productPath, 'PUT', { isAvailable: true })).status, 403);
  assert.equal((await request(admin, productPath, 'PUT', { isAvailable: true })).status, 200);
  const [disabled, ordered] = await Promise.all([
    request(admin, productPath, 'PUT', { isAvailable: false }),
    request(waiter, '/orders', 'POST', { table, items: [{ product, quantity: 2 }] })
  ]);
  assert.equal(disabled.status, 200);
  if (ordered.status === 201) assert.equal(ordered.data.order.totalMinor, 400);
  else {
    assert.equal(ordered.status, 409);
    assert.equal(ordered.data.code, 'PRODUCT_UNAVAILABLE');
  }
  assert.equal((await request(waiter, '/orders', 'POST', { table, items: [{ product, quantity: 1 }] })).data.code,
    'PRODUCT_UNAVAILABLE');

  const target = await create('/categories', { name: 'Destino concurrente' });
  const [deleted, moved] = await Promise.all([
    request(admin, `/categories/${target}`, 'DELETE'),
    request(admin, productPath, 'PUT', { category: target })
  ]);
  assert.ok((deleted.status === 200 && moved.status === 400) || (deleted.status === 409 && moved.status === 200));
  const stored = await products.findOne({ _id: productId });
  assert.ok(await db.collection('categories').findOne({ _id: stored.category }));

  const unusedCategory = await create('/categories', { name: 'Sin pedidos' });
  const unused = await create('/products', { name: 'Sin referencias', category: unusedCategory, price: 1 });
  const unusedPath = `/products/${unused}`;
  assert.equal((await request(admin, unusedPath, 'DELETE')).status, 200);
  assert.equal((await request(admin, unusedPath, 'DELETE')).status, 404);
  assert.equal((await request(admin, `/categories/${unusedCategory}`, 'DELETE')).status, 200);
  const unusedTable = await create('/tables', { number: 23, capacity: 2 });
  assert.equal((await request(admin, `/tables/${unusedTable}`, 'DELETE')).status, 200);
});

test('administra mesas y mantiene la ocupación fuera de sus metadatos', async (t) => {
  const api = await startApi(t);
  const admin = await login(api, 'admin@example.test');
  const waiter = await login(api, 'camarero@example.test');
  const kitchen = await login(api, 'cocina@example.test');
  const request = (user, path, method = 'GET', json) => api(path, {
    method, json, cookie: user.cookie, csrf: user.data.csrfToken
  });
  const tables = mongoose.connection.db.collection('tables');
  const legacy = new mongoose.Types.ObjectId();
  await tables.insertOne({ _id: legacy, number: 31.5, status: 'ocupada' });
  const legacyPath = `/tables/${legacy}`;

  assert.equal((await api('/tables')).status, 401);
  assert.equal((await request(kitchen, '/tables')).status, 403);
  const list = await request(waiter, '/tables');
  assert.equal(list.status, 200);
  const old = list.data.find(({ _id }) => _id === String(legacy));
  assert.equal(old.number, 31.5);
  assert.equal(old.zone, '');
  assert.equal(old.capacity, undefined);
  assert.equal(old.status, 'ocupada');
  assert.equal((await api(legacyPath)).data.code, 'SESSION_INVALID');
  assert.equal((await request(kitchen, legacyPath)).data.code, 'FORBIDDEN');
  assert.deepEqual((await request(waiter, legacyPath)).data, old);
  assert.equal((await request(waiter, '/tables/invalida')).status, 400);

  const body = { number: 32, capacity: 4, zone: ' Terraza ' };
  for (const [path, method, json] of [
    ['/tables', 'POST', body], [legacyPath, 'PUT', body], [legacyPath, 'DELETE'],
  ]) {
    assert.equal((await api(path, { method, json })).data.code, 'SESSION_INVALID');
    assert.equal((await api(path, { method, json, cookie: admin.cookie })).data.code, 'CSRF_INVALID');
    for (const user of [waiter, kitchen]) {
      assert.equal((await request(user, path, method, json)).data.code, 'FORBIDDEN');
    }
  }

  const created = await request(admin, '/tables', 'POST', body);
  assert.equal(created.status, 201);
  assert.equal(created.data.zone, 'Terraza');
  assert.equal(created.data.status, 'libre');
  const path = `/tables/${created.data._id}`;
  assert.deepEqual((await request(waiter, path)).data, created.data);
  for (const [url, method] of [['/tables', 'POST'], [legacyPath, 'PUT']]) {
    const duplicate = await request(admin, url, method, body);
    assert.equal(duplicate.status, 400);
    assert.equal(duplicate.data.message, 'Ya existe una mesa con ese número');
  }
  for (const invalid of [
    { capacity: 0 }, { capacity: 1.5 }, { capacity: true }, { capacity: '4' },
    { zone: {} }, { zone: 'a'.repeat(81) }, { status: 'libre' }, { $set: { status: 'libre' } },
  ]) {
    assert.equal((await request(admin, '/tables', 'POST', { ...body, number: 33, ...invalid })).status, 400);
    assert.equal((await request(admin, legacyPath, 'PUT', invalid)).status, 400);
  }
  const edited = await request(admin, legacyPath, 'PUT', { capacity: 6, zone: ' Salón ' });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.number, 31.5);
  assert.equal(edited.data.capacity, 6);
  assert.equal(edited.data.zone, 'Salón');
  assert.equal(edited.data.status, 'ocupada');
  const conflict = await request(admin, legacyPath, 'DELETE');
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.code, 'TABLE_OCCUPIED');
  assert.equal((await tables.findOne({ _id: legacy })).status, 'ocupada');
  assert.deepEqual((await request(waiter, legacyPath)).data, edited.data);
  assert.equal((await request(admin, path, 'PUT', { number: 33 })).data.number, 33);
  assert.equal((await request(admin, path, 'DELETE')).status, 200);
  assert.equal((await request(waiter, path)).status, 404);
  assert.equal((await request(admin, path, 'DELETE')).status, 404);
  assert.equal((await request(admin, path, 'PUT', { number: 32 })).status, 404);
  assert.equal((await request(admin, '/tables/invalida', 'PUT', body)).status, 400);
  assert.ok(!(await request(admin, '/tables')).data.some(({ _id }) => _id === created.data._id));
});

test('opera aperturas atómicas, conserva el historial y coordina el pedido existente', async (t) => {
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.ok(hello.setName && hello.isWritablePrimary);
  const api = await startApi(t);
  const admin = await login(api, 'admin@example.test');
  const waiter = await login(api, 'camarero@example.test');
  const kitchen = await login(api, 'cocina@example.test');
  const inactive = await User.create({ email: 'inactivo@example.test', password, role: 'camarero', isActive: false });
  const request = (user, path, method = 'GET', json) => api(path, {
    method, json, cookie: user.cookie, csrf: user.data.csrfToken
  });
  const [source, occupied, destination] = await Promise.all([160, 161, 162].map(async (number) => {
    const table = await request(admin, '/tables', 'POST', { number, capacity: 4 });
    assert.equal(table.status, 201);
    return table.data._id;
  }));
  const base = `/tables/${source}/opening`;
  const attempts = await Promise.all(Array.from({ length: 5 }, () => request(waiter, base, 'POST')));
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [201, 409, 409, 409, 409]);
  const openingId = attempts.find(({ status }) => status === 201).data.opening._id;
  const openingPath = `${base}/${openingId}`;
  const occupiedOpen = await request(admin, `/tables/${occupied}/opening`, 'POST');
  assert.equal(occupiedOpen.status, 201);
  const waiterId = waiter.data.user.id;

  for (const [path, method, json] of [
    [base, 'POST'], [`${openingPath}/assignment`, 'PATCH', { waiter: waiterId }],
    [`${openingPath}/transfer`, 'POST', { destination }], [openingPath, 'DELETE'],
  ]) {
    assert.equal((await api(path, { method, json })).data.code, 'SESSION_INVALID');
    assert.equal((await api(path, { method, json, cookie: waiter.cookie })).data.code, 'CSRF_INVALID');
    assert.equal((await request(kitchen, path, method, json)).data.code, 'FORBIDDEN');
  }
  assert.equal((await request(kitchen, '/tables/waiters')).status, 403);
  assert.equal((await login(api, inactive.email)).status, 401);
  const eligible = await request(waiter, '/tables/waiters');
  assert.equal(eligible.status, 200);
  assert.deepEqual(eligible.data, [{ _id: waiterId, email: 'camarero@example.test' }]);
  for (const invalid of [inactive.id, admin.data.user.id, kitchen.data.user.id, new mongoose.Types.ObjectId().toString()]) {
    const rejected = await request(waiter, `${openingPath}/assignment`, 'PATCH', { waiter: invalid });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.data.code, 'INVALID_WAITER');
  }
  const assigned = await request(waiter, `${openingPath}/assignment`, 'PATCH', { waiter: waiterId });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.data.opening.waiter._id, waiterId);

  const blockedTransfer = await request(waiter, `${openingPath}/transfer`, 'POST', { destination: occupied });
  assert.equal(blockedTransfer.status, 409);
  assert.equal(blockedTransfer.data.code, 'TABLE_OCCUPIED');
  assert.equal((await request(waiter, `/tables/${source}`)).data.opening._id, openingId);
  assert.equal((await request(waiter, `/tables/${occupied}`)).data.opening._id, occupiedOpen.data.opening._id);
  const emptyPath = `/tables/${occupied}/opening/${occupiedOpen.data.opening._id}`;
  const emptyMove = await request(waiter, `${emptyPath}/transfer`, 'POST', { destination });
  assert.equal(emptyMove.status, 200);
  assert.equal(emptyMove.data.opening._id, occupiedOpen.data.opening._id);
  const released = await request(waiter, `/tables/${destination}/opening/${occupiedOpen.data.opening._id}`, 'DELETE');
  assert.equal(released.status, 200);
  assert.equal(released.data.status, 'libre');
  assert.equal(released.data.opening, undefined);

  const category = await request(admin, '/categories', 'POST', { name: 'Carta sintética 016' });
  assert.equal(category.status, 201);
  const product = await request(admin, '/products', 'POST', {
    name: 'Plato sintético 016', price: 4.25, category: category.data._id
  });
  assert.equal(product.status, 201);
  const orderPayload = { table: source, items: [{ product: product.data._id, quantity: 2 }] };
  const orders = await Promise.all(Array.from({ length: 3 }, () => request(waiter, '/orders', 'POST', orderPayload)));
  assert.deepEqual(orders.map(({ status }) => status).sort(), [201, 409, 409]);
  const order = orders.find(({ status }) => status === 201).data.order;
  assert.equal(order.opening, openingId);
  assert.equal(order.totalMinor, 850);
  assert.equal((await request(waiter, openingPath, 'DELETE')).data.code, 'TABLE_NOT_EMPTY');
  const db = mongoose.connection.db;
  await db.command({ collMod: 'orders', validator: { table: { $ne: new mongoose.Types.ObjectId(destination) } } });
  try {
    assert.equal((await request(admin, `${openingPath}/transfer`, 'POST', { destination })).status, 500);
    assert.equal((await request(waiter, `/tables/${source}`)).data.opening.order, order._id);
    assert.equal((await request(waiter, `/tables/${destination}`)).data.status, 'libre');
  } finally {
    await db.command({ collMod: 'orders', validator: {} });
  }
  const moved = await request(admin, `${openingPath}/transfer`, 'POST', { destination });
  assert.equal(moved.status, 200);
  assert.equal(moved.data._id, destination);
  assert.equal(moved.data.opening._id, openingId);
  assert.equal(moved.data.opening.waiter._id, waiterId);
  assert.equal(moved.data.opening.order, order._id);
  assert.equal((await request(waiter, `/tables/${source}`)).data.status, 'libre');
  assert.equal((await request(waiter, openingPath, 'DELETE')).data.code, 'TABLE_OPENING_CONFLICT');
  const orderList = await request(waiter, '/orders');
  assert.equal(orderList.data.find(({ _id }) => _id === order._id).table._id, destination);

  const reopened = await request(waiter, `/tables/${occupied}/opening`, 'POST');
  assert.equal(reopened.status, 201);
  assert.notEqual(reopened.data.opening._id, occupiedOpen.data.opening._id);
  assert.equal((await request(waiter, emptyPath, 'DELETE')).data.code, 'TABLE_OPENING_CONFLICT');
  assert.equal((await request(admin, `/tables/${source}`, 'DELETE')).data.code, 'TABLE_IN_USE');

  const history = db.collection('tableopenings');
  const movedHistory = await history.findOne({ _id: new mongoose.Types.ObjectId(openingId) });
  assert.deepEqual(movedHistory.history.map(({ action }) => action), ['open', 'assign', 'order', 'transfer']);
  assert.deepEqual(movedHistory.history.map(({ table }) => String(table)), [source, source, source, destination]);
  assert.deepEqual(movedHistory.history.map(({ actor }) => String(actor)), [waiterId, waiterId, waiterId, admin.data.user.id]);
  const closed = await history.findOne({ _id: new mongoose.Types.ObjectId(occupiedOpen.data.opening._id) });
  assert.ok(closed.releasedAt instanceof Date);
  assert.deepEqual(closed.history.map(({ action }) => action), ['open', 'transfer', 'release']);
});

test('crea una comanda para la apertura seleccionada y rechaza borradores obsoletos', async (t) => {
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.ok(hello.setName && hello.isWritablePrimary);
  const api = await startApi(t);
  const [admin, waiter, kitchen] = await Promise.all(['admin', 'camarero', 'cocina'].map(
    (role) => login(api, `${role}@example.test`)
  ));
  const request = (user, path, method, json) => api(path, {
    method, json, cookie: user.cookie, csrf: user.data.csrfToken
  });
  const create = async (path, body, user = admin) => {
    const response = await request(user, path, 'POST', body);
    assert.equal(response.status, 201);
    return response.data;
  };
  const { _id: table } = await create('/tables', { number: 170, capacity: 4 });
  const { _id: category } = await create('/categories', { name: 'Carta sintética 017' });
  const { _id: product } = await create('/products', { name: 'Plato sintético 017', category, price: 4.25 });
  const { _id: removed } = await create('/products', { name: 'Plato retirado 017', category, price: 2 });
  const openingPath = `/tables/${table}/opening`;
  const { opening: first } = await create(openingPath, undefined, waiter);
  const payload = { table, opening: first._id, items: [{ product, quantity: 2 }] };
  const submit = (body = payload) => request(waiter, '/orders', 'POST', body);
  assert.equal((await api('/orders', { method: 'POST', json: payload })).data.code, 'SESSION_INVALID');
  assert.equal((await api('/orders', { method: 'POST', json: payload, cookie: waiter.cookie })).data.code, 'CSRF_INVALID');
  assert.equal((await request(kitchen, '/orders', 'POST', payload)).data.code, 'FORBIDDEN');
  for (const quantity of [0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await submit({ ...payload, items: [{ product, quantity }] })).status, 400);
  }
  assert.equal((await submit({ ...payload, opening: null })).status, 400);
  assert.equal((await submit({ ...payload, totalMinor: 1 })).status, 400);
  assert.equal((await request(admin, `/products/${removed}`, 'DELETE')).status, 200);
  assert.equal((await submit({ ...payload, items: [{ product: removed, quantity: 1 }] })).data.code, 'PRODUCT_UNAVAILABLE');
  assert.equal((await request(admin, `/products/${product}`, 'PUT', { isAvailable: false })).status, 200);
  assert.equal((await submit()).data.code, 'PRODUCT_UNAVAILABLE');
  assert.equal((await request(waiter, `/tables/${table}`)).data.opening.order, undefined);
  assert.equal((await request(admin, `/products/${product}`, 'PUT', { price: 5.25, isAvailable: true })).status, 200);
  assert.equal((await request(waiter, `${openingPath}/${first._id}`, 'DELETE')).status, 200);
  assert.equal((await submit()).data.code, 'TABLE_OPENING_CONFLICT');
  const { opening: current } = await create(openingPath, undefined, waiter);
  assert.equal((await submit()).data.code, 'TABLE_OPENING_CONFLICT');

  const attempts = await Promise.all(Array.from({ length: 4 }, () => submit({ ...payload, opening: current._id })));
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [201, 409, 409, 409]);
  assert.ok(attempts.filter(({ status }) => status === 409).every(({ data }) => data.code === 'TABLE_OCCUPIED'));
  const { order } = attempts.find(({ status }) => status === 201).data;
  assert.equal(order.opening, current._id);
  assert.equal(order.user, waiter.data.user.id);
  assert.equal(order.pricingSource, 'snapshot');
  assert.equal(order.currency, 'USD');
  assert.equal(order.totalMinor, 1050);
  assert.equal(order.items[0].unitPriceMinor, 525);
  assert.equal((await request(waiter, `/tables/${table}`)).data.opening.order, order._id);
  assert.equal(await mongoose.connection.db.collection('orders').countDocuments({
    table: new mongoose.Types.ObjectId(table)
  }), 1);
});

test('edita comandas pendientes con snapshots, observaciones y control de concurrencia', async (t) => {
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.ok(hello.setName && hello.isWritablePrimary);
  const api = await startApi(t);
  const [admin, waiter, kitchen] = await Promise.all(['admin', 'camarero', 'cocina']
    .map((role) => login(api, `${role}@example.test`)));
  const request = (user, path, method = 'GET', json) => api(path, {
    method, json, cookie: user.cookie, csrf: user.data.csrfToken
  });
  const category = await request(admin, '/categories', 'POST', { name: 'Carta sintética edición' });
  const addProduct = async (name, price) => {
    const { status, data } = await request(admin, '/products', 'POST', { name, price, category: category.data._id });
    assert.equal(status, 201);
    return data._id;
  };
  const [base, extra] = await Promise.all([addProduct('Inicial', 4.25), addProduct('Adicional', 2.5)]);
  const table = await request(admin, '/tables', 'POST', { number: 818, capacity: 4, zone: 'Salón' });
  const created = await request(waiter, '/orders', 'POST', {
    table: table.data._id, items: [{ product: base, quantity: 1 }]
  });
  assert.equal(created.status, 201);
  const { _id, items: [line] } = created.data.order;
  const path = `/orders/${_id}`;
  const edit = (body, user = waiter) => request(user, path, 'PATCH', body);
  const notesOnly = { revision: 0, notes: 'Sin hielo' };
  assert.equal((await api(path, { method: 'PATCH', json: notesOnly })).status, 401);
  assert.equal((await api(path, { method: 'PATCH', json: notesOnly, cookie: waiter.cookie })).data.code, 'CSRF_INVALID');
  assert.equal((await edit(notesOnly, kitchen)).status, 403);
  for (const invalid of [
    { revision: -1, notes: '' }, { revision: 0, notes: 'a'.repeat(501) }, { revision: 0, notes: null },
    { revision: 0, items: [] }, { revision: 0, status: 'pendiente' },
    { revision: 0, items: [{ lineId: line._id, quantity: '2' }] },
    { revision: 0, items: [{ product: base, quantity: 1, unitPriceMinor: 1 }] },
    { revision: 0, items: [{ lineId: extra, quantity: 1 }] },
    { revision: 0, items: Array(2).fill({ lineId: line._id, quantity: 1 }) },
    { revision: 0, items: [{ lineId: line._id, quantity: Number.MAX_SAFE_INTEGER }] }
  ]) assert.equal((await edit(invalid)).status, 400);
  assert.equal((await request(admin, `/products/${base}`, 'PUT', {
    name: 'Renombrado', price: 99, isAvailable: false
  })).status, 200);
  assert.equal((await edit({ revision: 0, items: [{ product: base, quantity: 1 }] })).data.code, 'PRODUCT_UNAVAILABLE');
  const edited = await edit({
    revision: 0, notes: '  Sin hielo\nServir juntos  ',
    items: [{ lineId: line._id, quantity: 2 }, { product: extra, quantity: 3 }]
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.notes, 'Sin hielo\nServir juntos');
  assert.equal(edited.data.editRevision, 1);
  assert.equal(edited.data.totalMinor, 1600);
  assert.equal(edited.data.total, 16);
  assert.equal(edited.data.items[0]._id, line._id);
  assert.equal(edited.data.items[0].productName, 'Inicial');
  assert.equal(edited.data.items[0].unitPriceMinor, 425);
  assert.equal(edited.data.items[0].lineTotalMinor, 850);
  assert.equal(edited.data.items[1].unitPriceMinor, 250);
  assert.equal(edited.data.editHistory, undefined);
  const kitchenOrder = (await request(kitchen, '/orders')).data.find((row) => row._id === _id);
  assert.equal(kitchenOrder.notes, edited.data.notes);
  assert.equal(kitchenOrder.totalMinor, undefined);
  assert.equal(kitchenOrder.editRevision, undefined);
  assert.equal((await edit(notesOnly)).data.code, 'ORDER_EDIT_CONFLICT');
  const removed = await edit({ revision: 1, notes: '', items: [{ lineId: line._id, quantity: 2 }] }, admin);
  assert.equal(removed.status, 200);
  assert.equal(removed.data.notes, '');
  assert.equal(removed.data.items.length, 1);
  assert.equal(removed.data.totalMinor, 850);
  const [raced, cooking] = await Promise.all([
    edit({ revision: 2, items: [{ lineId: line._id, quantity: 3 }], notes: 'A tiempo' }),
    request(kitchen, path + '/status', 'PATCH', { status: 'cocinando' })
  ]);
  assert.equal(cooking.status, 200);
  assert.ok([200, 409].includes(raced.status));
  if (raced.status === 409) assert.equal(raced.data.code, 'ORDER_STATUS_CONFLICT');
  assert.equal((await edit({ revision: 2, notes: 'Tarde' })).data.code, 'ORDER_STATUS_CONFLICT');
  const collection = mongoose.connection.db.collection('orders');
  const stored = await collection.findOne({ _id: new mongoose.Types.ObjectId(_id) });
  const won = raced.status === 200;
  assert.equal(stored.status, 'cocinando');
  assert.equal(stored.notes, won ? 'A tiempo' : '');
  assert.equal(stored.totalMinor, won ? 1275 : 850);
  assert.equal(stored.editHistory.length, won ? 3 : 2);
  assert.equal(String(stored.editHistory[0].actor), waiter.data.user.id);
  assert.equal(stored.editHistory[0].itemsBefore[0].quantity, 1);
  assert.equal(stored.editHistory[0].itemsAfter[0].quantity, 2);
  assert.equal(stored.editHistory[0].notesAfter, edited.data.notes);
  assert.equal(String(stored.editHistory[1].actor), admin.data.user.id);
  assert.equal(stored.editHistory[1].notesAfter, '');
  assert.equal(stored.editHistory[1].itemsBefore.length, 2);
  assert.equal(stored.editHistory[1].itemsAfter.length, 1);
  assert.equal(String(stored.statusHistory[0].actor), kitchen.data.user.id);
  assert.ok(stored.editHistory.every(({ at }) => at instanceof Date));

  const legacyLine = new mongoose.Types.ObjectId();
  const legacy = await collection.insertOne({
    total: 15, items: [{ _id: legacyLine, product: new mongoose.Types.ObjectId(base), quantity: 2 }]
  });
  const historic = `/orders/${legacy.insertedId}`;
  assert.equal((await request(waiter, historic, 'PATCH', {
    revision: 0, items: [{ lineId: legacyLine, quantity: 3 }]
  })).data.code, 'ORDER_SNAPSHOT_UNAVAILABLE');
  const annotated = await request(waiter, historic, 'PATCH', { revision: 0, notes: 'Nota histórica' });
  assert.equal(annotated.status, 200);
  assert.equal(annotated.data.pricingSource, 'legacy_unknown');
  assert.equal(annotated.data.canEditItems, false);
  assert.equal(annotated.data.total, 15);
});

test('administra categorías con sesión, CSRF y permisos, y refleja el cambio en la carta', async (t) => {
  const api = await startApi(t);
  const admin = await login(api, 'admin@example.test');
  const waiter = await login(api, 'camarero@example.test');
  const kitchen = await login(api, 'cocina@example.test');
  const request = (user, path, method = 'GET', json) => api(path, {
    method, json, cookie: user.cookie, csrf: user.data.csrfToken
  });
  const created = await request(admin, '/categories', 'POST', { name: ' Guarniciones ' });
  assert.equal(created.status, 201);
  assert.equal(created.data.name, 'guarniciones');
  const path = `/categories/${created.data._id}`;
  for (const [url, method, json] of [
    ['/categories', 'POST', { name: 'Prohibida' }],
    [path, 'PUT', { name: 'Prohibida' }],
    [path, 'DELETE'],
  ]) {
    assert.equal((await api(url, { method, json })).data.code, 'SESSION_INVALID');
    assert.equal((await api(url, { method, json, cookie: admin.cookie })).data.code, 'CSRF_INVALID');
    for (const user of [waiter, kitchen]) {
      const denied = await request(user, url, method, json);
      assert.equal(denied.status, 403);
      assert.equal(denied.data.code, 'FORBIDDEN');
    }
  }
  const other = await request(admin, '/categories', 'POST', { name: 'Acompañamientos' });
  assert.equal(other.status, 201);
  for (const [url, method] of [['/categories', 'POST'], [path, 'PUT']]) {
    const duplicate = await request(admin, url, method, { name: ' ACOMPAÑAMIENTOS ' });
    assert.equal(duplicate.status, 400);
    assert.equal(duplicate.data.message, 'Ya existe una categoría con ese nombre');
    assert.equal((await request(admin, url, method, {})).status, 400);
  }
  const product = await request(admin, '/products', 'POST', {
    name: 'Patata sintética', price: 2, category: created.data._id
  });
  assert.equal(product.status, 201);
  const renamed = await request(admin, path, 'PUT', { name: 'Guarniciones calientes' });
  assert.equal(renamed.status, 200);
  const catalog = await request(waiter, '/products');
  assert.equal(catalog.data.find(({ _id }) => _id === product.data._id).category.name, 'guarniciones calientes');
  const conflict = await request(admin, path, 'DELETE');
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.code, 'CATEGORY_IN_USE');
  assert.equal((await request(admin, `/categories/${other.data._id}`, 'DELETE')).status, 200);
  const list = await request(admin, '/categories');
  assert.equal(list.status, 200);
  assert.ok(list.data.some(({ _id, name }) => _id === created.data._id && name === renamed.data.name));
  assert.ok(!list.data.some(({ _id }) => _id === other.data._id));
  assert.equal((await request(admin, `/products/${product.data._id}`, 'DELETE')).status, 200);
  assert.equal((await request(admin, path, 'DELETE')).status, 200);
});

test('pagina pedidos con filtros combinados y protege su detalle histórico', async (t) => {
  const api = await startApi(t);
  const waiter = await login(api, 'camarero@example.test');
  const kitchen = await login(api, 'cocina@example.test');
  const get = (user, path) => api(path, { cookie: user.cookie });
  const actor = (await User.findOne({ role: 'camarero' }))._id;
  const { ObjectId } = mongoose.Types;
  const table = new ObjectId();
  const product = new ObjectId();
  const createdAt = new Date('2031-02-01T10:00:00.000Z');
  const orders = mongoose.connection.db.collection('orders');
  await mongoose.connection.db.collection('products').insertOne({
    _id: product, name: 'Nombre actual', isAvailable: false,
  });
  const fixture = {
    table, user: actor,
    items: [{ product, productName: 'Plato histórico', quantity: 1, unitPriceMinor: 725, lineTotalMinor: 725 }],
    total: 7.25, totalMinor: 725, currency: 'USD', status: 'servido', createdAt,
    statusHistory: [{ from: 'listo', to: 'servido', actor, at: createdAt }],
    editHistory: [{ actor, at: createdAt, notesBefore: '', notesAfter: 'Sin salsa' }],
  };
  const ids = await orders.insertMany([
    fixture, { ...fixture }, { ...fixture }, { ...fixture, status: 'listo' },
    { ...fixture, createdAt: new Date('2031-02-02T00:00:00.000Z') },
  ].map(row => ({ ...row })));
  const params = new URLSearchParams({
    status: 'servido', limit: '2', from: '2031-02-01T00:00:00.000Z', until: '2031-02-02T00:00:00.000Z'
  });
  const listPath = '/orders?' + params;
  assert.equal((await api(listPath)).status, 401);
  const first = await get(waiter, listPath);
  assert.equal(first.status, 200);
  assert.deepEqual(first.data.orders.map(row => row._id), [2, 1].map(index => String(ids.insertedIds[index])));
  assert.ok(first.data.orders.every(row => !('editHistory' in row) && !('statusHistory' in row)));

  await orders.insertOne({ ...fixture, createdAt: new Date('2031-02-01T11:00:00.000Z') });
  const second = await get(waiter, listPath + '&cursor=' + encodeURIComponent(first.data.nextCursor));
  assert.equal(second.status, 200);
  assert.deepEqual(second.data.orders.map(row => row._id), [String(ids.insertedIds[0])]);
  assert.equal(second.data.nextCursor, null);
  assert.deepEqual((await get(kitchen, listPath)).data, { orders: [], nextCursor: null });
  for (const suffix of ['?limit=0', '?status=servido&status=listo', '?from=2031-02-30T00:00:00.000Z', '?cursor=invalid']) {
    assert.equal((await get(waiter, '/orders' + suffix)).status, 400);
  }

  const path = '/orders/' + ids.insertedIds[0];
  assert.equal((await api(path)).status, 401);
  assert.equal((await get(kitchen, path)).status, 404);
  assert.equal((await get(waiter, '/orders/' + new ObjectId())).status, 404);
  const detail = await get(waiter, path);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.items[0].productName, 'Plato histórico');
  assert.equal(detail.data.items[0].lineTotalMinor, 725);
  assert.equal(detail.data.statusHistory[0].actor, String(actor));
  assert.equal(detail.data.editHistory[0].notesAfter, 'Sin salsa');
  const active = await get(kitchen, '/orders/' + ids.insertedIds[3]);
  assert.equal(active.status, 200);
  assert.equal(active.data.items[0].productName, 'Plato histórico');
  assert.equal(active.data.statusHistory[0].from, 'listo');
  for (const key of ['actor', 'total', 'unitPriceMinor', 'lineTotalMinor', 'editHistory', 'currency']) {
    assert.equal(JSON.stringify(active.data).includes('"' + key + '":'), false);
  }
  await orders.deleteMany({ table });
  await mongoose.connection.db.collection('products').deleteOne({ _id: product });
});

test('genera la cuenta interna con snapshots cobrables y acceso limitado a sala', async (t) => {
  const { db } = mongoose.connection;
  const { setName, isWritablePrimary } = await db.admin().command({ hello: 1 });
  assert.ok(setName && isWritablePrimary);
  const api = await startApi(t);
  const [admin, waiter, kitchen] = await Promise.all(['admin', 'camarero', 'cocina'].map(role =>
    login(api, `${role}@example.test`)));
  const request = (user, path, method = 'GET', json) => api(path, {
    method, json, cookie: user.cookie, csrf: user.data.csrfToken
  });
  const category = await request(admin, '/categories', 'POST', { name: 'Carta sintética cuenta' });
  const createProduct = async (name, price) => {
    const response = await request(admin, '/products', 'POST', { name, price, category: category.data._id });
    assert.equal(response.status, 201);
    return response.data;
  };
  const [dish, side] = await Promise.all([createProduct('Principal', 1.005), createProduct('Guarnición', 2.45)]);
  const table = await request(admin, '/tables', 'POST', { number: 9240, capacity: 4 });
  assert.equal(table.status, 201);
  const created = await request(waiter, '/orders', 'POST', {
    table: table.data._id,
    items: [{ product: dish._id, quantity: 3 }, { product: side._id, quantity: 2 }],
  });
  assert.equal(created.status, 201);
  const orderPath = '/orders/' + created.data.order._id;
  const path = orderPath + '/account';
  const expected = {
    currency: 'USD',
    lines: [
      { productName: 'Principal', quantity: 3, unitPriceMinor: 101, lineTotalMinor: 303 },
      { productName: 'Guarnición', quantity: 2, unitPriceMinor: 245, lineTotalMinor: 490 },
    ],
    totalMinor: 793, revision: 0, canRegisterPayment: true, canFinalizePayment: false, payment: null, sale: null
  };

  assert.equal((await api(path)).status, 401);
  const denied = await request(kitchen, path);
  assert.equal(denied.status, 403);
  assert.equal(denied.data.code, 'FORBIDDEN');
  assert.deepEqual(Object.keys(denied.data).sort(), ['code', 'message']);
  const account = await request(waiter, path);
  assert.equal(account.status, 200);
  assert.deepEqual(account.data, expected);
  assert.equal((await request(waiter, '/orders/invalid/account')).status, 400);
  assert.equal((await request(waiter, `/orders/${new mongoose.Types.ObjectId()}/account`)).status, 404);

  const updated = await request(admin, '/products/' + dish._id, 'PUT', {
    name: 'Principal renovado', price: 99, category: category.data._id
  });
  assert.equal(updated.status, 200);
  assert.deepEqual((await request(admin, path)).data, expected);

  const orders = db.collection('orders');
  const id = new mongoose.Types.ObjectId(created.data.order._id);
  const invalid = await orders.insertOne({ status: 'pendiente', total: 15, items: [{ quantity: 1 }] });
  const unavailable = await request(waiter, `/orders/${invalid.insertedId}/account`);
  assert.equal(unavailable.status, 409);
  assert.equal(unavailable.data.code, 'ORDER_ACCOUNT_UNAVAILABLE');
  const overflow = await orders.insertOne({
    currency: 'USD',
    items: [Number.MAX_SAFE_INTEGER, 1].map((amount) => ({
      productName: 'Sintético', quantity: 1, unitPriceMinor: amount, lineTotalMinor: amount
    }))
  });
  assert.equal((await request(waiter, `/orders/${overflow.insertedId}/account`)).status, 409);
  const inconsistent = await orders.insertOne({
    currency: 'USD', items: [{ ...expected.lines[0], lineTotalMinor: 304 }]
  });
  assert.equal((await request(waiter, `/orders/${inconsistent.insertedId}/account`)).status, 409);

  const cancelled = await request(waiter, orderPath + '/cancel', 'PATCH', {
    reason: 'Prueba sintética', expectedStatus: 'pendiente'
  });
  assert.equal(cancelled.status, 200);
  assert.deepEqual((await request(waiter, path)).data, {
    currency: 'USD', lines: [], totalMinor: 0, revision: 0,
    canRegisterPayment: false, canFinalizePayment: false, payment: null, sale: null
  });
  const historical = await orders.findOne({ _id: id });
  assert.equal(historical.totalMinor, 793);
  assert.equal(historical.items[0].unitPriceMinor, 101);
  assert.equal(historical.statusHistory.at(-1).reason, 'Prueba sintética');

  const next = await request(waiter, '/orders', 'POST', {
    table: table.data._id, items: [{ product: dish._id, quantity: 1 }]
  });
  assert.equal(next.status, 201);
  const nextPath = '/orders/' + next.data.order._id;
  for (const [user, status] of [[kitchen, 'cocinando'], [kitchen, 'listo'], [waiter, 'servido']]) {
    assert.equal((await request(user, nextPath + '/status', 'PATCH', { status })).status, 200);
  }
  assert.deepEqual((await request(waiter, nextPath + '/account')).data, {
    currency: 'USD',
    lines: [{ productName: 'Principal renovado', quantity: 1, unitPriceMinor: 9900, lineTotalMinor: 9900 }],
    totalMinor: 9900, revision: 0, canRegisterPayment: true, canFinalizePayment: false, payment: null, sale: null
  });
});

test('cierra la venta con un único cobro y libera la mesa, con reintentos y recuperación', async (t) => {
  const { db } = mongoose.connection;
  const { setName, isWritablePrimary } = await db.admin().command({ hello: 1 });
  assert.ok(setName && isWritablePrimary);
  const orders = db.collection('orders');
  const openings = db.collection('tableopenings');
  const { ObjectId } = mongoose.Types;
  const api = await startApi(t);
  const admin = await login(api, 'admin@example.test');
  const waiter = await login(api, 'camarero@example.test');
  const kitchen = await login(api, 'cocina@example.test');
  const request = (user, path, method = 'GET', json) => api(path, {
    method, json, cookie: user.cookie, csrf: user.data.csrfToken
  });
  const category = await request(admin, '/categories', 'POST', { name: 'Carta sintética cobros' });
  const product = await request(admin, '/products', 'POST', {
    name: 'Plato sintético', price: 4.25, category: category.data._id
  });
  async function createOrderForPayment(number) {
    const table = await request(admin, '/tables', 'POST', { number, capacity: 4 });
    const created = await request(waiter, '/orders', 'POST', {
      table: table.data._id, items: [{ product: product.data._id, quantity: 2 }]
    });
    assert.equal(created.status, 201);
    const id = created.data.order._id;
    return { id, order: '/orders/' + id, table: '/tables/' + table.data._id };
  }
  const cash = await createOrderForPayment(9250);
  const card = await createOrderForPayment(9251);
  const payload = { method: 'cash', accountRevision: 0, idempotencyKey: randomUUID() };
  const pay = (user, order, body) => request(user, order.order + '/payment', 'POST', body);
  const path = cash.order + '/payment';

  assert.equal((await api(path, { method: 'POST', json: payload })).status, 401);
  assert.equal((await api(path, { method: 'POST', json: payload, cookie: waiter.cookie })).data.code, 'CSRF_INVALID');
  assert.equal((await pay(kitchen, cash, payload)).data.code, 'FORBIDDEN');
  assert.equal((await request(kitchen, cash.order + '/account')).status, 403);
  assert.equal((await request(waiter, cash.order + '/status', 'PATCH', { status: 'cerrado' })).status, 400);
  for (const extra of [{ amountMinor: 1 }, { total: 0 }, { currency: 'EUR' }, { actor: admin.data.user.id },
    { cardNumber: 'synthetic' }, { cvv: 'synthetic' }, { bank: { iban: 'synthetic' } },
    { method: 'transfer' }, { idempotencyKey: 'invalid' }]) {
    assert.equal((await pay(waiter, cash, { ...payload, ...extra })).status, 400);
  }
  assert.equal((await pay(waiter, cash, { ...payload, accountRevision: 1 })).data.code, 'ORDER_ACCOUNT_CHANGED');
  assert.equal((await request(waiter, cash.order + '/account')).data.payment, null);
  assert.equal((await request(admin, '/products/' + product.data._id, 'PUT', {
    name: 'Plato actualizado', price: 99, category: category.data._id
  })).status, 200);

  const cashId = new ObjectId(cash.id);
  const openingId = new ObjectId((await request(waiter, cash.table)).data.opening._id);
  const openingBefore = await openings.findOne({ _id: openingId });
  await db.command({ collMod: openings.collectionName, validator: { releasedAt: { $exists: false } } });
  try {
    assert.equal((await pay(waiter, cash, payload)).status, 500);
    const rolledBack = await orders.findOne({ _id: cashId });
    assert.equal(rolledBack.status, 'pendiente');
    assert.equal(rolledBack.payment, undefined);
    assert.equal(rolledBack.sale, undefined);
    assert.deepEqual(await openings.findOne({ _id: openingId }), openingBefore);
    assert.equal((await request(waiter, cash.table)).data.status, 'ocupada');
  } finally {
    await db.command({ collMod: openings.collectionName, validator: {} });
  }

  const before = Date.now();
  const responses = await Promise.all([pay(waiter, cash, payload), pay(waiter, cash, payload)]);
  assert.deepEqual(responses.map(result => result.status).sort(), [200, 201]);
  const { payment, sale } = responses[0].data;
  assert.deepEqual(responses[1].data, { payment, sale });
  assert.deepEqual(Object.keys(payment).sort(), ['_id', 'actor', 'amountMinor', 'at', 'currency', 'method', 'order']);
  assert.equal(payment.order, cash.id);
  assert.equal(payment.actor, waiter.data.user.id);
  assert.equal(payment.method, 'cash');
  assert.equal(payment.amountMinor, 850);
  assert.equal(payment.currency, 'USD');
  assert.ok(Date.parse(payment.at) >= before && Date.parse(payment.at) <= Date.now());
  assert.equal(sale.payment, payment._id);
  assert.equal(sale.order, cash.id);
  assert.equal(sale.table, cash.table.split('/').at(-1));
  assert.equal(sale.actor, payment.actor);
  assert.equal(sale.amountMinor, payment.amountMinor);
  assert.equal((await pay(waiter, cash, { ...payload, method: 'card' })).data.code, 'PAYMENT_KEY_CONFLICT');
  assert.equal((await pay(admin, cash, payload)).data.code, 'PAYMENT_KEY_CONFLICT');
  assert.equal((await pay(waiter, cash, { ...payload, idempotencyKey: randomUUID() })).data.code, 'ORDER_ALREADY_PAID');
  assert.equal((await request(waiter, cash.order, 'PATCH', { revision: 0, notes: 'Cambio' })).data.code, 'ORDER_ALREADY_PAID');
  assert.equal((await request(waiter, cash.order + '/cancel', 'PATCH', {
    reason: 'Prueba', expectedStatus: 'pendiente'
  })).data.code, 'ORDER_ALREADY_PAID');
  const recovered = (await request(admin, cash.order + '/account')).data;
  assert.deepEqual(recovered.payment, payment);
  assert.deepEqual(recovered.sale, sale);
  assert.equal(recovered.canRegisterPayment, false);
  assert.equal(recovered.canFinalizePayment, false);
  const freed = (await request(waiter, cash.table)).data;
  assert.equal(freed.opening, undefined);
  assert.equal(freed.status, 'libre');
  assert.equal((await request(waiter, cash.order)).data.status, 'cerrado');
  const closed = await orders.findOne({ _id: cashId });
  assert.equal(String(closed.sale._id), sale._id);
  assert.equal(closed.statusHistory.filter(event => event.to === 'cerrado').length, 1);
  const released = await openings.findOne({ _id: openingId });
  assert.equal(released.releasedAt.toISOString(), sale.at);
  assert.equal(released.history.filter(event => event.action === 'release').length, 1);
  assert.equal((await request(waiter, '/orders?status=active')).data.orders.some(order => order._id === cash.id), false);
  assert.equal((await request(waiter, '/orders?status=cerrado')).data.orders.some(order => order._id === cash.id), true);

  const competing = await Promise.all([
    pay(admin, card, { ...payload, method: 'card', idempotencyKey: randomUUID() }),
    pay(admin, card, { ...payload, method: 'card', idempotencyKey: randomUUID() })
  ]);
  assert.deepEqual(competing.map(result => result.status).sort(), [201, 409]);
  const winner = competing.find(result => result.status === 201).data.payment;
  assert.equal(winner.method, 'card');
  assert.equal(winner.amountMinor, 850);
  assert.equal(winner.actor, admin.data.user.id);
  assert.deepEqual((await request(waiter, card.order + '/account')).data.payment, winner);
  const stored = await orders.findOne({ _id: new ObjectId(card.id) });
  assert.equal(String(stored.payment._id), winner._id);
  assert.deepEqual(Object.keys(stored.payment).sort(),
    ['_id', 'accountRevision', 'actor', 'amountMinor', 'at', 'currency', 'idempotencyKey', 'method']);
  assert.equal((await request(waiter, card.table)).data.status, 'libre');

  const pending = await createOrderForPayment(9253);
  const pendingId = new ObjectId(pending.id);
  const original = {
    _id: new ObjectId(), method: 'card', amountMinor: 19800, currency: 'USD',
    actor: new ObjectId(waiter.data.user.id), at: new Date(), idempotencyKey: randomUUID(), accountRevision: 0
  };
  await orders.updateOne({ _id: pendingId }, { $set: { payment: original } });
  const pendingAccount = (await request(admin, pending.order + '/account')).data;
  assert.equal(pendingAccount.canRegisterPayment, false);
  assert.equal(pendingAccount.canFinalizePayment, true);
  assert.equal(pendingAccount.sale, null);
  assert.equal((await pay(admin, pending, { paymentId: payment._id })).data.code, 'PAYMENT_NOT_FOUND');
  assert.equal((await pay(kitchen, pending, { paymentId: original._id })).status, 403);
  assert.equal((await pay(admin, pending, { paymentId: original._id, method: 'cash' })).status, 400);
  const finalizations = await Promise.all([
    pay(admin, pending, { paymentId: original._id }),
    pay(waiter, pending, { method: original.method, idempotencyKey: original.idempotencyKey, accountRevision: 0 })
  ]);
  assert.deepEqual(finalizations.map(result => result.status), [200, 200]);
  assert.deepEqual(finalizations[0].data, finalizations[1].data);
  assert.deepEqual(finalizations[0].data.payment, pendingAccount.payment);
  assert.deepEqual((await orders.findOne({ _id: pendingId })).payment, original);
  assert.equal((await request(waiter, pending.table)).data.status, 'libre');

  const race = await createOrderForPayment(9252);
  const [registration, cancellation] = await Promise.all([
    pay(waiter, race, { ...payload, idempotencyKey: randomUUID() }),
    request(waiter, race.order + '/cancel', 'PATCH', { reason: 'Prueba', expectedStatus: 'pendiente' })
  ]);
  if (registration.status === 201) {
    assert.equal(cancellation.data.code, 'ORDER_ALREADY_PAID');
    assert.equal((await request(waiter, race.table)).data.status, 'libre');
  } else {
    assert.equal(cancellation.status, 200);
    assert.equal(registration.data.code, 'ORDER_NOT_PAYABLE');
    assert.equal((await request(waiter, race.order + '/account')).data.payment, null);
    assert.equal((await request(waiter, race.table)).data.status, 'libre');
  }
  const cancelled = await createOrderForPayment(9254);
  assert.equal((await request(waiter, cancelled.order + '/cancel', 'PATCH', {
    reason: 'Prueba', expectedStatus: 'pendiente'
  })).status, 200);
  assert.equal((await pay(waiter, cancelled, payload)).data.code, 'ORDER_NOT_PAYABLE');
  const cancelledAccount = (await request(waiter, cancelled.order + '/account')).data;
  assert.equal(cancelledAccount.payment, null);
  assert.equal(cancelledAccount.sale, null);
  const history = await request(admin, '/sales');
  assert.equal(history.status, 200);
  assert.deepEqual(history.data.sales.find(record => record.order === cash.id), { ...sale, method: 'cash' });
  assert.ok(!history.data.sales.some(record => record.order === cancelled.id));
});

test('integra apertura, comanda, cocina, revocación y cobro desde la API', async (t) => {
  const api = await startApi(t);
  const [admin, waiter, kitchen, oldWaiter] = await Promise.all(
    ['admin', 'camarero', 'cocina', 'camarero'].map(role => login(api, `${role}@example.test`))
  );
  for (const session of [admin, waiter, kitchen, oldWaiter]) assert.equal(session.status, 200);
  const request = (session, path, method = 'GET', json) => api(path, {
    method, json, cookie: session?.cookie, csrf: session?.data.csrfToken
  });
  async function expect(response, status, code) {
    const result = await response;
    assert.equal(result.status, status);
    if (code) {
      assert.equal(result.data.code, code);
      assert.ok(typeof result.data.message === 'string' && result.data.message.length > 0);
    }
    return result.data;
  }
  const create = (path, body) => expect(request(admin, path, 'POST', body), 201);
  const { _id: category } = await create('/categories', { name: 'Carta integración API' });
  const { _id: product } = await create('/products', { name: 'Plato integración', price: 4.25, category });
  const { _id: table } = await create('/tables', { number: 9360, capacity: 4 });
  const tablePath = `/tables/${table}`;
  const open = session => request(session, `${tablePath}/opening`, 'POST');
  await expect(open(null), 401, 'SESSION_INVALID');
  await expect(open(kitchen), 403, 'FORBIDDEN');
  const openings = await Promise.all([open(admin), open(waiter)]);
  assert.deepEqual(openings.map(result => result.status).sort(), [201, 409]);
  await expect(openings.find(result => result.status === 409), 409, 'TABLE_OCCUPIED');
  const { _id: opening } = openings.find(result => result.status === 201).data.opening;
  const opener = openings[0].status === 201 ? admin : waiter;
  const openingPath = `${tablePath}/opening/${opening}`;
  await expect(request(waiter, `${openingPath}/assignment`, 'PATCH', { waiter: waiter.data.user.id }), 200);

  const { currency } = await expect(request(waiter, '/restaurant-settings/operation'), 200);
  const draft = { table, opening, expectedCurrency: currency, items: [{ product, quantity: 1 }] };
  await expect(request(waiter, '/orders', 'POST', { ...draft, totalMinor: 1 }), 400);
  const { order } = await expect(request(waiter, '/orders', 'POST', draft), 201);
  assert.equal(order.opening, opening);
  assert.equal(order.totalMinor, 425);
  const orderPath = `/orders/${order._id}`;
  const accountPath = `${orderPath}/account`;
  const paymentPath = `${orderPath}/payment`;
  const initialAccount = await expect(request(waiter, accountPath), 200);
  assert.equal(initialAccount.revision, 0);
  await expect(request(admin, `/products/${product}`, 'PUT', { price: 99 }), 200);
  const line = order.items[0]._id;
  const edit = { revision: initialAccount.revision, items: [{ lineId: line, quantity: 3 }] };
  const edited = await expect(request(waiter, orderPath, 'PATCH', edit), 200);
  assert.equal(edited.totalMinor, 1275);
  await expect(request(waiter, orderPath, 'PATCH', edit), 409, 'ORDER_EDIT_CONFLICT');
  await expect(request(waiter, paymentPath, 'POST', {
    method: 'cash', accountRevision: initialAccount.revision, idempotencyKey: randomUUID()
  }), 409, 'ORDER_ACCOUNT_CHANGED');

  const queue = await expect(request(kitchen, '/orders/kitchen'), 200);
  const queued = queue.orders.find(entry => entry._id === order._id);
  assert.equal(queued.status, 'pendiente');
  assert.equal(queued.items[0]._id, line);
  assert.equal(queued.totalMinor, undefined);
  assert.equal(queued.items[0].unitPriceMinor, undefined);
  const prepare = (session, status) => request(session, `${orderPath}/items/${line}/status`, 'PATCH', { status });
  await expect(prepare(waiter, 'cocinando'), 403, 'FORBIDDEN');
  await expect(prepare(kitchen, 'listo'), 409, 'ORDER_LINE_STATUS_CONFLICT');
  assert.equal((await expect(prepare(kitchen, 'cocinando'), 200)).status, 'cocinando');
  assert.equal((await expect(prepare(kitchen, 'listo'), 200)).status, 'listo');
  const ready = async () => (await expect(request(waiter, '/orders/ready'), 200)).orders;
  assert.ok((await ready()).some(entry => entry._id === order._id));
  const serve = { status: 'servido' };
  await expect(request(kitchen, `${orderPath}/status`, 'PATCH', serve), 403, 'FORBIDDEN');
  assert.equal((await expect(request(waiter, `${orderPath}/status`, 'PATCH', serve), 200)).status, 'servido');
  assert.equal((await ready()).some(entry => entry._id === order._id), false);
  assert.equal((await expect(request(waiter, tablePath), 200)).opening.order, order._id);

  const account = await expect(request(waiter, accountPath), 200);
  assert.equal(account.canRegisterPayment, true);
  assert.equal(account.payment, null);
  assert.equal(account.totalMinor, 1275);
  const payload = { method: 'cash', accountRevision: account.revision, idempotencyKey: randomUUID() };
  await expect(request(oldWaiter, '/auth/logout', 'POST'), 200);
  for (const [path, method, json] of [
    [tablePath], ['/orders/ready'], [accountPath], [`${tablePath}/opening`, 'POST'],
    ['/orders', 'POST', draft], [orderPath, 'PATCH', edit], [`${orderPath}/status`, 'PATCH', serve],
    [`${orderPath}/cancel`, 'PATCH', { expectedStatus: 'servido', reason: 'Prueba de integración' }],
    [paymentPath, 'POST', payload]
  ]) await expect(request(oldWaiter, path, method, json), 401, 'SESSION_INVALID');
  await expect(request(kitchen, paymentPath, 'POST', payload), 403, 'FORBIDDEN');
  await expect(api(paymentPath, { method: 'POST', json: payload, cookie: waiter.cookie }), 403, 'CSRF_INVALID');
  assert.equal((await expect(request(waiter, accountPath), 200)).payment, null);

  const pay = (session, body = payload) => request(session, paymentPath, 'POST', body);
  const payments = await Promise.all([pay(waiter), pay(waiter)]);
  assert.deepEqual(payments.map(result => result.status).sort(), [200, 201]);
  const { payment, sale } = payments.find(result => result.status === 201).data;
  assert.deepEqual(payments.find(result => result.status === 200).data, { payment, sale });
  await expect(pay(admin), 409, 'PAYMENT_KEY_CONFLICT');
  assert.equal(payment.actor, waiter.data.user.id);
  assert.equal(payment.amountMinor, 1275);
  assert.equal(payment.currency, currency);
  assert.equal(sale.payment, payment._id);
  const sales = await expect(request(admin, '/sales'), 200);
  assert.deepEqual(sales.sales.filter(entry => entry.order === order._id), [{ ...sale, method: 'cash' }]);
  const freed = await expect(request(waiter, tablePath), 200);
  assert.equal(freed.status, 'libre');
  assert.equal(freed.opening, undefined);

  // Replaying the payment must not release a later opening of the same table.
  const reopened = await expect(open(waiter), 201);
  assert.notEqual(reopened.opening._id, opening);
  assert.deepEqual(await expect(pay(waiter), 200), { payment, sale });
  assert.equal((await expect(request(waiter, tablePath), 200)).opening._id, reopened.opening._id);
  const { db } = mongoose.connection;
  const id = value => new mongoose.Types.ObjectId(value);
  const persisted = await db.collection('orders').find({ table: id(table) }).toArray();
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].status, 'cerrado');
  assert.equal(String(persisted[0].sale._id), sale._id);
  assert.deepEqual(persisted[0].statusHistory.map(event => event.to), ['cocinando', 'listo', 'servido', 'cerrado']);
  const history = await db.collection('tableopenings').findOne({ _id: id(opening) });
  assert.equal(history.releasedAt.toISOString(), sale.at);
  assert.equal(String(history.order), order._id);
  assert.deepEqual(history.history.map(event => [event.action, String(event.actor)]), [
    ['open', opener.data.user.id], ['assign', waiter.data.user.id], ['order', waiter.data.user.id],
    ['release', waiter.data.user.id]
  ]);
});

test('pagina ventas administrativas y exporta el mismo filtro con límites de Madrid', async (t) => {
  const api = await startApi(t);
  const users = [];
  for (const role of ['admin', 'camarero', 'cocina']) {
    const user = await login(api, `${role}@example.test`);
    assert.equal(user.status, 200);
    users.push(user);
  }
  const [admin, waiter, kitchen] = users;
  for (const path of ['/sales', '/sales/export.csv']) {
    assert.equal((await api(path)).data.code, 'SESSION_INVALID');
    for (const { cookie } of [waiter, kitchen]) {
      const forbidden = await api(path, { cookie });
      assert.equal(forbidden.status, 403);
      assert.equal(forbidden.data.code, 'FORBIDDEN');
    }
  }

  const objectId = () => new mongoose.Types.ObjectId();
  const actor = new mongoose.Types.ObjectId(admin.data.user.id);
  const orderAt = (at, method = 'cash') => {
    const table = objectId();
    const payment = { _id: objectId(), method, idempotencyKey: randomUUID(), at: new Date(at) };
    const sale = { _id: objectId(), table, payment: payment._id, actor, at: payment.at, amountMinor: 1250, currency: 'USD' };
    return { _id: objectId(), table, user: actor, payment, sale, status: 'cerrado' };
  };
  const start = orderAt('2026-03-28T23:00:00.000Z');
  const last = orderAt('2026-03-29T21:59:59.999Z');
  const ties = Array.from({ length: 10 }, () => orderAt('2026-03-29T12:00:00.000Z'));
  const pending = orderAt('2026-03-29T12:00:00.000Z');
  delete pending.sale;
  const autumnStart = orderAt('2026-10-24T22:00:00.000Z', 'card');
  const autumnLast = orderAt('2026-10-25T22:59:59.999Z', 'card');
  const orders = mongoose.connection.db.collection('orders');
  const fixtures = [
    start, last, ...ties, pending, autumnStart, autumnLast,
    orderAt('2026-03-28T22:59:59.999Z'), orderAt('2026-03-29T22:00:00.000Z'),
    orderAt('2026-03-29T12:00:00.000Z', 'card'),
    orderAt('2026-10-24T21:59:59.999Z', 'card'), orderAt('2026-10-25T23:00:00.000Z', 'card'),
  ];
  await orders.insertMany(fixtures);
  t.after(() => orders.deleteMany({ _id: { $in: fixtures.map(order => order._id) } }));

  const get = path => api(path, { cookie: admin.cookie });
  const filter = 'from=2026-03-29&to=2026-03-29&method=cash';
  const first = await get('/sales?' + filter);
  const next = await get('/sales?page=2&' + filter);
  assert.equal(first.status, 200);
  assert.equal(first.data.timeZone, 'Europe/Madrid');
  assert.equal(first.data.page, 1);
  assert.equal(first.data.pageSize, 10);
  assert.equal(first.data.hasNext, true);
  assert.equal(first.data.sales.length, 10);
  assert.equal(next.data.page, 2);
  assert.equal(next.data.hasNext, false);
  const records = [...first.data.sales, ...next.data.sales];
  const expected = [last, ...ties.toReversed(), start].map(order => String(order._id));
  assert.deepEqual(records.map(sale => sale.order), expected);
  assert.deepEqual(Object.keys(records[0]).sort(), [
    '_id', 'actor', 'amountMinor', 'at', 'currency', 'method', 'order', 'payment', 'table',
  ]);
  assert.deepEqual((await get('/sales?' + filter + '&page=3')).data.sales, []);

  const csv = await get('/sales/export.csv?' + filter);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /^text\/csv; charset=utf-8$/i);
  assert.equal(csv.headers.get('content-disposition'), 'attachment; filename="ventas.csv"');
  const lines = csv.data.split('\r\n');
  assert.match(lines.shift(), /^\uFEFF"Venta","Pedido",.*"Fecha UTC".*"Moneda"$/);
  assert.equal(lines.pop(), '');
  assert.deepEqual(lines, records.map(sale => [
    sale._id, sale.order, sale.payment, sale.table, sale.actor, sale.at, sale.method, sale.amountMinor, sale.currency,
  ].map(value => typeof value === 'string' ? '"' + value + '"' : value).join(',')));
  assert.equal((await get('/sales/export.csv?from=2026-03-29&to=2026-03-29')).data.split('\r\n').length, 15);
  assert.equal((await get('/sales/export.csv?to=2025-01-01')).data.split('\r\n').length, 2);
  const autumn = await get('/sales?from=2026-10-25&to=2026-10-25&method=card');
  assert.deepEqual(autumn.data.sales.map(sale => sale.order), [String(autumnLast._id), String(autumnStart._id)]);
  const lowerBound = '/sales?from=2026-03-29&method=cash';
  const lowerRecords = [
    ...(await get(lowerBound)).data.sales,
    ...(await get(lowerBound + '&page=2')).data.sales,
  ];
  assert.deepEqual(lowerRecords.filter(record => record.at < '2026-03-29T22:00:00.000Z')
    .map(record => record.order), expected);
  assert.equal((await get('/sales?to=2026-03-29&method=card')).data.sales.length, 1);

  for (const path of ['/sales', '/sales/export.csv']) {
    for (const invalid of ['from=2026-02-29', 'to=2026-13-01', 'from=2026-04-01&to=2026-03-01',
      'method=wire', 'method=card&method=cash', 'from=2026-03-29T00%3A00', 'from=2026-03-29&from=2026-03-30']) {
      const { status, data } = await get(path + '?' + invalid);
      assert.equal(status, 400);
      assert.equal(data.code, 'INVALID_SALE_QUERY');
    }
  }
  assert.equal((await get('/sales?page=0')).status, 400);
  assert.equal((await get('/sales/export.csv?page=2')).status, 400);
});

test('cancela pedidos con permiso y motivo y sincroniza mesa y apertura en la misma transacción', async (t) => {
  const { db } = mongoose.connection;
  const { setName, isWritablePrimary } = await db.admin().command({ hello: 1 });
  assert.ok(setName && isWritablePrimary);
  const api = await startApi(t);
  const [admin, waiter, kitchen] = await Promise.all(['admin', 'camarero', 'cocina'].map(role =>
    login(api, `${role}@example.test`)));
  const request = (user, path, method = 'GET', json) => api(path, {
    method, json, cookie: user.cookie, csrf: user.data.csrfToken
  });
  const category = await request(admin, '/categories', 'POST', { name: 'Carta sintética cancelación' });
  const product = await request(admin, '/products', 'POST', {
    name: 'Plato sintético cancelación', price: 4.25, category: category.data._id
  });
  assert.equal(product.status, 201);
  const items = [{ product: product.data._id, quantity: 2 }];
  const open = async (number) => {
    const table = await request(admin, '/tables', 'POST', { number, capacity: 4, zone: 'Salón' });
    assert.equal(table.status, 201);
    const created = await request(waiter, '/orders', 'POST', { table: table.data._id, items });
    assert.equal(created.status, 201);
    assert.equal(created.data.order.canCancel, true);
    return { table: table.data._id, order: created.data.order, path: '/orders/' + created.data.order._id };
  };
  const cancel = (user, path, expectedStatus = 'pendiente', reason = '  Motivo sintético  ') =>
    request(user, path + '/cancel', 'PATCH', { reason, expectedStatus });
  const tableState = async (table) => (await request(waiter, '/tables/' + table)).data;
  const orders = db.collection('orders');
  const tables = db.collection('tables');
  const openings = db.collection('tableopenings');
  const { ObjectId } = mongoose.Types;
  const first = await open(9201);
  const queuePath = '/orders/kitchen';
  assert.equal((await api(queuePath)).status, 401);
  assert.equal((await request(waiter, queuePath)).data.code, 'FORBIDDEN');
  const queueFor = async (user) => {
    const response = await request(user, queuePath);
    assert.equal(response.status, 200);
    return response.data.orders.filter(row => row.table?.number === 9201);
  };
  const edited = await request(waiter, first.path, 'PATCH', { revision: 0, notes: 'Sin salsa' });
  assert.equal(edited.status, 200);
  const queue = await queueFor(kitchen);
  assert.equal(queue.length, 1);
  assert.deepEqual(await queueFor(admin), queue);
  assert.deepEqual(Object.keys(queue[0]).sort(), ['_id', 'createdAt', 'items', 'notes', 'status', 'table']);
  assert.deepEqual(Object.keys(queue[0].table).sort(), ['_id', 'number']);
  assert.deepEqual(Object.keys(queue[0].items[0]).sort(), ['_id', 'preparationStatus', 'product', 'productName', 'quantity']);
  assert.equal(queue[0].items[0].productName, first.order.items[0].productName);
  assert.equal(queue[0].notes, 'Sin salsa');
  const original = await orders.findOne({ _id: new ObjectId(first.order._id) });
  const twins = await orders.insertMany([
    { ...original, _id: new ObjectId(), status: 'cocinando' },
    { ...original, _id: new ObjectId(), status: 'pendiente', createdAt: new Date(original.createdAt - 1000) },
    { ...original, _id: new ObjectId(), status: 'listo' },
  ]);
  const expectedQueue = [String(twins.insertedIds[1]), ...[first.order._id, String(twins.insertedIds[0])].sort()];
  assert.deepEqual((await queueFor(kitchen)).map(row => row._id), expectedQueue);
  await orders.deleteMany({ _id: { $in: Object.values(twins.insertedIds) } });
  const body = { reason: 'Motivo sintético', expectedStatus: 'pendiente' };
  const url = first.path + '/cancel';
  assert.equal((await api(url, { method: 'PATCH', json: body })).status, 401);
  assert.equal((await api(url, { method: 'PATCH', json: body, cookie: waiter.cookie })).data.code, 'CSRF_INVALID');
  assert.equal((await cancel(kitchen, first.path)).data.code, 'FORBIDDEN');
  assert.equal((await cancel(waiter, first.path, 'pendiente', '   ')).status, 400);
  assert.equal((await cancel(waiter, first.path, 'pendiente', 'a'.repeat(501))).status, 400);
  assert.equal((await request(waiter, url, 'PATCH', { ...body, total: 0 })).status, 400);
  assert.equal((await request(waiter, url, 'PATCH', { reason: body.reason })).status, 400);
  assert.equal((await cancel(waiter, '/orders/' + new ObjectId())).status, 404);
  assert.equal((await request(waiter, first.path)).data.status, 'pendiente');
  assert.equal((await tableState(first.table)).opening.order, first.order._id);

  const attempts = await Promise.all([cancel(waiter, first.path), cancel(admin, first.path)]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 409]);
  const successful = attempts.findIndex(({ status }) => status === 200);
  const { data: cancelled } = attempts[successful];
  assert.equal(attempts[1 - successful].data.code, 'ORDER_STATUS_CONFLICT');
  assert.equal(cancelled.status, 'cancelado');
  assert.ok(!cancelled.canCancel);
  assert.equal(cancelled.totalMinor, 850);
  assert.equal(cancelled.items[0].productName, first.order.items[0].productName);
  assert.equal(cancelled.opening, first.order.opening);
  assert.equal(cancelled.statusHistory.length, 1);
  const { at, ...history } = cancelled.statusHistory[0];
  const actor = [waiter, admin][successful].data.user.id;
  assert.ok(Date.parse(at) > 0);
  assert.deepEqual(history, { from: 'pendiente', to: 'cancelado', actor, reason: body.reason });
  assert.equal((await cancel(waiter, first.path, 'cancelado')).status, 409);

  const opening = await openings.findOne({ _id: new ObjectId(first.order.opening) });
  assert.equal(opening.order, undefined);
  assert.ok(opening.releasedAt instanceof Date);
  assert.deepEqual(opening.history.map(({ action }) => action), ['open', 'order', 'cancel', 'release']);
  assert.equal(String(opening.history[2].order), first.order._id);
  assert.equal(String(opening.history[2].actor), actor);
  const released = await tableState(first.table);
  assert.equal(released.status, 'libre');
  assert.ok(!released.opening);
  const active = await request(waiter, '/orders?status=active');
  assert.ok(!active.data.orders.some(row => row._id === first.order._id));
  const historical = await request(waiter, '/orders?status=cancelado');
  assert.ok(historical.data.orders.some(row => row._id === first.order._id));
  assert.equal((await request(kitchen, first.path)).status, 404);
  assert.deepEqual(await queueFor(kitchen), []);
  const replacement = await request(waiter, '/orders', 'POST', { table: first.table, items });
  assert.equal(replacement.status, 201);
  assert.deepEqual((await queueFor(kitchen)).map(row => row._id), [replacement.data.order._id]);
  assert.notEqual(replacement.data.order.opening, first.order.opening);

  const second = await open(9202);
  const [cancellation, preparation] = await Promise.all([
    cancel(waiter, second.path),
    request(admin, second.path + '/status', 'PATCH', { status: 'cocinando' })
  ]);
  assert.deepEqual([cancellation.status, preparation.status].sort(), [200, 409]);
  if (preparation.status === 200) {
    assert.equal((await tableState(second.table)).opening.order, second.order._id);
    assert.equal((await cancel(waiter, second.path, 'cocinando')).status, 200);
  }
  assert.equal((await tableState(second.table)).status, 'libre');

  const ready = await open(9206);
  for (const status of ['cocinando', 'listo']) {
    assert.equal((await request(kitchen, ready.path + '/status', 'PATCH', { status })).status, 200);
  }
  assert.equal((await cancel(waiter, ready.path)).data.code, 'ORDER_STATUS_CONFLICT');
  assert.equal((await tableState(ready.table)).opening.order, ready.order._id);
  assert.equal((await cancel(waiter, ready.path, 'listo')).status, 200);
  assert.equal((await tableState(ready.table)).status, 'libre');

  const third = await open(9203);
  const { insertedId: legacy } = await orders.insertOne({
    table: new ObjectId(third.table), user: new ObjectId(actor), items: [], total: 0
  });
  assert.equal((await cancel(waiter, third.path)).status, 200);
  assert.equal((await tableState(third.table)).status, 'ocupada');
  assert.equal((await cancel(waiter, '/orders/' + legacy)).status, 200);
  assert.equal((await tableState(third.table)).status, 'libre');

  const closed = await open(9204);
  await orders.updateOne({ _id: new ObjectId(closed.order._id) }, { $set: { status: 'servido' } });
  assert.equal((await cancel(waiter, closed.path, 'servido')).status, 409);
  assert.equal((await tableState(closed.table)).opening.order, closed.order._id);

  const rollback = await open(9205);
  await db.command({ collMod: 'tables', validator: {
    $or: [{ _id: { $ne: new ObjectId(rollback.table) } }, { status: 'ocupada' }]
  } });
  try {
    assert.equal((await cancel(waiter, rollback.path)).status, 500);
  } finally {
    await db.command({ collMod: 'tables', validator: {} });
  }
  assert.equal((await request(waiter, rollback.path)).data.status, 'pendiente');
  assert.equal((await tableState(rollback.table)).opening.order, rollback.order._id);
  assert.ok(await tables.findOne({ _id: new ObjectId(rollback.table), status: 'ocupada' }));
  assert.equal((await cancel(waiter, rollback.path)).status, 200);
});

test('persiste la configuración y mantiene importes, moneda y fecha local al cerrar pedidos anteriores', async (t) => {
  const { db } = mongoose.connection;
  const { setName, isWritablePrimary } = await db.admin().command({ hello: 1 });
  assert.ok(setName && isWritablePrimary);
  const api = await startApi(t);
  const admin = await login(api, 'admin@example.test');
  const waiter = await login(api, 'camarero@example.test');
  const kitchen = await login(api, 'cocina@example.test');
  const path = '/restaurant-settings';
  const request = (user, path, method = 'GET', json) => api(path, {
    method, json, cookie: user.cookie, csrf: user.data.csrfToken,
  });

  const initial = await request(admin, path);
  assert.equal(initial.status, 200);
  assert.equal(initial.data.configured, false);
  assert.equal(initial.data.settings.currency, 'USD');
  assert.equal(initial.data.settings.timeZone, 'Europe/Madrid');
  assert.ok(initial.data.options.currencies.includes('EUR'));
  assert.ok(initial.data.options.timeZones.includes('Pacific/Auckland'));

  const hours = [{ opens: '18:00', closes: '02:00' }, { opens: '02:00', closes: '14:00' },
    null, null, null, null, null];
  const settings = { name: 'Local sintético', address: 'Calle de prueba', phone: '', currency: 'EUR',
    timeZone: 'Pacific/Auckland', hours };
  assert.equal((await api(path)).status, 401);
  assert.equal((await api(path, { method: 'PUT', json: settings })).status, 401);
  assert.equal((await api(path, { method: 'PUT', json: settings, cookie: admin.cookie })).data.code, 'CSRF_INVALID');
  for (const user of [waiter, kitchen]) {
    assert.equal((await request(user, path)).data.code, 'FORBIDDEN');
    assert.equal((await request(user, path, 'PUT', settings)).data.code, 'FORBIDDEN');
  }
  for (const changes of [
    { name: '   ' }, { currency: 'JPY' }, { timeZone: '+04:00' }, { hours: [] }, { updatedBy: waiter.data.user.id },
    { hours: [{ opens: '24:00', closes: '12:00' }, ...hours.slice(1)] },
    { hours: [{ opens: '18:00', closes: '18:00' }, ...hours.slice(1)] },
    { hours: [hours[0], { opens: '01:59', closes: '14:00' }, ...hours.slice(2)] },
    { hours: [{ opens: '01:00', closes: '03:00' }, ...hours.slice(1, -1), { opens: '22:00', closes: '02:00' }] },
  ]) {
    const invalid = await request(admin, path, 'PUT', { ...settings, ...changes });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.data.code, 'INVALID_RESTAURANT_SETTINGS');
  }
  assert.equal((await request(admin, path)).data.configured, false);

  const category = await request(admin, '/categories', 'POST', { name: 'Carta sintética configuración' });
  const product = await request(admin, '/products', 'POST', {
    name: 'Plato sintético configuración', price: 4.25, category: category.data._id,
  });
  const table = await request(admin, '/tables', 'POST', { number: 9330, capacity: 4 });
  assert.equal(table.status, 201);
  const orderPayload = { table: table.data._id, items: [{ product: product.data._id, quantity: 2 }] };
  const make = expectedCurrency => request(waiter, '/orders', 'POST', { ...orderPayload, expectedCurrency });
  const close = order => request(waiter, '/orders/' + order._id + '/payment', 'POST',
    { method: 'cash', accountRevision: 0, idempotencyKey: randomUUID() });
  const old = await make('USD');
  assert.equal(old.status, 201, old.data.message);
  assert.equal(old.data.order.currency, 'USD');

  const saved = await request(admin, path, 'PUT', settings);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.data, { configured: true, settings });
  const persisted = await db.collection('restaurantsettings').findOne({ _id: 'restaurant' });
  assert.equal(String(persisted.updatedBy), admin.data.user.id);
  assert.deepEqual(persisted.hours, hours);
  const secondApi = await startApi(t);
  const afterRestart = await secondApi(path, { cookie: admin.cookie });
  assert.deepEqual(afterRestart.data.settings, settings);
  const operation = await request(waiter, path + '/operation');
  assert.deepEqual(operation.data, {
    configured: true, name: settings.name, timeZone: settings.timeZone, hours, currency: 'EUR',
  });
  assert.equal((await request(kitchen, path + '/operation')).data.currency, undefined);
  assert.equal((await api(path + '/operation')).status, 401);
  const account = await request(waiter, '/orders/' + old.data.order._id + '/account');
  assert.equal(account.data.currency, 'USD');
  assert.equal(account.data.totalMinor, 850);

  const first = await close(old.data.order);
  assert.equal(first.status, 201);
  assert.equal(first.data.sale.timeZone, 'Europe/Madrid');
  assert.equal(first.data.sale.currency, 'USD');
  assert.equal((await make('USD')).data.code, 'ORDER_CURRENCY_CHANGED');
  const next = await make('EUR');
  assert.equal(next.status, 201);
  assert.equal(next.data.order.timeZone, settings.timeZone);
  const second = await close(next.data.order);
  assert.equal(second.status, 201);
  for (const sale of [first.data.sale, second.data.sale]) {
    assert.equal(sale.amountMinor, 850);
    const date = new Intl.DateTimeFormat('en-CA', {
      timeZone: sale.timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    });
    assert.equal(sale.localDate, date.format(new Date(sale.at)));
    const local = '/sales?from=' + sale.localDate + '&to=' + sale.localDate;
    assert.ok((await request(admin, local)).data.sales.some(record => record._id === sale._id));
  }
  assert.equal(second.data.sale.currency, 'EUR');
  assert.equal(second.data.sale.timeZone, settings.timeZone);
  const changedAgain = await request(admin, path, 'PUT', { ...settings, currency: 'GBP', timeZone: 'UTC' });
  assert.equal(changedAgain.status, 200);
  const history = (await request(admin, '/sales')).data.sales;
  for (const { sale, payment } of [first.data, second.data]) {
    assert.deepEqual(history.find(record => record._id === sale._id), { ...sale, method: 'cash' });
    assert.equal(payment.currency, sale.currency);
  }
  const csv = (await request(admin, '/sales/export.csv')).data;
  assert.match(csv, /850,"USD"/);
  assert.match(csv, /850,"EUR"/);
  const lastDate = [first.data.sale.localDate, second.data.sale.localDate].sort().at(-1);
  const indicators = await readIndicators(new Date(lastDate + 'T12:00:00Z'));
  const dayTotals = indicators.sales.series.flatMap(day => day.totals);
  for (const code of ['USD', 'EUR']) {
    assert.ok(dayTotals.some(row => row?.currency === code && BigInt(row.amountMinor) >= 850n));
  }
});
