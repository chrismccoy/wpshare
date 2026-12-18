const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const test = require("node:test");
const assert = require("node:assert");

const ROOT = path.join(__dirname, "..");

const VALID = {
  CSRF_SECRET: "a".repeat(32),
  SESSION_SECRET: "b".repeat(32),
  ADMIN_USERNAME: "admin",
  ADMIN_PASSWORD: "a-long-admin-password",
  DISPLAY_TIME_ZONE: "UTC",
};

const freshLoad = () => {
  for (const id of Object.keys(require.cache)) {
    if (id.startsWith(path.join(ROOT, "config") + path.sep))
      delete require.cache[id];
  }
  return require("../config/load");
};

test("bug 1: production refuses to start without PUBLIC_URL", () => {
  const { loadConfig } = freshLoad();
  assert.throws(
    () => loadConfig({ ...VALID, NODE_ENV: "production" }),
    /PUBLIC_URL/,
  );
  assert.doesNotThrow(() =>
    loadConfig({
      ...VALID,
      NODE_ENV: "production",
      PUBLIC_URL: "https://share.example.com",
    }),
  );
  assert.doesNotThrow(() => loadConfig(VALID));
});

test("bug 8: ADMIN_PASSWORD needs a minimum length", () => {
  const { loadConfig } = freshLoad();
  assert.throws(
    () => loadConfig({ ...VALID, ADMIN_PASSWORD: "pw" }),
    /ADMIN_PASSWORD/,
  );
  assert.doesNotThrow(() => loadConfig(VALID));
});

test("bug 41: DISPLAY_TIME_ZONE falls back to UTC when the runtime reports no zone", () => {
  const Original = Intl.DateTimeFormat;
  function NoZone(locale, options) {
    const real = new Original(locale, options);
    if (options?.timeZone) return real;
    return {
      resolvedOptions: () => ({
        ...real.resolvedOptions(),
        timeZone: undefined,
      }),
    };
  }
  Intl.DateTimeFormat = NoZone;
  try {
    const { loadConfig } = freshLoad();
    const { DISPLAY_TIME_ZONE, ...rest } = VALID;
    assert.strictEqual(loadConfig(rest).DISPLAY_TIME_ZONE, "UTC");
  } finally {
    Intl.DateTimeFormat = Original;
    freshLoad();
  }
});

test("bug 42: zip and preview limits are cross-checked", () => {
  const { loadConfig } = freshLoad();
  assert.throws(
    () => loadConfig({ ...VALID, MAX_ZIP_ENTRIES: "60000" }),
    /MAX_ZIP_ENTRIES/,
  );
  assert.throws(
    () =>
      loadConfig({ ...VALID, MAX_PREVIEW_MB: "3", MAX_PREVIEW_TOTAL_MB: "2" }),
    /MAX_PREVIEW_TOTAL_MB/,
  );
  assert.doesNotThrow(() =>
    loadConfig({ ...VALID, MAX_PREVIEW_MB: "2", MAX_PREVIEW_TOTAL_MB: "2" }),
  );
});

test("bug 47: requireOneOf reports the raw value", () => {
  const { createEnvReader } = require("../config/env");
  const { requireOneOf } = createEnvReader({ LEVEL: "Loud" });
  assert.throws(() => requireOneOf("LEVEL", ["info"], "info"), /LEVEL="Loud"/);
});

test("bug 48: dotenv is loaded once", () => {
  const dotenv = require("dotenv");
  const original = dotenv.config;
  let calls = 0;
  dotenv.config = (...args) => {
    calls += 1;
    return original.apply(dotenv, args);
  };
  const saved = {};
  for (const [name, value] of Object.entries(VALID)) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
  try {
    freshLoad();
    require("../config/db");
    require("../config");
    assert.strictEqual(calls, 1);
  } finally {
    dotenv.config = original;
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("bug 22: every `npm run` in package.json names an existing script", () => {
  const { scripts } = JSON.parse(
    fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
  );
  for (const [name, command] of Object.entries(scripts)) {
    for (const [, target] of command.matchAll(/npm run ([\w:-]+)/g)) {
      assert.ok(
        scripts[target],
        `script "${name}" runs missing script "${target}"`,
      );
    }
  }
});

test("bug 23: db:reset deletes the DB_PATH the app uses, loaded through .env", () => {
  const { scripts } = JSON.parse(
    fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
  );
  const expression = /node -e "(.*?)" &&/.exec(
    scripts["db:reset"].replace(/\\"/g, '"'),
  )[1];

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wpshare-reset-"));
  try {
    const target = path.join(dir, "configured.sqlite");
    const decoy = path.join(dir, "data", "db.sqlite");
    fs.writeFileSync(target, "x");
    fs.mkdirSync(path.dirname(decoy));
    fs.writeFileSync(decoy, "x");
    fs.writeFileSync(path.join(dir, ".env"), `DB_PATH=${target}\n`);

    const env = { ...process.env };
    delete env.DB_PATH;
    const script = expression.replace(
      /'\.\/config\/db'/,
      JSON.stringify(path.join(ROOT, "config", "db")),
    );
    execFileSync(process.execPath, ["-e", script], { cwd: dir, env });

    assert.ok(!fs.existsSync(target), "configured database should be deleted");
    assert.ok(fs.existsSync(decoy), "unrelated data/db.sqlite must survive");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bug 20: PRAGMA failures reach the pool's done callback", () => {
  const buildKnexConfig = require("../knexfile");
  const config = buildKnexConfig();
  const failure = new Error("journal failed");
  const conn = {
    serialize: (fn) => fn(),
    run: (sql, cb) => {
      if (!cb) return;
      setImmediate(() => cb(/journal_mode/.test(sql) ? failure : null));
    },
  };
  return new Promise((resolve, reject) => {
    config.pool.afterCreate(conn, (err) => {
      try {
        assert.strictEqual(err, failure);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  });
});

test("bug 50: packages has an index on created_at", async () => {
  const knex = require("knex");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wpshare-mig-"));
  const db = knex({
    client: "sqlite3",
    connection: { filename: path.join(dir, "db.sqlite") },
    useNullAsDefault: true,
    migrations: { directory: path.join(ROOT, "db") },
  });
  try {
    await db.migrate.latest();
    const indexes = await db.raw("PRAGMA index_list(packages)");
    const columns = [];
    for (const { name } of indexes) {
      const info = await db.raw(`PRAGMA index_info(${JSON.stringify(name)})`);
      columns.push(info.map((c) => c.name).join(","));
    }
    assert.ok(
      columns.includes("created_at"),
      `indexes: ${columns.join(" | ")}`,
    );
  } finally {
    await db.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
