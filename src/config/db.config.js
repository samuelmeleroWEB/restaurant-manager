import mongoose from "mongoose";
import { ensureModelIndexes } from "../models/indexes.js";

export default async function connectDB() {
  const uri = process.env.MONGOURI;

  if (!uri?.trim() || !/^mongodb(?:\+srv)?:\/\/.+$/s.test(uri)) {
    throw new Error("MONGOURI debe ser una URI de MongoDB");
  }

  mongoose.connection.on("connected", () =>
    console.log("✅ Mongo conectado con éxito"),
  );
  mongoose.connection.on("disconnected", () =>
    console.log("⚠️ Mongo desconectado"),
  );
  mongoose.connection.on("error", () => console.error("Error de conexión a MongoDB"));
  try {
    console.log("⏳ Intentando conectar a MongoDB...");
    await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  } catch {
    throw new Error("No se pudo conectar a MongoDB. Revisa MONGOURI y la disponibilidad del servidor");
  }

  try {
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    if (!hello.setName || !hello.isWritablePrimary || !hello.logicalSessionTimeoutMinutes) {
      throw new Error();
    }
  } catch {
    throw new Error("MongoDB debe disponer de un primario de replica set para las transacciones");
  }
  await ensureModelIndexes(mongoose.connection);
  console.log("🚀 Proceso de conexión finalizado");
}
