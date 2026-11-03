const { RateLimitError } = require("../lib/errors");

const createRateLimiter = ({
  windowMs,
  max,
  keyFor = (req) => req.ip,
  maxKeys = 10_000,
  failuresOnly = false,
}) => {
  const hits = new Map();
  let pruneTimer = null;

  const prune = () => {
    const now = Date.now();
    for (const [key, timestamps] of hits) {
      const recent = timestamps.filter((t) => now - t < windowMs);
      if (recent.length === 0) {
        hits.delete(key);
      } else {
        hits.set(key, recent);
      }
    }
  };

  const startPruning = () => {
    if (pruneTimer) return;
    pruneTimer = setInterval(prune, windowMs);
    pruneTimer.unref();
  };

  const store = (key, timestamps) => {
    hits.delete(key);
    if (hits.size >= maxKeys) prune();
    if (hits.size >= maxKeys) hits.delete(hits.keys().next().value);
    hits.set(key, timestamps);
  };

  const forget = (key, time) => {
    const timestamps = hits.get(key);
    const index = timestamps ? timestamps.lastIndexOf(time) : -1;
    if (index !== -1) timestamps.splice(index, 1);
  };

  return (req, res, next) => {
    startPruning();
    const key = keyFor(req);
    const now = Date.now();
    const timestamps = (hits.get(key) ?? []).filter(
      (t) => now - t < windowMs
    );

    if (timestamps.length >= max) {
      res.set("Retry-After", String(Math.ceil(windowMs / 1000)));
      return next(new RateLimitError(windowMs));
    }

    timestamps.push(now);
    store(key, timestamps);
    if (failuresOnly) {
      res.once("finish", () => {
        if (res.statusCode < 400) forget(key, now);
      });
    }
    next();
  };
};

module.exports = { createRateLimiter };
