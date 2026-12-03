import mongoose from 'mongoose';
import { CANCELLED_ORDER_STATUS, ORDER_STATUS } from '../constants/orderStatus.js';
import { roles } from '../constants/permissions.js';
import { normalizeEmail } from '../utils/auth.js';
import { ensureModelIndexes, inspectModelIndexes, models } from '../models/indexes.js';
import { migrationHistory } from '../models/migrationHistory.js';

const { ObjectId } = mongoose.Types;
const trimName = (value) => typeof value === 'string' ? value.trim() || null : null;
const tableNumber = (value) => {
  const number = typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())
    ? Number(value.trim())
    : value;
  return Number.isFinite(number) && number >= 1 ? number : null;
};
const identities = {
  categories: { field: 'name', normalize: (value) => trimName(value)?.toLowerCase() ?? null },
  products: { field: 'name', normalize: trimName },
  tables: { field: 'number', normalize: tableNumber },
  users: { field: 'email', normalize: normalizeEmail }
};
const legacyOrderStatuses = new Map([
  ['en cocina', 'cocinando'],
  ['en preparacion', 'cocinando']
]);

const asObjectId = (value) => value instanceof ObjectId
  ? value
  : typeof value === 'string' && /^[a-f\d]{24}$/i.test(value) ? new ObjectId(value) : null;
const validDate = (value) => value instanceof Date && Number.isFinite(value.getTime());
const identify = (id) => id instanceof ObjectId ? id.toHexString() : '[id no ObjectId]';

async function repair(collection, id, changes, keepOriginal = []) {
  const filter = { _id: id };
  const set = {};
  const previous = {};
  for (const [path, before, after] of changes) {
    filter[path] = before === undefined ? { $exists: false } : { $exists: true, $eq: before };
    set[path] = after;
    if (keepOriginal.includes(path) && before !== undefined) previous[path] = before;
  }
  const update = { $set: set };
  if (Object.keys(previous).length) update.$push = { [migrationHistory]: previous };
  if ((await collection.updateOne(filter, update)).matchedCount !== 1) {
    throw new Error('Los datos cambiaron durante la migración');
  }
}

async function readIdentities(db, name, field) {
  const rows = await db.collection(name).find({}, { projection: { [field]: 1 } }).toArray();
  return rows.sort((a, b) => identify(a._id).localeCompare(identify(b._id)));
}

async function resolveIdentities(db, plan) {
  if (!Array.isArray(plan)) throw new Error('Plan no válido');
  const pending = [];
  const usedIds = new Set();
  const usedTargets = new Map();
  const snapshots = new Map();
  for (const entry of plan) {
    const { collection: name, id, from, to } = entry ?? {};
    if (!Object.hasOwn(identities, name) || typeof id !== 'string' || !asObjectId(id) ||
        (from !== null && typeof from !== 'string' && !Number.isFinite(from))) {
      throw new Error('Entrada de resolución no válida');
    }
    const { field, normalize } = identities[name];
    const destination = normalize(to);
    if (destination === null || destination !== to) throw new Error('Destino no canónico');
    const recordKey = name + '/' + asObjectId(id).toHexString();
    if (usedIds.has(recordKey)) throw new Error('Registro repetido en el plan');
    usedIds.add(recordKey);
    if (!usedTargets.has(name)) usedTargets.set(name, new Set());
    if (usedTargets.get(name).has(destination)) throw new Error('Destino repetido en el plan');
    usedTargets.get(name).add(destination);

    if (!snapshots.has(name)) snapshots.set(name, await readIdentities(db, name, field));
    const rows = snapshots.get(name);
    const row = rows.find(({ _id }) => identify(_id) === asObjectId(id).toHexString());
    if (!row || ((row[field] ?? null) !== from && row[field] !== destination)) {
      throw new Error('El origen no coincide con el plan');
    }
    if (rows.some((other) => other !== row && normalize(other[field]) === destination)) {
      throw new Error('El destino ya está ocupado');
    }
    if (row[field] !== destination) pending.push([db.collection(name), row._id, [[field, row[field], destination]], [field]]);
  }
  for (const change of pending) await repair(...change);
  return pending.length;
}

async function checkIdentities(db, apply, result) {
  for (const [name, { field, normalize }] of Object.entries(identities)) {
    const keys = new Map();
    const invalid = [];
    for (const row of await readIdentities(db, name, field)) {
      const key = normalize(row[field]);
      if (key === null) {
        invalid.push(identify(row._id));
        continue;
      }
      if (!keys.has(key)) keys.set(key, []);
      keys.get(key).push(row);
    }
    const duplicates = [];
    let normalizations = 0;
    for (const [value, rows] of keys) {
      if (rows.length > 1) {
        duplicates.push(rows.map(({ _id }) => identify(_id)));
        continue;
      }
      const [row] = rows;
      if (row[field] === value) continue;
      normalizations++;
      if (apply) {
        await repair(db.collection(name), row._id, [[field, row[field], value]], [field]);
        result.writes++;
      }
    }
    result.identities[name] = { invalid, duplicates, normalizations };
  }
}

const legacyFields = {
  categories: [],
  orders: ['user', 'table', 'items.product', 'items.quantity', 'status', 'total'],
  products: ['category', 'isAvailable', 'price'],
  sessions: ['userId', 'expiresAt'],
  tableopenings: [],
  tables: ['status'],
  users: ['role']
};

async function checkLegacyFields(db, name, apply, result) {
  const timestamps = name !== 'sessions' ? ['createdAt', 'updatedAt'] : [];
  const projection = Object.fromEntries([...timestamps, ...legacyFields[name]].map((field) => [field, 1]));
  const collection = db.collection(name);
  const warn = (issue) => {
    const warnings = result.warnings[name] ??= {};
    warnings[issue] = (warnings[issue] ?? 0) + 1;
  };

  for await (const row of collection.find({}, { projection })) {
    const changes = [];
    const reference = async (path, value, target) => {
      const id = asObjectId(value);
      if (!id || !await db.collection(target).findOne({ _id: id }, { projection: { _id: 1 } })) {
        warn(path.replace(/\.\d+\./, '.*.') + ':unresolved');
      } else if (typeof value === 'string') {
        if (name === 'sessions') warn(path + ':legacyType');
        else changes.push([path, value, id]);
      }
    };

    if (timestamps.length) {
      const createdAt = validDate(row.createdAt) ? row.createdAt : asObjectId(row._id)?.getTimestamp();
      for (const field of timestamps) {
        if (row[field] == null && createdAt) changes.push([field, row[field], createdAt]);
        else if (!validDate(row[field])) warn(field + ':unresolved');
      }
    }

    switch (name) {
      case 'orders': {
        await reference('user', row.user, 'users');
        await reference('table', row.table, 'tables');
        if (Array.isArray(row.items) && row.items.length) {
          for (const [i, item] of row.items.entries()) {
            await reference(`items.${i}.product`, item?.product, 'products');
            if (!Number.isSafeInteger(item?.quantity) || item.quantity < 1) warn('items.*.quantity:unresolved');
          }
        } else warn('items:unresolved');
        if (!Number.isFinite(row.total) || row.total < 0) warn('total:unresolved');
        if (row.status === undefined) changes.push(['status', undefined, 'pendiente']);
        else if (legacyOrderStatuses.has(row.status)) {
          changes.push(['status', row.status, legacyOrderStatuses.get(row.status)]);
        } else if (!ORDER_STATUS.includes(row.status) ||
          (row.status === CANCELLED_ORDER_STATUS && !(Array.isArray(row.statusHistory) &&
            row.statusHistory.some(event => event?.to === CANCELLED_ORDER_STATUS && event.reason)))) {
          warn('status:historicalOrUnknown');
        }
        break;
      }
      case 'products':
        await reference('category', row.category, 'categories');
        if (!Number.isFinite(row.price) || row.price < 0) warn('price:unresolved');
        if (row.isAvailable === undefined) changes.push(['isAvailable', undefined, true]);
        break;
      case 'users':
        if (!roles.includes(row.role)) warn('role:unresolved');
        break;
      case 'tables':
        if (!['libre', 'ocupada'].includes(row.status)) warn('status:unresolved');
        break;
      case 'sessions':
        await reference('userId', row.userId, 'users');
        if (!validDate(row.expiresAt)) warn('expiresAt:unresolved');
        break;
    }
    if (changes.length) {
      result.compatibilityChanges++;
      if (apply) {
        await repair(collection, row._id, changes, timestamps.concat('status'));
        result.writes++;
      }
    }
  }
}

export async function migrateModels(connection, { apply = false, plan = [] } = {}) {
  const { db } = connection;
  const result = { writes: 0, identities: {}, compatibilityChanges: 0, warnings: {}, unresolvedIdentities: false };
  if (apply) result.writes += await resolveIdentities(db, plan);
  await checkIdentities(db, apply, result);
  for (const model of models) await checkLegacyFields(db, model.collection.name, apply, result);
  result.unresolvedIdentities = Object.values(result.identities).some(({ invalid, duplicates }) => invalid.length || duplicates.length);
  if (apply && !result.unresolvedIdentities) await ensureModelIndexes(connection, { convertUnique: true });
  result.indexIssues = await inspectModelIndexes(connection);
  return result;
}
