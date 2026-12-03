import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import Category from '../src/models/category.js';
import Order from '../src/models/order.js';
import Product from '../src/models/product.js';
import Table from '../src/models/table.js';
import User from '../src/models/User.js';
import { ensureModelIndexes } from '../src/models/indexes.js';
import { migrationHistory } from '../src/models/migrationHistory.js';

const database = 'restaurant_manager_models_test_' + randomUUID().replaceAll('-', '');
const { ObjectId } = mongoose.Types;
const root = fileURLToPath(new URL('../', import.meta.url));
const mongoUri = `mongodb://127.0.0.1:27127/${database}?directConnection=true`;
let db;

before(async () => {
  await mongoose.connect(mongoUri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 3000 });
  db = mongoose.connection.db;
});

after(async () => {
  try {
    await db?.dropDatabase();
  } finally {
    await mongoose.disconnect();
  }
});

function cli(expectedExit, ...args) {
  const child = spawnSync(process.execPath, ['src/migrations/models.cli.js', '--db', database, ...args], {
    cwd: root, encoding: 'utf8', timeout: 10_000, windowsHide: true
  });
  assert.equal(child.status, expectedExit, 'Código de salida de la migración');
  assert.equal(child.stderr, '');
  return JSON.parse(child.stdout);
}

test('diagnostica, resuelve duplicados explícitamente, conserva relaciones y admite reejecución', async () => {
  const category = new ObjectId();
  const duplicateCategory = new ObjectId();
  const product = new ObjectId();
  const user = new ObjectId();
  const duplicateUser = new ObjectId();
  const table = new ObjectId();
  const duplicateTable = new ObjectId();
  const order = ObjectId.createFromTime(1_700_000_000);
  const historic = new ObjectId();
  const itemId = new ObjectId();
  const createdAt = new Date('2023-01-15T12:00:00.000Z');
  const updatedAt = new Date('2023-01-16T12:00:00.000Z');
  const originalHash = randomUUID();
  const sessionId = randomUUID();
  await db.collection('categories').insertMany([{ _id: category, name: '  Entrantes ' }, { _id: duplicateCategory, name: 'entrantes' }]);
  await db.collection('products').insertOne({ _id: product, name: ' Sopa ', price: 2.5, category: String(category), createdAt, updatedAt });
  await db.collection('users').insertMany([
    { _id: user, email: '  Cuenta@Example.Test ', password: originalHash, role: 'camarero' },
    { _id: duplicateUser, email: 'cuenta@example.test', role: 'cocina' }
  ]);
  await db.collection('users').createIndex({ email: 1 });
  await db.collection('tables').insertMany([{ _id: table, number: 3, status: 'ocupada' }, { _id: duplicateTable, number: 3, status: 'libre' }]);
  await db.collection('orders').insertMany([
    { _id: order, status: 'en cocina', user: String(user), table: String(table), total: 5, items: [{ _id: itemId, product: String(product), quantity: 2 }] },
    { _id: historic, status: 'cancelado', user, total: 1, items: [{ product: new ObjectId(), quantity: 1 }] }
  ]);
  await db.collection('sessions').insertOne({ _id: sessionId, userId: user, csrfToken: randomUUID(), expiresAt: new Date(Date.now() + 600_000) });

  const diagnosis = cli(2);
  assert.equal(diagnosis.writes, 0);
  assert.ok(diagnosis.indexIssues.some(({ collection, key }) =>
    collection === 'tableopenings' && key['history.table'] === 1));
  assert.ok(diagnosis.indexIssues.some(({ collection, key }) =>
    collection === 'orders' && key.table === 1 && key.status === 1));
  assert.ok(diagnosis.indexIssues.some(({ collection, key }) =>
    collection === 'orders' && key.createdAt === -1 && key._id === -1));
  assert.ok(diagnosis.indexIssues.some(({ collection, key }) =>
    collection === 'orders' && key['sale.at'] === -1 && key._id === -1));
  assert.ok(diagnosis.indexIssues.some(({ collection, key }) =>
    collection === 'orders' && key['sale.localDate'] === 1));
  assert.ok(diagnosis.indexIssues.some(({ collection, key }) =>
    collection === 'orders' && key.createdLocalDate === 1));
  for (const collection of ['categories', 'tables', 'users']) {
    assert.equal(diagnosis.identities[collection].duplicates[0].length, 2);
  }
  const output = JSON.stringify(diagnosis);
  assert.ok(![originalHash, sessionId, 'cuenta@example.test', 'entrantes'].some((value) => output.includes(value)));
  assert.equal((await db.collection('orders').findOne({ _id: order })).status, 'en cocina');
  await assert.rejects(ensureModelIndexes(mongoose.connection), /índices de Table/);

  const unresolved = cli(2, '--apply');
  assert.ok(unresolved.writes > 0);
  assert.equal((await db.collection('users').findOne({ _id: user })).email, '  Cuenta@Example.Test ');
  assert.equal(await db.collection('tables').countDocuments(), 2);

  const directory = await mkdtemp(join(tmpdir(), 'restaurant-models-'));
  try {
    const plan = join(directory, 'plan.json');
    await writeFile(plan, JSON.stringify([
      { collection: 'categories', id: String(duplicateCategory), from: 'entrantes', to: 'entrantes fríos' },
      { collection: 'tables', id: String(duplicateTable), from: 999, to: 4 }
    ]));
    const invalid = spawnSync(process.execPath, ['src/migrations/models.cli.js', '--db', database, '--apply', '--plan', plan], {
      cwd: root, encoding: 'utf8', timeout: 10_000, windowsHide: true
    });
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, '');
    assert.equal((await db.collection('categories').findOne({ _id: duplicateCategory })).name, 'entrantes');

    await writeFile(plan, JSON.stringify([
      { collection: 'categories', id: String(duplicateCategory), from: 'entrantes', to: 'entrantes fríos' },
      { collection: 'tables', id: String(duplicateTable), from: 3, to: 4 },
      { collection: 'users', id: String(duplicateUser), from: 'cuenta@example.test', to: 'otra-cuenta@example.test' }
    ]));
    const applied = cli(0, '--apply', '--plan', plan);
    assert.deepEqual(applied.indexIssues, []);
    assert.equal(applied.writes, 5);
    assert.equal(applied.warnings.orders['table:unresolved'], 1);
    assert.equal(applied.warnings.orders['items.*.product:unresolved'], 1);
    assert.equal(applied.warnings.orders['status:historicalOrUnknown'], 1);
    assert.equal(cli(0, '--apply', '--plan', plan).writes, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }

  const orders = await Order.find().sort({ createdAt: -1 }).populate('user table items.product');
  assert.equal(orders.length, 2);
  assert.ok(orders[0]._id.equals(historic));
  assert.equal(orders[0].status, 'cancelado');
  assert.equal(orders[0].items[0].product, null);
  const migrated = orders[1];
  assert.equal(migrated.user.email, 'cuenta@example.test');
  assert.equal(migrated.table.number, 3);
  assert.equal(migrated.items[0].product.name, 'Sopa');
  assert.ok(migrated.items[0]._id.equals(itemId));
  assert.equal(migrated.items[0].quantity, 2);
  assert.equal(migrated.total, 5);
  assert.equal(migrated.status, 'cocinando');
  assert.deepEqual(migrated.createdAt, order.getTimestamp());
  assert.deepEqual(migrated.updatedAt, migrated.createdAt);
  assert.ok(!JSON.stringify(migrated).includes(migrationHistory));
  assert.deepEqual((await db.collection('orders').findOne({ _id: order }))[migrationHistory], [{ status: 'en cocina' }]);

  const listedProduct = await Product.findById(product).populate('category', 'name');
  assert.equal(listedProduct.category.name, 'entrantes');
  assert.equal(listedProduct.isAvailable, true);
  assert.deepEqual(listedProduct.createdAt, createdAt);
  assert.deepEqual(listedProduct.updatedAt, updatedAt);
  assert.deepEqual((await Table.find().sort({ number: 1 })).map(({ number }) => number), [3, 4]);
  assert.ok((await db.collection('users').findOne({ _id: user })).password === originalHash);
  assert.equal(await db.collection('users').countDocuments(), 2);
  assert.equal((await db.collection('users').indexes()).find(({ name }) => name === 'email_1').unique, true);
  await assert.rejects(Category.create({ name: ' ENTRANTES ' }), { code: 11000 });
  await assert.rejects(Product.create({ name: ' Sopa ', category, price: 1 }), { code: 11000 });
  await assert.rejects(Table.create({ number: 3, capacity: 2 }), { code: 11000 });
  await assert.rejects(User.collection.insertOne({ email: 'cuenta@example.test' }), { code: 11000 });
  await assert.rejects(new User({ email: 'sin-arroba', password: randomUUID() }).validate(), { name: 'ValidationError' });
  await assert.rejects(Table.create({ number: Infinity, capacity: 2 }), { name: 'ValidationError' });
  await assert.rejects(Product.create({ name: 'Otro plato', category, price: Infinity }), { name: 'ValidationError' });
  await assert.rejects(Order.create({ user, table, items: [{ product, quantity: 2 }], total: Infinity }), { name: 'ValidationError' });
  const queryPlan = await Order.find().sort({ createdAt: -1 }).hint({ createdAt: -1 }).explain();
  assert.ok(JSON.stringify(queryPlan.queryPlanner.winningPlan).includes('createdAt_-1'));
});
