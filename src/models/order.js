import mongoose from 'mongoose';
import { CANCELLED_ORDER_STATUS, LINE_PREPARATION_STATUSES, ORDER_STATUS } from '../constants/orderStatus.js';
import { hideMigrationHistory } from './migrationHistory.js';
import { SUPPORTED_CURRENCIES } from '../utils/money.js';
import { timeZones } from '../utils/restaurantTime.js';

const minorAmount = { type: Number, min: 0, validate: Number.isSafeInteger };
export const MAX_CANCELLATION_REASON_LENGTH = 500;
export const MAX_ORDER_NOTES_LENGTH = 500;

const statusEventSchema = new mongoose.Schema({
    from: { type: String, enum: ORDER_STATUS, required: true },
    to: { type: String, enum: ORDER_STATUS, required: true },
    actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    at: { type: Date, required: true },
    reason: {
        type: String,
        trim: true,
        maxlength: MAX_CANCELLATION_REASON_LENGTH,
        required() { return this.to === CANCELLED_ORDER_STATUS; }
    }
}, { _id: false });

const preparationEventSchema = new mongoose.Schema({
    from: { type: String, enum: LINE_PREPARATION_STATUSES, required: true },
    to: { type: String, enum: LINE_PREPARATION_STATUSES, required: true },
    actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    at: { type: Date, required: true }
}, { _id: false });

const itemSchema = new mongoose.Schema({
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    quantity: {
        type: Number,
        required: true,
        min: [1, 'La cantidad mínima es 1'],
        validate: [Number.isSafeInteger, 'La cantidad debe ser un entero seguro']
    },
    productName: String,
    unitPriceMinor: minorAmount,
    lineTotalMinor: minorAmount,
    preparationStatus: { type: String, enum: LINE_PREPARATION_STATUSES },
    requiresKitchen: Boolean,
    notes: { type: String, maxlength: MAX_ORDER_NOTES_LENGTH },
    servedAt: Date,
    preparationHistory: { type: [preparationEventSchema], default: undefined }
});

export const PAYMENT_METHODS = ['cash', 'card'];

const paymentSchema = new mongoose.Schema({
    method: { type: String, enum: PAYMENT_METHODS, required: true },
    amountMinor: { ...minorAmount, min: 1, required: true },
    currency: { type: String, enum: SUPPORTED_CURRENCIES, required: true },
    actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    at: { type: Date, required: true },
    idempotencyKey: { type: String, required: true },
    accountRevision: { ...minorAmount, required: true }
});

const saleSchema = new mongoose.Schema({
    payment: { type: mongoose.Schema.Types.ObjectId, required: true },
    table: { type: mongoose.Schema.Types.ObjectId, ref: 'Table', required: true },
    amountMinor: { ...minorAmount, min: 1, required: true },
    currency: { type: String, enum: SUPPORTED_CURRENCIES, required: true },
    timeZone: { type: String, enum: timeZones },
    localDate: String,
    actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    at: { type: Date, required: true }
});

const editEventSchema = new mongoose.Schema({
    actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    at: { type: Date, required: true },
    itemsBefore: { type: [itemSchema], default: undefined },
    itemsAfter: { type: [itemSchema], default: undefined },
    notesBefore: String,
    notesAfter: String
}, { _id: false });

const orderSchema = new mongoose.Schema({
    user: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    items: [itemSchema],
    notes: { type: String, maxlength: MAX_ORDER_NOTES_LENGTH },
    editRevision: { ...minorAmount, default: 0 },
    preparationRevision: { ...minorAmount, select: false },
    editHistory: { type: [editEventSchema], default: undefined, select: false },
    table: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Table',
    required: [true, 'Un pedido debe estar asociado a una mesa']
},
    opening: { type: mongoose.Schema.Types.ObjectId, ref: 'TableOpening' },
    payment: { type: paymentSchema, default: undefined, select: false },
    sale: { type: saleSchema, default: undefined, select: false },
    total: {
        type: Number,
        required: true,
        min: 0,
        validate: Number.isFinite
    },
    totalMinor: minorAmount,
    currency: { type: String, enum: SUPPORTED_CURRENCIES },
    timeZone: { type: String, enum: timeZones },
    createdLocalDate: String,
    status: {
    type: String,
    enum: ORDER_STATUS, 
    default: 'pendiente'
    },
    statusHistory: { type: [statusEventSchema], default: undefined }
}, { timestamps: true });

orderSchema.index({ createdAt: -1 });
orderSchema.index({ createdAt: -1, _id: -1 });
orderSchema.index({ table: 1, status: 1 });
orderSchema.index({ 'items.product': 1 });
orderSchema.index({ 'sale.at': -1, _id: -1 });
orderSchema.index({ 'sale.localDate': 1 });
orderSchema.index({ createdLocalDate: 1 });
hideMigrationHistory(orderSchema);

const Order = mongoose.model('Order', orderSchema);
export default Order;
