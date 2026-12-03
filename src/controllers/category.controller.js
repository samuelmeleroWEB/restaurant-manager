import * as categoryService from '../services/category.service.js';
import { isObjectIdOrHexString } from 'mongoose';

const invalidName = (name) => typeof name !== 'string' || !name.trim();
const nameRequired = { message: 'El nombre de la categoría es obligatorio' };

export const getAll = async (req, res) => {
    const categories = await categoryService.getAllCategories();
    res.json(categories);
};

export const create = async (req, res) => {
    if (invalidName(req.body?.name)) return res.status(400).json(nameRequired);
    try {
        const category = await categoryService.createCategory(req.body.name);
        res.status(201).json(category);
    } catch (error) {
        if (error.code === 11000) return res.status(400).json({ message: 'Ya existe una categoría con ese nombre' });
        res.status(400).json({ message: error.message });
    }
};

export const update = async (req, res) => {
    if (!isObjectIdOrHexString(req.params.id)) {
        return res.status(400).json({ message: 'El identificador de la categoría no es válido' });
    }
    if (invalidName(req.body?.name)) return res.status(400).json(nameRequired);
    try {
        const category = await categoryService.updateCategory(req.params.id, req.body.name);
        if (!category) return res.status(404).json({ message: "Categoría no encontrada" });
        res.json(category);
    } catch (error) {
        if (error.code === 11000) return res.status(400).json({ message: 'Ya existe una categoría con ese nombre' });
        res.status(400).json({ message: error.message });
    }
};

export const remove = async (req, res) => {
    try {
        if (!isObjectIdOrHexString(req.params.id)) {
            return res.status(400).json({ message: 'El identificador de la categoría no es válido' });
        }
        const category = await categoryService.deleteCategory(req.params.id);
        if (!category) return res.status(404).json({ message: 'Categoría no encontrada' });
        res.json({ message: "Categoría eliminada" });
    } catch (error) {
        if (error instanceof categoryService.CategoryInUseError) {
            return res.status(409).json({ code: 'CATEGORY_IN_USE', message: error.message });
        }
        res.status(500).json({ message: 'No se pudo eliminar la categoría' });
    }
};
