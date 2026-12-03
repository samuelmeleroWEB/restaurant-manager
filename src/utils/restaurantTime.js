export const DEFAULT_TIME_ZONE = 'Europe/Madrid';
export const timeZones = ['UTC', ...Intl.supportedValuesOf('timeZone')];

const offsetFormat = new Intl.DateTimeFormat('en', { timeZone: DEFAULT_TIME_ZONE, timeZoneName: 'longOffset' });

export function localDate(instant, timeZone) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(instant);
}

export function calendarDate(value, ErrorType) {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !value.startsWith('0000-')) {
        const date = new Date(value + 'T00:00:00.000Z');
        if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value) return date;
    }
    throw new ErrorType('Indica una fecha válida en formato AAAA-MM-DD');
}

function offsetAt(instant) {
    const name = offsetFormat.formatToParts(instant).find(part => part.type === 'timeZoneName').value;
    if (name === 'GMT') return 0;
    const [, sign, hours, minutes, seconds = '0'] = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(name);
    return (sign === '-' ? -1 : 1) * (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000;
}

function madridMidnight(day) {
    const utc = day.getTime();
    return new Date(utc - offsetAt(utc - offsetAt(utc)));
}

export function localDateFilter(from, through, datePath, instantPath, ErrorType) {
    const dates = {};
    const legacy = {};
    if (from !== undefined) {
        dates.$gte = from;
        legacy.$gte = madridMidnight(calendarDate(from, ErrorType));
    }
    if (through !== undefined) {
        dates.$lte = through;
        const end = calendarDate(through, ErrorType);
        end.setUTCDate(end.getUTCDate() + 1);
        legacy.$lt = madridMidnight(end);
    }
    if (from !== undefined && through !== undefined && from > through) {
        throw new ErrorType('La fecha inicial debe ser anterior o igual a la final');
    }
    return { $or: [{ [datePath]: dates }, { [datePath]: null, [instantPath]: legacy }] };
}
