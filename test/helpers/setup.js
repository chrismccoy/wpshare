const fs = require("fs");
const os = require("os");

const tmpDir = fs.mkdtempSync(`${os.tmpdir()}/wpshare-`);
process.on("exit", () => fs.rmSync(tmpDir, { recursive: true, force: true }));

process.env.CSRF_SECRET = "test-csrf-secret-0123456789abcdef";
process.env.SESSION_SECRET = "test-session-secret-0123456789abcdef";
process.env.ADMIN_USERNAME = "admin";
process.env.ADMIN_PASSWORD = "test-admin-password";
process.env.DB_PATH = `${tmpDir}/db.sqlite`;
process.env.UPLOAD_DIR = `${tmpDir}/uploads`;
for (const name of [
  "SITE_NAME",
  "SITE_TAGLINE",
  "HERO_EYEBROW_ENABLED",
  "HERO_EYEBROW",
  "HERO_TITLE",
  "HERO_TITLE_GRADIENT",
  "HERO_INTRO",
  "DISPLAY_TIME_ZONE",
  "LOG_LEVEL",
  "TRUST_PROXY",
  "ADMIN_ALLOWED_IPS",
]) {
  process.env[name] = "";
}
// Uploading packages is limited to ADMIN_ALLOWED_IPS, so in-process tests run from an
// allowed loopback address. 10.0.0.0/8 covers tests that switch on "trust proxy" and
// send their own X-Forwarded-For addresses to the admin area.
process.env.ADMIN_ALLOWED_IPS = "127.0.0.1, ::1, 10.0.0.0/8";
process.env.TRUST_PROXY = "1";

const { db } = require("../../lib/infra/db");
const storage = require("../../lib/infra/storage");

const ready = db.migrate.latest().then(() => storage.init());

module.exports = { ready, tmpDir };
