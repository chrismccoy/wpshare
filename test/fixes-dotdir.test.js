const fs = require("fs");
const os = require("os");
const path = require("path");

const dotParent = fs.mkdtempSync(path.join(os.tmpdir(), "wpshare-dot-"));
const dotDir = path.join(dotParent, ".hidden");
fs.mkdirSync(dotDir);
process.env.TMPDIR = dotDir;
process.on("exit", () =>
  fs.rmSync(dotParent, { recursive: true, force: true }),
);

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const request = require("supertest");
const { ready } = require("./helpers/setup");
const app = require("../server");
const { db } = require("../lib/infra/db");
const { makeZip } = require("./helpers/makeZip");

before(() => ready);
after(() => db.destroy());

test("bug 10: zip downloads work when UPLOAD_DIR is inside a dot-folder", async () => {
  assert.ok(process.env.UPLOAD_DIR.includes(`${path.sep}.hidden${path.sep}`));
  const agent = request.agent(app);
  const page = await agent.get("/");
  const token = /name="csrf-token" content="([^"]+)"/.exec(page.text)[1];
  const zipBuf = makeZip([
    { name: "a.php", data: "<?php\n/**\n * Plugin Name: dot\n */\n" },
  ]);
  const up = await agent
    .post("/upload")
    .set("x-csrf-token", token)
    .set("Accept", "application/json")
    .field("expiry", "7d")
    .attach("file", zipBuf, "dot.zip");
  assert.strictEqual(up.status, 201);
  const zip = await agent
    .get(`${up.body.url}.zip`)
    .buffer(true)
    .parse((r, cb) => {
      const chunks = [];
      r.on("data", (c) => chunks.push(c));
      r.on("end", () => cb(null, Buffer.concat(chunks)));
    });
  assert.strictEqual(zip.status, 200);
  assert.ok(zip.body.equals(zipBuf));
});
