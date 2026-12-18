require("./helpers/setup");

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const { ready } = require("./helpers/setup");
const { db } = require("../lib/infra/db");
const storage = require("../lib/infra/storage");
const packageRepository = require("../repositories/package");
const service = require("../services/package");
const { makeZip } = require("./helpers/makeZip");

before(() => ready);
after(() => db.destroy());

const PLUGIN = "<?php\n/**\n * Plugin Name: fix-plugin\n */\n";

const make = (expiry = "7d") =>
  service.createPackage({
    buffer: makeZip([{ name: "fix.php", data: Buffer.from(PLUGIN) }]),
    originalName: "fix.zip",
    expiry,
  });

const withStub = async (obj, name, stub, fn) => {
  const original = obj[name];
  obj[name] = stub(original);
  try {
    return await fn();
  } finally {
    obj[name] = original;
  }
};

const captureErrors = async (fn) => {
  const lines = [];
  const original = console.error;
  console.error = (...args) => lines.push(args.join(" "));
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return lines;
};

test("bug 11: deleteAll keeps a package inserted while it runs", async () => {
  await db("packages").del();
  await make();
  let late;
  const hook =
    (original) =>
    async (...args) => {
      const result = await original(...args);
      if (!late) late = await make();
      return result;
    };
  await withStub(packageRepository, "allStorageNames", hook, () =>
    withStub(
      packageRepository,
      "allRefs",
      (original) => (original ? hook(original) : original),
      () => service.deleteAll(),
    ),
  );
  assert.ok(late, "a package was inserted mid-way");
  assert.ok(
    await packageRepository.findById(late.id),
    "the late package's row survives",
  );
});

test("bug 12: one failing directory removal does not abort deleteAll", async () => {
  await db("packages").del();
  const a = await make();
  const b = await make();
  const removed = [];
  const lines = await captureErrors(() =>
    withStub(
      storage,
      "remove",
      () => async (name) => {
        if (name === a.storageName) throw new Error("busy");
        removed.push(name);
      },
      () => service.deleteAll(),
    ),
  );
  assert.ok(
    removed.includes(b.storageName),
    "the other directory was still removed",
  );
  assert.ok(
    lines.some((l) => l.includes("busy")),
    "the failure is logged",
  );
  await storage.remove(a.storageName);
});

test("bug 12: one failing directory removal does not abort deleteExpired", async () => {
  await db("packages").del();
  const a = await make();
  const b = await make();
  await db("packages").update({ expires_at: Date.now() - 1000 });
  const removed = [];
  let count;
  await captureErrors(() =>
    withStub(
      storage,
      "remove",
      () => async (name) => {
        if (name === a.storageName) throw new Error("busy");
        removed.push(name);
      },
      async () => {
        count = await service.deleteExpired();
      },
    ),
  );
  assert.strictEqual(count, 2);
  assert.ok(removed.includes(b.storageName));
  await storage.remove(a.storageName);
});

test("bug 13: a failed cleanup does not hide the insert error", async () => {
  await withStub(
    packageRepository,
    "insert",
    () => async () => {
      throw new Error("insert failed");
    },
    () =>
      withStub(
        storage,
        "remove",
        () => async () => {
          throw new Error("remove failed");
        },
        async () => {
          await captureErrors(() => assert.rejects(make(), /insert failed/));
        },
      ),
  );
});

test("bug 14: a failed delete of an expired package is logged", async () => {
  const pkg = await make();
  await db("packages")
    .where("id", pkg.id)
    .update({ expires_at: Date.now() - 1000 });
  const lines = await captureErrors(() =>
    withStub(
      storage,
      "remove",
      () => async () => {
        throw new Error("locked dir");
      },
      () => assert.rejects(service.findLiveByKey(pkg.key), /expired/),
    ),
  );
  assert.ok(
    lines.some((l) => l.includes("locked dir")),
    `logged: ${JSON.stringify(lines)}`,
  );
});
