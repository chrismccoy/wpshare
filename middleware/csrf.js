const { randomBytes } = require("crypto");
const { doubleCsrf } = require("csrf-csrf");
const { respond } = require("./errors");

const CSRF_MESSAGE =
  "Invalid or missing CSRF token. Please go back, refresh the page, and try again.";

const createCsrf = ({ secret, cookieName, secure }) => {
  const { generateCsrfToken, doubleCsrfProtection } = doubleCsrf({
    getSecret: () => secret,
    getSessionIdentifier: (req) => req.session?.csrfId ?? "",
    cookieName,
    cookieOptions: {
      httpOnly: true,
      sameSite: "strict",
      secure,
      path: "/",
    },
    getCsrfTokenFromRequest: (req) =>
      req.body?._csrf ?? req.headers["x-csrf-token"],
  });

  const csrfMiddleware = (req, res, next) => {
    doubleCsrfProtection(req, res, (err) => {
      if (err) return next(err);
      req.csrfToken = () => {
        if (req.session && !req.session.csrfId) {
          req.session.csrfId = randomBytes(16).toString("hex");
        }
        return generateCsrfToken(req, res);
      };
      next();
    });
  };

  return { csrfMiddleware, csrfErrorHandler };
};

const csrfErrorHandler = (err, req, res, next) => {
  if (err.code !== "EBADCSRFTOKEN") return next(err);
  respond(req, res, 403, CSRF_MESSAGE);
};

const withCsrfToken = (req, res, next) => {
  res.locals.csrfToken = req.csrfToken();
  next();
};

module.exports = { createCsrf, withCsrfToken };
