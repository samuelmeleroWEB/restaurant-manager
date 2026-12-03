const secure = () => process.env.NODE_ENV === 'production';
const name = () => secure() ? '__Host-restaurant_session' : 'restaurant_session';
const options = () => ({ httpOnly: true, secure: secure(), sameSite: 'strict', path: '/' });

export const readSessionCookie = (req) => {
  const prefix = `${name()}=`;
  const cookie = req.get('Cookie')?.split(';').find((value) => value.trimStart().startsWith(prefix));
  return cookie?.trimStart().slice(prefix.length);
};

export const writeSessionCookie = (res, token, expires) => {
  res.cookie(name(), token, { ...options(), expires });
};

export const clearSessionCookie = (res) => {
  res.clearCookie(name(), options());
};
