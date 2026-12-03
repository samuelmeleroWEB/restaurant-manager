import Category from './category.js';
import Order from './order.js';
import Product from './product.js';
import Session from './Session.js';
import Table from './table.js';
import TableOpening from './tableOpening.js';
import User from './User.js';

export const models = [Category, Order, Product, Session, Table, TableOpening, User];

const matchesIndexShape = (entry, key, options) => JSON.stringify(entry.key) === JSON.stringify(key) &&
  entry.expireAfterSeconds === options.expireAfterSeconds &&
  !entry.sparse && !entry.partialFilterExpression && !entry.collation && !entry.hidden;
const matchesIndex = (entry, key, options) => matchesIndexShape(entry, key, options) &&
  Boolean(entry.unique) === Boolean(options.unique);

async function readIndexes(collection) {
  try {
    return await collection.indexes();
  } catch (error) {
    if (error.code === 26) return [];
    throw error;
  }
}

export async function inspectModelIndexes(connection) {
  const issues = [];
  for (const model of models) {
    const collection = connection.db.collection(model.collection.name);
    const indexes = await readIndexes(collection);
    for (const [key, options] of model.schema.indexes()) {
      if (!indexes.some((entry) => matchesIndex(entry, key, options))) {
        issues.push({ collection: collection.collectionName, key });
      }
    }
  }
  return issues;
}

export async function ensureModelIndexes(connection, { convertUnique = false } = {}) {
  for (const model of models) {
    try {
      const collection = connection.db.collection(model.collection.name);
      const indexes = await readIndexes(collection);
      for (const [key, options] of model.schema.indexes()) {
        if (indexes.some((entry) => matchesIndex(entry, key, options))) continue;
        const legacy = convertUnique && options.unique &&
          indexes.find((entry) => !entry.unique && matchesIndexShape(entry, key, options));
        if (legacy) {
          const collMod = collection.collectionName;
          const name = legacy.name;
          if (!legacy.prepareUnique) {
            await connection.db.command({ collMod, index: { name, prepareUnique: true } });
          }
          await connection.db.command({ collMod, index: { name, unique: true } });
        } else {
          await collection.createIndex(key, options);
        }
      }
    } catch {
      throw new Error(`No se pudieron verificar los índices de ${model.modelName}. Revisa el diagnóstico de migrate:models.`);
    }
  }
  if ((await inspectModelIndexes(connection)).length) throw new Error('Hay índices de modelos incompatibles');
}
