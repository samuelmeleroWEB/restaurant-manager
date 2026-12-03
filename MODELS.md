# Compatibilidad de modelos

Desde `backend/`, con MongoDB de desarrollo en marcha y la API detenida durante la aplicación:

```powershell
npm run migrate:models
npm run migrate:models -- --apply
npm run migrate:models -- --apply --plan <archivo-json-local>
```

El comando se limita a MongoDB local en `127.0.0.1:27127` y a `restaurant_manager_dev`. La opción `--db` admite además las bases desechables que crea la prueba de modelos. Usa exclusivamente datos sintéticos. El diagnóstico es de solo lectura. Devuelve los identificadores de los documentos con claves inválidas o duplicadas, los índices esperados que faltan y recuentos de reparaciones y referencias pendientes. Los códigos de salida son `0` para una ejecución sin conflictos de identidad, `2` cuando quedan conflictos y `1` si el comando falla.

Para resolver duplicados, identifica qué registro debe conservar cada clave y añade al plan solo los registros que deben cambiar. Guarda el plan fuera del repositorio. Cada entrada requiere la colección (`categories`, `products`, `tables` o `users`), el ObjectId, la clave actual en `from` y un valor canónico libre en `to`. Usa `null` como origen para una clave ausente o nula. Comprueba explícitamente la identidad de las cuentas y la correspondencia física de las mesas antes de reasignarlas.

```json
[
  { "collection": "tables", "id": "000000000000000000000001", "from": 3, "to": 4 }
]
```

La migración conserva documentos, identificadores y referencias. Convierte referencias de texto cuando el destino existe, completa timestamps ausentes con la fecha recuperable y normaliza estados antiguos de cocina. Conserva estados históricos o ambiguos, importes y relaciones sin destino para revisión. Los cambios a claves y estados guardan su valor anterior en el documento, en un campo interno excluido de las respuestas JSON.

La API verifica los índices antes de escuchar. La migración puede convertir un índice normal compatible a único sin eliminarlo, una vez resueltos los conflictos. Un índice con opciones incompatibles requiere revisión. El índice TTL de sesiones conserva su política de caducidad. [Conversión de índices en MongoDB 8](https://www.mongodb.com/docs/v8.0/core/index-unique/convert-to-unique/)
