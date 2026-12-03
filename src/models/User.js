import mongoose from 'mongoose';
import { hashPassword, comparePassword, normalizeEmail } from '../utils/auth.js'; // Importamos tus nuevas funciones
import { roles } from '../constants/permissions.js';
import { hideMigrationHistory } from './migrationHistory.js';

const userSchema = new mongoose.Schema({
    email: {
        type: String,
        required: [true, 'El email es obligatorio'],
        unique: true,
        lowercase: true,
        trim: true,
        validate: [(email) => normalizeEmail(email) !== null, 'El email no es válido']
    },
    password: {
        type: String,
        required: [true, 'La contraseña es obligatoria'],
        minlength: 6,
        select: false
    },
    isActive: { type: Boolean, default: true },
    authVersion: { type: String, select: false },
    employeeLockVersion: { type: Number, select: false },
    preferences: {
        displayName: { type: String, trim: true, maxlength: 60, default: '' },
        showEmail: { type: Boolean, default: false }
    },
    role: {
        type: String,
        enum: {
            values: roles,
            message: '{VALUE} no es un rol válido'
        },
        default: 'camarero'
    }
}, {
    timestamps: true
});

// Middleware: Se ejecuta antes de guardar en la DB
userSchema.pre('save', async function() {
    // Si la contraseña no ha cambiado, no hacemos nada
    if (!this.isModified('password')) return;

    try {
        // Usamos tu función de utils
        this.password = await hashPassword(this.password);
        // NO llamamos a next(), la función async se resuelve sola
    } catch (error) {
        // En caso de error, puedes relanzarlo
        throw error;
    }
});

// Método para usar en el Login
userSchema.methods.verifyPassword = async function(candidatePassword) {
    // Usamos tu función de utils comparando lo que envía el usuario 
    // con la contraseña cifrada de este documento (this.password)
    return await comparePassword(candidatePassword, this.password);
};

hideMigrationHistory(userSchema);
const User = mongoose.model('User', userSchema);
export default User;
