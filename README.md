# Restaurant Manager · API

API de Restaurant Manager con Node.js, Express y MongoDB. Gestiona el servicio desde la apertura de mesa y la toma de comanda hasta la preparación en cocina, el servicio y el cobro.

- Sesiones con cookies y protección CSRF. Permisos para administración, sala y cocina.
- Catálogo, categorías, mesas, empleados y configuración operativa.
- Preparación por línea, cuenta interna, cobro idempotente, historial de ventas y exportación CSV.

## Desarrollo local

Usa Node.js 24 y un replica set local de MongoDB con datos sintéticos. Instala las dependencias con `npm ci`. Usa [`.env.example`](.env.example) como plantilla para `.env` y configura un secreto de sesión privado. Ejecuta `npm start` y comprueba `GET http://127.0.0.1:4000/ping`. Las rutas de la aplicación usan el prefijo `/api`.

Con MongoDB de desarrollo en marcha, ejecuta `npm test -- --test-concurrency=1` para comprobar la API, los modelos y los datos de prueba en bases temporales.

- [Permisos y contratos de la API](PERMISSIONS.md)
- [Modelos y migraciones](MODELS.md)
- [Interfaz web y demo Maison Granate](https://github.com/samuelmeleroWEB/FrontRestaurant)
