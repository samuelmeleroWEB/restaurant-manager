import { performance } from 'node:perf_hooks';

const MAX_TRACKED_ADDRESSES = 10_000;

export const limitAuthRequests = ({ maxRequests, windowMs }) => {
  const windows = new Map();

  return (req, res, next) => {
    const now = performance.now();
    // New entries have later expirations, so only the expired prefix needs pruning.
    for (const [address, window] of windows) {
      if (window.endsAt > now) break;
      windows.delete(address);
    }

    // The app trusts the direct peer. Forwarding headers are not used.
    const address = req.ip;
    let window = windows.get(address);
    if (!window && windows.size < MAX_TRACKED_ADDRESSES) {
      window = { count: 0, endsAt: now + windowMs };
      windows.set(address, window);
    }

    if (!window || window.count >= maxRequests) {
      const endsAt = window?.endsAt ?? windows.values().next().value.endsAt;
      res.set('Retry-After', String(Math.ceil((endsAt - now) / 1000)));
      return res.status(429).json({
        code: 'RATE_LIMITED',
        message: 'Demasiadas solicitudes. Inténtalo de nuevo más tarde.'
      });
    }

    window.count += 1;
    return next();
  };
};
