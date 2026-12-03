import mongoose from 'mongoose';
import { hideMigrationHistory } from './migrationHistory.js';

const tableSchema = new mongoose.Schema({
    number: {
        type: Number,
        required: [true, 'El número de mesa es obligatorio'],
        unique: true, // No puede haber dos mesas con el mismo número
        min: [1, 'El número debe ser mayor a 0'],
        validate: [Number.isFinite, 'El número debe ser finito']
    },
    capacity: {
        type: Number,
        required: [true, 'La capacidad es obligatoria'],
        min: [1, 'La capacidad mínima es 1'],
        validate: [Number.isSafeInteger, 'La capacidad debe ser un número entero']
    },
    zone: {
        type: String,
        trim: true,
        maxlength: [80, 'La zona admite hasta 80 caracteres'],
        default: ''
    },
    activeOpening: { type: mongoose.Schema.Types.ObjectId, ref: 'TableOpening' },
    status: {
        type: String,
        enum: ['libre', 'ocupada'],
        default: 'libre'
    }
}, { timestamps: true });

hideMigrationHistory(tableSchema);
export default mongoose.model('Table', tableSchema);
