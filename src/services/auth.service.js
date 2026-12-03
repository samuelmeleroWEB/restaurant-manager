import { randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import Session from '../models/Session.js';
import User from '../models/User.js';
import { ORDER_TRANSITIONS } from '../constants/orderStatus.js';
import { permissionsFor } from '../constants/permissions.js';
import { comparePassword, hashPassword } from '../utils/auth.js';

const SESSION_LIFETIME_SECONDS = 8 * 60 * 60;
// Keep bcrypt work comparable for known and unknown email addresses.
const dummyHash = await hashPassword(randomBytes(32).toString('hex'));

const publicPreferences = (user) => ({
  displayName: user.preferences?.displayName ?? '',
  showEmail: user.preferences?.showEmail ?? false
});

const publicUser = (user) => {
  const role = typeof user.role === 'string' ? user.role.toLowerCase() : null;
  const permissions = permissionsFor(role);
  const orderTransitions = ORDER_TRANSITIONS
    .filter(({ permission }) => permissions.includes(permission))
    .map(({ from, to }) => ({ from, to }));

  return { id: user._id, email: user.email, role, permissions, orderTransitions, preferences: publicPreferences(user) };
};

export const loginUser = async (email, password) => {
  const user = await User.findOne({ email }).select('+password +authVersion');
  const matches = user
    ? await user.verifyPassword(password)
    : await comparePassword(password, dummyHash);
  if (!user || !matches || user.isActive === false) return null;

  const exp = Math.floor(Date.now() / 1000) + SESSION_LIFETIME_SECONDS;
  const expiresAt = new Date(exp * 1000);
  const sessionId = randomUUID();
  const token = jwt.sign({ jti: sessionId, exp }, process.env.JWT_SECRET, { algorithm: 'HS256' });
  const csrfToken = randomBytes(32).toString('base64url');
  await Session.create({ _id: sessionId, userId: user._id, authVersion: user.authVersion, csrfToken, expiresAt });

  return { token, user: publicUser(user), csrfToken, expiresAt };
};

export const verifySession = async (token) => {
  if (!token) return null;

  let claims;
  try {
    claims = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return null;
  }
  if (typeof claims.jti !== 'string' || !Number.isSafeInteger(claims.exp)) return null;

  const session = await Session.findOne({ _id: claims.jti, expiresAt: { $gt: new Date() } })
    .populate('userId', 'email role isActive preferences +authVersion')
    .lean();
  if (!session?.userId || session.userId.isActive === false ||
      session.authVersion !== session.userId.authVersion ||
      session.expiresAt.getTime() <= Date.now() || claims.exp * 1000 <= Date.now()) {
    return null;
  }

  return {
    id: session._id,
    user: publicUser(session.userId),
    authVersion: session.authVersion,
    csrfToken: session.csrfToken,
    expiresAt: session.expiresAt
  };
};

export const revokeSession = (id) => Session.deleteOne({ _id: id });

const currentAccount = (session) => ({
  _id: session.user.id,
  isActive: { $ne: false },
  authVersion: session.authVersion ?? null
});

export async function savePreferences(session, preferences) {
  const updates = Object.fromEntries(
    Object.entries(preferences).map(([field, value]) => [`preferences.${field}`, value])
  );
  const user = await User.findOneAndUpdate(currentAccount(session), { $set: updates }, {
    returnDocument: 'after', runValidators: true
  });
  return user && publicPreferences(user);
}

export async function replacePassword(session, { currentPassword, newPassword }) {
  const account = currentAccount(session);
  const user = await User.findOne(account).select('+password');
  if (!user) return 'SESSION_INVALID';
  if (!(await user.verifyPassword(currentPassword))) return 'CURRENT_PASSWORD_INVALID';
  if (newPassword === currentPassword) return 'PASSWORD_UNCHANGED';

  const password = await hashPassword(newPassword);
  // Rotating the version in the same write revokes all sessions, including
  // logins racing this change. A second password change cannot reuse this version.
  const { matchedCount } = await User.updateOne(account, {
    $set: { password, authVersion: randomUUID() }
  });
  return matchedCount ? 'CHANGED' : 'SESSION_INVALID';
}
