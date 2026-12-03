export function jsonBodyError(error, _req, res, _next) {
  const status = [400, 413, 415].includes(error.status) ? error.status : 500;
  const message = status === 500 ? 'No se pudo procesar la solicitud' : 'Cuerpo de la solicitud no válido';
  return res.set('Cache-Control', 'no-store').status(status).json({ message });
}
