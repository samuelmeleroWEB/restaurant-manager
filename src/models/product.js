import mongoose from "mongoose";
import { hideMigrationHistory } from './migrationHistory.js';
import { toMinorUnits } from '../utils/money.js';

const productSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, "El nombre del plato es obligatorio"],
      trim: true,
      unique: true,
    },
    price: {
      type: Number,
      required: [true, "El precio es obligatorio"],
      min: [0, "El precio no puede ser negativo"],
      validate: toMinorUnitsValidator,
    },
    category: {
      type: mongoose.Schema.Types.ObjectId, // Guardamos el ID de la categoría
      ref: "Category", // Referencia al modelo Category
      required: [true, "Un plato debe pertenecer a una categoría"],
    },
    isAvailable: {
      type: Boolean,
      default: true,
    },
    requiresKitchen: { type: Boolean, default: true },
    description: {
      type: String,
      trim: true,
    },
    allergens: {
      type: [{ type: String, trim: true }],
      default: [],
    },
    imageBinary: { type: Buffer, select: false },
    imageVersion: String,
  },
  {
    timestamps: true,
  },
);

function toMinorUnitsValidator(price) {
  toMinorUnits(price);
  return true;
}

productSchema.index({ category: 1 });
hideMigrationHistory(productSchema);
const Product = mongoose.model("Product", productSchema);
export default Product;
