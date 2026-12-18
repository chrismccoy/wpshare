require("./helpers/setup");

const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const test = require("node:test");
const { before, after } = require("node:test");
const { ready } = require("./helpers/setup");
const { db } = require("../lib/infra/db");
const assert = require("node:assert");
const { createRateLimiter } = require("../middleware/rateLimit");
const { createCleanupJob } = require("../lib/infra/cleanup");
const { createStorage } = require("../lib/infra/storage");

before(() => ready);
after(() => db.destroy());

const fakeRes = () => {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.set = () => res;
  return res;
};

const hit = (limiter, ip, { status } = {}) => {
  const res = fakeRes();
  let outcome;
  limiter({ ip }, res, (err) => {
    outcome = err ?? null;
  });
  if (status !== undefined) {
    res.statusCode = status;
    res.emit("finish");
  }
  return outcome;
};

test("bug 6: the limiter keeps at most maxKeys keys", () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 1, maxKeys: 2 });
  assert.strictEqual(hit(limiter, "a"), null);
  assert.notStrictEqual(hit(limiter, "a"), null);
  hit(limiter, "b");
  hit(limiter, "c");
  assert.strictEqual(hit(limiter, "a"), null);
});

test("bug 7: a failures-only limiter does not count successful requests", () => {
  const limiter = createRateLimiter({
    windowMs: 60_000,
    max: 2,
    failuresOnly: true,
  });
  for (let i = 0; i < 5; i++)
    assert.strictEqual(hit(limiter, "x", { status: 302 }), null);
  assert.strictEqual(hit(limiter, "x", { status: 401 }), null);
  assert.strictEqual(hit(limiter, "x", { status: 401 }), null);
  assert.notStrictEqual(hit(limiter, "x", { status: 401 }), null);
});

test("bug 5: a warning is logged once when X-Forwarded-For arrives with trust proxy off", () => {
  const { createProxyWarning } = require("../middleware/proxyWarning");
  const warnings = [];
  const logger = { warn: (...args) => warnings.push(args.join(" ")) };
  const check = createProxyWarning({ trustProxy: 0, logger });
  const req = {
    get: (name) =>
      name.toLowerCase() === "x-forwarded-for" ? "1.2.3.4" : undefined,
  };
  let nexts = 0;
  check(req, {}, () => nexts++);
  check(req, {}, () => nexts++);
  assert.strictEqual(nexts, 2);
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /TRUST_PROXY/);

  const quiet = [];
  createProxyWarning({ trustProxy: 1, logger: { warn: (m) => quiet.push(m) } })(
    req,
    {},
    () => {},
  );
  assert.strictEqual(quiet.length, 0);
});

test("bug 18: backoff after a failure never runs sooner than the normal interval", async () => {
  const realSetTimeout = global.setTimeout;
  const delays = [];
  const pending = [];
  global.setTimeout = (fn, ms) => {
    if (ms === undefined || ms === 0) return realSetTimeout(fn, ms);
    delays.push(ms);
    pending.push(fn);
    return { unref() {} };
  };
  try {
    const intervalMs = 60 * 60 * 1000;
    const job = createCleanupJob({
      intervalMs,
      logger: { info() {}, error() {} },
      tasks: [
        {
          label: "x",
          run: async () => {
            throw new Error("boom");
          },
        },
      ],
    });
    job.start();
    await pending.shift()();
    assert.ok(delays.length >= 2, "a retry was scheduled");
    assert.ok(
      delays[1] >= intervalMs,
      `retry delay ${delays[1]} is shorter than ${intervalMs}`,
    );
    job.stop();
  } finally {
    global.setTimeout = realSetTimeout;
  }
});

test("bug 19: sweepOrphans copes with a missing upload folder", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wpshare-sweep-"));
  const uploadDir = path.join(dir, "uploads");
  try {
    const storage = createStorage({ uploadDir, orphanGraceMs: 0 });
    await storage.init();
    fs.rmSync(uploadDir, { recursive: true, force: true });
    assert.strictEqual(await storage.sweepOrphans([]), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bug 13: a failed staging cleanup does not hide the write error", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wpshare-write-"));
  const { writeFile, rm } = fsp;
  try {
    const storage = createStorage({
      uploadDir: path.join(dir, "uploads"),
      orphanGraceMs: 0,
    });
    await storage.init();
    fsp.writeFile = async () => {
      throw new Error("disk full");
    };
    fsp.rm = async () => {
      throw new Error("rm failed");
    };
    await assert.rejects(
      storage.writePackage({
        zip: Buffer.alloc(1),
        manifest: [],
        rendered: {},
      }),
      /disk full/,
    );
  } finally {
    fsp.writeFile = writeFile;
    fsp.rm = rm;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
