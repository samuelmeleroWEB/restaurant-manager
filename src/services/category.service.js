import Category from '../models/category.js';
import Product from '../models/product.js';
import { referenceId } from '../utils/referenceId.js';

export class CategoryInUseError extends Error {
    constructor() {
        super('La categoría tiene platos asociados');
    }
}

export const createCategory = async (name) => {
    const category = new Category({ name });
    return await category.save();
};

export const getAllCategories = async () => {
    return await Category.find();
};

export const deleteCategory = async (id) => {
    return Category.db.transaction(async (session) => {
        const category = await Category.findByIdAndDelete(id, { session });
        if (category && await Product.collection.findOne(
            { category: referenceId(category._id) }, { session, projection: { _id: 1 } }
        )) {
            throw new CategoryInUseError();
        }
        return category;
    });
};
export const updateCategory = async (id, name) => {
    return await Category.findByIdAndUpdate(id, { name }, { new: true, runValidators: true });
};
