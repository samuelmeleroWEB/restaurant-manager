import mongoose from 'mongoose';
import { SUPPORTED_CURRENCIES } from '../utils/money.js';
import { timeZones } from '../utils/restaurantTime.js';

const interval = new mongoose.Schema({
    opens: { type: String, required: true },
    closes: { type: String, required: true },
}, { _id: false });

const schema = new mongoose.Schema({
    _id: String,
    name: { type: String, required: true, maxlength: 120 },
    address: { type: String, maxlength: 240 },
    phone: { type: String, maxlength: 40 },
    currency: { type: String, enum: SUPPORTED_CURRENCIES, required: true },
    timeZone: { type: String, enum: timeZones, required: true },
    hours: { type: [interval], required: true },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

export default mongoose.model('RestaurantSettings', schema);
