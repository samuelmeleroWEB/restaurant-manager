import mongoose from 'mongoose';

const ref = (model) => ({ type: mongoose.Schema.Types.ObjectId, ref: model });

const eventSchema = new mongoose.Schema({
    action: { type: String, enum: ['open', 'assign', 'transfer', 'order', 'cancel', 'release'], required: true },
    actor: { ...ref('User'), required: true },
    table: { ...ref('Table'), required: true },
    waiter: ref('User'),
    order: ref('Order'),
    at: { type: Date, required: true }
}, { _id: false });

const openingSchema = new mongoose.Schema({
    table: { ...ref('Table'), required: true },
    waiter: ref('User'),
    order: ref('Order'),
    releasedAt: Date,
    history: { type: [eventSchema], required: true }
}, { timestamps: true });

openingSchema.index({ 'history.table': 1 });

export default mongoose.model('TableOpening', openingSchema);
