import * as productService from '../services/product.service.js';
import { isObjectIdOrHexString } from 'mongoose';

function withoutImageBinary(product) {
    const result = product.toJSON();
    delete result.imageBinary;
    return result;
}

export const create = async (req, res) => {
    try {
        const product = await productService.createProduct(req.body);
        res.status(201).json(withoutImageBinary(product));
    } catch (error) {
        if (error.code === 11000) return res.status(400).json({ message: 'Ya existe un plato con ese nombre' });
        res.status(400).json({ message: error.message });
    }
};

export const getAll = async (req, res) => {
    try {
        const products = await productService.getAllProducts();
        res.json(products);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

export const update = async (req, res) => {
    try {
        const product = await productService.updateProduct(req.params.id, req.body);
        if (!product) return res.status(404).json({ message: "Plato no encontrado" });
        res.json(withoutImageBinary(product));
    } catch (error) {
        if (error.code === 11000) return res.status(400).json({ message: 'Ya existe un plato con ese nombre' });
        res.status(400).json({ message: error.message });
    }
};

export const getImage = async (req, res) => {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    try {
        const image = await productService.getProductImage(req.params.id);
        if (!image) return res.status(404).json({ message: 'Foto no encontrada' });
        return res.type('image/webp').send(image);
    } catch {
        return res.status(500).json({ message: 'No se pudo cargar la foto' });
    }
};

export const remove = async (req, res) => {
    try {
        if (!isObjectIdOrHexString(req.params.id)) {
            return res.status(400).json({ message: 'El identificador del plato no es válido' });
        }
        const result = await productService.deleteProduct(req.params.id);
        if (!result) return res.status(404).json({ message: "Plato no encontrado" });
        if (result.archived) return res.json({ message: 'Plato archivado', archived: true });
        res.json({ message: "Plato eliminado correctamente" });
    } catch {
        res.status(500).json({ message: 'No se pudo eliminar el plato' });
    }
};
