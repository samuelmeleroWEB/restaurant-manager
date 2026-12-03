import express from "express"
import cors from "cors";
import dotenv from "dotenv";
import connectDB from "./config/db.config.js"
import { jsonBodyError } from './middlewares/jsonBodyError.js';
import authRoutes from './routes/auth.routes.js';
import productRoutes from './routes/product.routes.js';
import categoryRoutes from './routes/category.routes.js';
import orderRoutes from './routes/order.routes.js';
import tableRoutes from './routes/table.routes.js';
import saleRoutes from './routes/sale.routes.js';
import indicatorRoutes from './routes/indicator.routes.js';
import restaurantSettingsRoutes from './routes/restaurantSettings.routes.js';
dotenv.config({ quiet: true });
const app = express();
const HOST = process.env.HOST || undefined;
const frontendOrigin = process.env.FRONTEND_ORIGIN ?? 'http://localhost:5173';

app.use('/api/auth', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
app.use((req, res, next) => {
  res.vary('Origin');
  const origin = req.get('Origin');
  if (origin !== undefined && origin !== frontendOrigin) {
    return res.status(403).json({ message: 'Origen no permitido' });
  }
  next();
});
app.use(cors({
  origin: (origin, callback) => callback(null, origin === frontendOrigin),
  credentials: true,
  methods: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'X-CSRF-Token']
}));
app.use('/api/auth', authRoutes);
app.use('/api/products', productRoutes);
app.use(express.json(), jsonBodyError);

// RUTA DE PRUEBA (Health Check)
app.get("/ping", (req, res) => res.send("Pong! 🏓"));

//Pedidos
app.use('/api/orders', orderRoutes);

//categorias
app.use('/api/categories', categoryRoutes);

//Mesas
app.use('/api/tables', tableRoutes);
app.use('/api/sales', saleRoutes);
app.use('/api/indicators', indicatorRoutes);
app.use('/api/restaurant-settings', restaurantSettingsRoutes);



async function start() {
  const portValue = process.env.PORT ?? '4000';
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue) || port < 1 || port > 65535) {
    throw new Error('PORT debe ser un entero entre 1 y 65535');
  }
  if (!process.env.JWT_SECRET?.trim()) {
    throw new Error('JWT_SECRET debe estar definido');
  }
  const originUrl = URL.parse(frontendOrigin);
  if (!originUrl || !['http:', 'https:'].includes(originUrl.protocol) || originUrl.origin !== frontendOrigin) {
    throw new Error('FRONTEND_ORIGIN debe ser un origen HTTP(S) exacto, sin ruta');
  }

  await connectDB();
  app.listen(port, HOST, (error) => {
    if (error) {
      stopWithError('No se pudo abrir el puerto del servidor');
      return;
    }
    console.log(`Servidor listo en el puerto ${port}`);
  });
}

function stopWithError(message) {
  console.error('Error arrancando el servidor:', message);
  process.exit(1);
}

start().catch((error) => stopWithError(error.message));
