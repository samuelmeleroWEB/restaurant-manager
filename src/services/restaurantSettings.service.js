import RestaurantSettings from '../models/restaurantSettings.js';
import { ORDER_CURRENCY, SUPPORTED_CURRENCIES } from '../utils/money.js';
import { DEFAULT_TIME_ZONE, timeZones } from '../utils/restaurantTime.js';

const id = 'restaurant';
const defaults = {
    name: '', address: '', phone: '', currency: ORDER_CURRENCY, timeZone: DEFAULT_TIME_ZONE,
    hours: Array(7).fill(null),
};
const days = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const dayMinutes = 24 * 60;
const weekMinutes = 7 * dayMinutes;

export class SettingsInputError extends Error {}

function hasFields(value, fields) {
    return value && typeof value === 'object' && !Array.isArray(value) &&
        Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function validateText(value, label, max, required = false) {
    if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
        throw new SettingsInputError(`Revisa el campo «${label}» (hasta ${max} caracteres).`);
    }
    return value.trim();
}

function validateHours(hours) {
    if (!Array.isArray(hours) || hours.length !== 7) throw new SettingsInputError('Indica el horario de los siete días.');
    const minutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
    const intervals = [];
    for (const [day, interval] of hours.entries()) {
        if (interval === null) continue;
        if (!hasFields(interval, ['opens', 'closes']) ||
            typeof interval.opens !== 'string' || typeof interval.closes !== 'string' ||
            !clock.test(interval.opens) || !clock.test(interval.closes) || interval.opens === interval.closes) {
            throw new SettingsInputError(`Indica horas de apertura y cierre distintas para el ${days[day]}.`);
        }
        const start = day * dayMinutes + minutes(interval.opens);
        const end = day * dayMinutes + minutes(interval.closes) + (interval.closes < interval.opens ? dayMinutes : 0);
        intervals.push([start, Math.min(end, weekMinutes)]);
        if (end > weekMinutes) intervals.push([0, end - weekMinutes]);
    }
    intervals.sort(([a], [b]) => a - b);
    if (intervals.some(([start], index) => index > 0 && start < intervals[index - 1][1])) {
        throw new SettingsInputError('Los horarios de apertura se solapan.');
    }
    return hours;
}

function publicSettings(saved) {
    const { name, address, phone, currency, timeZone, hours } = saved ?? defaults;
    return { configured: Boolean(saved), settings: { name, address, phone, currency, timeZone, hours } };
}

export async function readRestaurantSettings(session = null) {
    return publicSettings(await RestaurantSettings.findById(id).session(session).lean());
}

export async function saveRestaurantSettings(input, actor) {
    if (!hasFields(input, Object.keys(defaults))) throw new SettingsInputError('Envía todos los campos de configuración.');
    const name = validateText(input.name, 'Nombre', 120, true);
    const address = validateText(input.address, 'Dirección', 240);
    const phone = validateText(input.phone, 'Teléfono', 40);
    const { currency, timeZone } = input;
    if (!SUPPORTED_CURRENCIES.includes(currency)) throw new SettingsInputError('Selecciona una moneda con dos decimales.');
    if (!timeZones.includes(timeZone)) throw new SettingsInputError('Selecciona una zona horaria IANA válida.');
    const hours = validateHours(input.hours);
    const change = { $set: { name, address, phone, currency, timeZone, hours, updatedBy: actor } };
    const saved = await RestaurantSettings.findOneAndUpdate({ _id: id }, change, {
        upsert: true, returnDocument: 'after', runValidators: true,
    }).lean();
    return publicSettings(saved);
}
