import Product from '../models/product.js';
import Category from '../models/category.js';
import Order from '../models/order.js';
import { isObjectIdOrHexString } from 'mongoose';
import { referenceId } from '../utils/referenceId.js';
import { toMinorUnits } from '../utils/money.js';
import { parseProductImage } from '../utils/productImage.js';

const productFields = new Set(['name', 'price', 'category', 'isAvailable', 'requiresKitchen', 'description', 'allergens', 'image']);

function validateProductFields(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data) ||
        Object.keys(data).some((key) => !productFields.has(key))) {
        throw new Error('Envía los campos del plato directamente');
    }
    if (Object.hasOwn(data, 'price')) toMinorUnits(data.price);
    if (Object.hasOwn(data, 'isAvailable') && typeof data.isAvailable !== 'boolean') {
        throw new Error('La disponibilidad debe ser un valor booleano');
    }
    if (Object.hasOwn(data, 'requiresKitchen') && typeof data.requiresKitchen !== 'boolean') {
        throw new Error('Indica si el producto requiere preparación en cocina');
    }
    for (const field of ['name', 'description']) {
        if (Object.hasOwn(data, field) && typeof data[field] !== 'string') {
            throw new Error('El nombre y la descripción deben ser texto');
        }
    }
    if (Object.hasOwn(data, 'allergens') && (!Array.isArray(data.allergens) ||
        data.allergens.some((value) => typeof value !== 'string' || !value.trim() || value.includes(',')))) {
        throw new Error('Envía los alérgenos como una lista de nombres separados');
    }
}

async function lockCategory(id, session) {
    if (!isObjectIdOrHexString(id)) throw new Error('La categoría seleccionada no es válida');
    // Fuerza un conflicto con un borrado concurrente de la categoría.
    const result = await Category.updateOne({ _id: id }, { $inc: { __v: 1 } }, { session, timestamps: false });
    if (!result.matchedCount) throw new Error('La categoría seleccionada no existe');
}

export const createProduct = async (productData) => {
    validateProductFields(productData);
    const { image, ...fields } = productData;
    if (image !== undefined) Object.assign(fields, parseProductImage(image));
    return Product.db.transaction(async (session) => {
        await lockCategory(productData.category, session);
        return new Product(fields).save({ session });
    });
};

export const getAllProducts = async () => {
    return await Product.find().populate('category', 'name'); // Te añado el populate para que el listado sea más útil
};

export const updateProduct = async (id, updateData) => {
    validateProductFields(updateData);
    const { image, ...fields } = updateData;
    if (image !== undefined) Object.assign(fields, parseProductImage(image));
    return Product.db.transaction(async (session) => {
        if (Object.hasOwn(updateData, 'category')) await lockCategory(updateData.category, session);
        return Product.findByIdAndUpdate(id, fields, { new: true, runValidators: true, session });
    });
};

export const getProductImage = async (id) => {
    if (!isObjectIdOrHexString(id)) return null;
    const product = await Product.findById(id).select('imageBinary');
    return product?.imageBinary ?? null;
};

export const deleteProduct = async (id) => {
    return Product.db.transaction(async (session) => {
        const product = await Product.findByIdAndUpdate(
            id, { $inc: { __v: 1 } }, { session, timestamps: false }
        );
        if (!product) return null;

        const reference = await Order.collection.findOne(
            { 'items.product': referenceId(product._id) }, { session, projection: { _id: 1 } }
        );
        if (reference) {
            await Product.updateOne({ _id: product._id }, { $set: { isAvailable: false } }, { session });
            return { archived: true };
        }
        await Product.deleteOne({ _id: product._id }, { session });
        return { archived: false };
    });
};
