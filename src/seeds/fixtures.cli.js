import mongoose from 'mongoose';
import { roles } from '../constants/permissions.js';
import { ensureModelIndexes } from '../models/indexes.js';
import { isNewPassword } from '../utils/auth.js';
import { seedFixtures } from './fixtures.js';

const host = '127.0.0.1:27127';
const replicaSet = 'restaurant-manager-dev';
const devDatabase = 'restaurant_manager_dev';
const devUri = `mongodb://${host}/${devDatabase}`;
const { NODE_ENV, MONGOURI = devUri } = process.env;
const allowedUri = /^mongodb:\/\/127\.0\.0\.1:27127\/(restaurant_manager_(?:dev|seed_test_[a-f0-9]{32}))(?:\?directConnection=true(?:&replicaSet=restaurant-manager-dev)?)?$/;
const database = allowedUri.exec(MONGOURI)?.[1];
const allowedDatabase = MONGOURI === MONGOURI.trim() && database &&
    ((NODE_ENV === 'development' && database === devDatabase) ||
     (NODE_ENV === 'test' && database !== devDatabase));

const passwords = Object.fromEntries(roles.map(role => {
    const key = `FIXTURE_PASSWORD_${role.toUpperCase()}`;
    const password = process.env[key];
    delete process.env[key];
    return [role, password];
}));

let failure = 'Usa NODE_ENV=development con restaurant_manager_dev o NODE_ENV=test con una base seed_test aislada, en MongoDB local.';
try {
    if (!allowedDatabase) throw new Error();
    failure = 'Inyecta las tres contraseñas de fixtures (12 caracteres como mínimo y 72 bytes como máximo).';
    if (!Object.values(passwords).every(isNewPassword)) throw new Error();

    failure = 'El sembrado requiere el primario del replica set local restaurant-manager-dev.';
    await mongoose.connect(`mongodb://${host}/${database}?directConnection=true&replicaSet=${replicaSet}`, {
        autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 3000,
    });
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    if (hello.setName !== replicaSet || hello.isWritablePrimary !== true ||
        !hello.logicalSessionTimeoutMinutes || hello.hosts?.length !== 1 || hello.hosts[0] !== host ||
        hello.passives?.length || hello.arbiters?.length) throw new Error();

    failure = 'No se pudieron comprobar los índices. Revisa el diagnóstico de migrate:models.';
    await ensureModelIndexes(mongoose.connection);
    failure = 'El sembrado no se pudo completar. Comprueba la conexión y si los identificadores sintéticos ya están en uso.';
    const created = await seedFixtures(mongoose.connection, passwords);
    console.log(created ? 'Fixtures sintéticos creados.' : 'Fixtures sintéticos ya aplicados.');
} catch {
    console.error(failure);
    process.exitCode = 1;
} finally {
    await mongoose.disconnect();
}
