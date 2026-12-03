export const migrationHistory = '_modelMigration006';

export function hideMigrationHistory(schema) {
  // The native migration writes this field. Keeping it outside the schema
  // also keeps it out of ordinary Mongoose writes.
  schema.set('toJSON', {
    transform(_document, result) {
      delete result[migrationHistory];
      return result;
    }
  });
}
