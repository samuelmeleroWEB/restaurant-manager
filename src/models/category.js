import mongoose from 'mongoose';
import { hideMigrationHistory } from './migrationHistory.js';

const categorySchema = new mongoose.Schema({
    name: {
        type: String,
        required: [true, 'El nombre de la categoría es obligatorio'],
        trim: true,
        unique: true, 
        lowercase: true
    }
}, { timestamps: true });

hideMigrationHistory(categorySchema);
const Category = mongoose.model('Category', categorySchema);
export default Category;
