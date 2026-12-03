// Las referencias anteriores a la migración pueden estar guardadas como texto.
export const referenceId = (id) => ({ $in: [id, new RegExp(`^${id}$`, 'i')] });
