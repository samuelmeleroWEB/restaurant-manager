function csvCell(value) {
    if (typeof value === 'number') return String(value);
    const text = String(value ?? '');
    const formula = /^(?:[\t\r\n]|[\s\u200B-\u200F\u202A-\u202E\u2060-\u206F]*[=+\-@＝＋－＠])/u;
    const safeText = formula.test(text) ? "'" + text : text;
    return '"' + safeText.replaceAll('"', '""') + '"';
}

export const csvRow = (values) => values.map(csvCell).join(',') + '\r\n';
