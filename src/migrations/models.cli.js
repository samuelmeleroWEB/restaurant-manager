import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import mongoose from 'mongoose';
import { migrateModels } from './models.js';

const localDatabase = /^restaurant_manager_(?:dev|models_test_[a-f0-9]{32})$/;

try {
  const { values } = parseArgs({
    options: {
      apply: { type: 'boolean' },
      db: { type: 'string', default: 'restaurant_manager_dev' },
      plan: { type: 'string' }
    }
  });
  if (!localDatabase.test(values.db) || (values.plan !== undefined && !values.apply)) {
    throw new Error('Argumentos no válidos');
  }
  const plan = values.plan === undefined ? [] : JSON.parse(await readFile(values.plan, 'utf8'));
  await mongoose.connect(`mongodb://127.0.0.1:27127/${values.db}?directConnection=true`, {
    autoIndex: false,
    autoCreate: false,
    serverSelectionTimeoutMS: 3000
  });
  const result = await migrateModels(mongoose.connection, { apply: values.apply, plan });
  console.log(JSON.stringify(result, null, 2));
  if (result.unresolvedIdentities) process.exitCode = 2;
} catch {
  console.error('Falló migrate:models. Revisa los argumentos, el plan y la disponibilidad de MongoDB local. Ejecuta el diagnóstico para comprobar los índices.');
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
