const createProxyWarning = ({ trustProxy, logger }) => {
  let warned = trustProxy !== 0;

  return (req, _res, next) => {
    if (!warned && req.get("x-forwarded-for")) {
      warned = true;
      logger.warn(
        "Received X-Forwarded-For but TRUST_PROXY is 0: every client shares the proxy's IP, " +
          "so rate limits apply to all visitors together. Set TRUST_PROXY to the number of " +
          "proxies in front of the app.",
      );
    }
    next();
  };
};

module.exports = { createProxyWarning };
