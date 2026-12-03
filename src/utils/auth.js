import bcrypt from 'bcrypt';

const EMAIL_PATTERN = /^[^\s@\u0000-\u001f\u007f]+@[^\s@\u0000-\u001f\u007f]+\.[^\s@\u0000-\u001f\u007f]+$/;

export const normalizeEmail = (value) => {
    if (typeof value !== 'string') return null;
    const email = value.trim().toLowerCase();
    return email.length <= 254 && EMAIL_PATTERN.test(email) ? email : null;
};

// bcrypt only considers the first 72 bytes of a password.
const fitsBcrypt = (value) => typeof value === 'string' && value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= 72;

export const isNewPassword = (value) => fitsBcrypt(value) && [...value].length >= 12;

export const passwordChange = (body) => {
    if (!body || Object.keys(body).length !== 2) return null;
    const { currentPassword, newPassword } = body;
    if (!fitsBcrypt(currentPassword) || !isNewPassword(newPassword)) return null;
    return { currentPassword, newPassword };
};

export const loginCredentials = (body) => {
    if (!body || Array.isArray(body)) return null;
    const { email, password } = body;
    if (typeof email !== 'string' || typeof password !== 'string') return null;

    const normalizedEmail = normalizeEmail(email);
    if (!normalizedEmail) return null;
    if (!fitsBcrypt(password)) return null;
    return { email: normalizedEmail, password };
};

export const hashPassword = async (password) => {
    const salt = await bcrypt.genSalt(10);
    return await bcrypt.hash(password, salt);
};

export const comparePassword = async (password, hash) => {
    return await bcrypt.compare(password, hash);
};
