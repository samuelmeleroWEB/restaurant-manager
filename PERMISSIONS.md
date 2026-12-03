# Permisos por rol

La matriz se aplica a las operaciones existentes bajo `/api`. El servidor carga el rol actual del usuario de MongoDB en cada solicitud autenticada. El inicio de sesión y `GET /api/auth/verify` devuelven `user.permissions` y `user.orderTransitions` para controlar vistas, navegación y acciones.

| Operación | Admin | Camarero | Cocina |
| --- | --- | --- | --- |
| Consultar productos y categorías del catálogo interno (vista `/menu`) | Sí | Sí | — |
| Crear, editar y eliminar productos, categorías y mesas | Sí | — | — |
| Consultar mesas | Sí | Sí | — |
| Abrir, asignar, trasladar y liberar aperturas vacías. Consultar camareros para asignación | Sí | Sí | — |
| Consultar pedidos y su detalle (vista `/`) | Sí | Sí | Pedidos activos con datos de preparación |
| Consultar importes y cuenta interna. Registrar el cobro | Sí | Sí | — |
| Consultar el historial de ventas y exportar CSV (vista `/ventas`) | Sí | — | — |
| Consultar indicadores del restaurante (vista `/`) | Sí | — | — |
| Consultar la configuración operativa | Sí | Sí | Sí |
| Consultar y modificar la configuración completa. Administrar empleados | Sí | — | — |
| Verificar o cerrar la sesión. Cambiar las preferencias y contraseña propias | Sí | Sí | Sí |
| Crear pedidos | Sí | Sí | — |
| Editar líneas y observaciones de pedidos pendientes | Sí | Sí | — |
| Cancelar pedidos pendientes, en preparación o listos | Sí | Sí | — |
| Consultar la cola de cocina. Pasar de pendiente a cocinando y de cocinando a listo por pedido o línea | Sí | — | Sí |
| Consultar los pedidos listos. Pasar de listo a servido y mantener la ocupación | Sí | Sí | — |

Los permisos residen en `src/constants/permissions.js` y las transiciones en `src/constants/orderStatus.js`. La sesión se comprueba antes del permiso. Las escrituras con sesión válida requieren el encabezado `X-CSRF-Token`. La API responde con `401 SESSION_INVALID` si falta una sesión válida, `403 CSRF_INVALID` si falla la protección CSRF y `403 FORBIDDEN` si el permiso es insuficiente. Una transición autorizada devuelve `404` si el pedido no está en el ámbito de consulta del usuario y `409 ORDER_STATUS_CONFLICT` si el pedido está visible pero su estado no admite la transición.

`GET /ping` y `POST /api/auth/login` son públicos. Las rutas de autenticación limitan solicitudes y validan el cuerpo. Los demás grupos operativos analizan JSON antes de sus routers y devuelven un `message` genérico si el cuerpo es ilegible, demasiado grande o usa una codificación no admitida. Un cuerpo aceptado pasa por la verificación de sesión y por el permiso de la operación antes de invocar el controlador.

`GET /api/indicators` requiere `sales:read`. Devuelve `date` (AAAA-MM-DD) y `timeZone` (Europe/Madrid). El día abarca desde la medianoche local inclusive hasta la siguiente medianoche exclusiva.

- `sales` incluye `count`, `amountMinor` (cadena de dígitos en céntimos) y `currency`. Se cuentan los pedidos cerrados con venta registrada en la moneda operativa cuya fecha de cierre cae en el día.
- `orders` incluye `count` de pedidos creados en el día con estado actual distinto de `cancelado`, incluidos los pedidos legados sin estado. `cancelled` cuenta los pedidos creados ese día con estado `cancelado`.
- `occupancy` incluye `occupied` con las mesas en estado `ocupada` y `total` con todas las mesas registradas al consultar.

Los conjuntos sin registros devuelven cero. Los fallos de consulta devuelven `500 INDICATORS_UNAVAILABLE`.

Cada transición registra el estado anterior y el nuevo, el usuario autenticado y la hora del servidor en `statusHistory`. El historial se incluye en las respuestas de pedidos de admin y camarero y empieza con la primera transición registrada.

`PATCH /api/orders/:id/cancel` requiere `orders:cancel` y recibe `{ expectedStatus, reason }`. El motivo se registra en el historial del pedido. Si el estado cambió o el pedido está cerrado, devuelve `409 ORDER_STATUS_CONFLICT`. La cancelación actualiza la apertura y libera la mesa cuando queda sin trabajo activo.

La edición comprueba el estado pendiente y la revisión del pedido. Cada cambio registra el actor, la hora y los valores anteriores y nuevos en `editHistory`. Cocina puede consultar las observaciones junto a los datos de preparación.
