export const ORDER_CURRENCY = 'USD';
export const SUPPORTED_CURRENCIES = Intl.supportedValuesOf('currency').filter(currency =>
    new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits === 2);

const maxMinor = BigInt(Number.MAX_SAFE_INTEGER);

export function toMinorUnits(price) {
    if (!Number.isFinite(price) || price < 0) {
        throw new Error('El precio del plato no es válido');
    }

    // Use the decimal representation so ties round up before multiplying by quantity.
    const [coefficient, exponent = '0'] = price.toString().split('e');
    const [whole, fraction = ''] = coefficient.split('.');
    const digits = BigInt(whole + fraction);
    const shift = Number(exponent) - fraction.length + 2;
    const scale = 10n ** BigInt(Math.abs(shift));
    const minor = shift >= 0 ? digits * scale : (digits + scale / 2n) / scale;

    if (minor > maxMinor) throw new Error('El precio del plato supera el límite permitido');
    return Number(minor);
}
