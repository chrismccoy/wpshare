const { ready } = require("./helpers/setup");
const { test, before, after } = require("node:test");
const assert = require("node:assert");
const yauzl = require("yauzl");
const yazl = require("yazl");
const { db } = require("../lib/infra/db");
const { readZip, buildZip, ZipError } = require("../lib/infra/zip");
const { extractPackage, repackPackage } = require("../lib/package/extract");
const { renderPackage } = require("../lib/package/render");
const { linkPaths } = require("../lib/package/links");
const { timeLeft } = require("../lib/format");
const { makeZip } = require("./helpers/makeZip");

before(() => ready);
after(() => db.destroy());

const limits = {
  maxEntries: 2000,
  maxRawEntries: 50000,
  maxUnzippedBytes: 25_000_000,
  maxFileBytes: 5_000_000,
};
const rules = {
  ...limits,
  alwaysIgnoredDirs: [".git"],
  dependencyDirs: { vendor: "composer.json" },
  maxDsStoreBytes: 65536,
};

const rejectsWith = (buf, code, name) =>
  assert.rejects(
    () => readZip(buf, limits),
    (err) =>
      err instanceof ZipError &&
      err.code === code &&
      (name === undefined || err.detail.name === name),
  );

const yazlZip = (files) =>
  new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile();
    for (const f of files)
      zip.addBuffer(Buffer.from(f.data), f.name, { mode: f.mode });
    zip.end();
    const chunks = [];
    zip.outputStream
      .on("data", (c) => chunks.push(c))
      .on("end", () => resolve(Buffer.concat(chunks)))
      .on("error", reject);
  });

const rawModes = (buf) =>
  new Promise((resolve, reject) => {
    yauzl.fromBuffer(buf, { lazyEntries: true }, (err, zipfile) => {
      if (err) return reject(err);
      const modes = {};
      zipfile.on("entry", (e) => {
        modes[e.fileName] = e.externalFileAttributes >>> 16;
        zipfile.readEntry();
      });
      zipfile.on("end", () => resolve(modes));
      zipfile.on("error", reject);
      zipfile.readEntry();
    });
  });

const rawNameZip = (nameBytes, { utf8Flag }) => {
  const placeholder = "N".repeat(nameBytes.length);
  const buf = makeZip([{ name: placeholder, data: "x" }]);
  let at = buf.indexOf(placeholder);
  while (at !== -1) {
    nameBytes.copy(buf, at);
    at = buf.indexOf(placeholder, at + 1);
  }
  const flag = utf8Flag ? 0x0800 : 0;
  buf.writeUInt16LE(flag, 6);
  buf.writeUInt16LE(
    flag,
    buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 8,
  );
  return buf;
};

test("bug 3: names with C1, zero-width, separator, word-joiner or BOM characters are UNSAFE_PATH", async () => {
  for (const ch of ["\u0085", "\u009f", "​", "‏", " ", " ", "⁠", "⁥", "﻿"]) {
    const name = `style${ch}.css`;
    await rejectsWith(makeZip([{ name, data: "x" }]), "UNSAFE_PATH", name);
  }
});

test("bug 3: ordinary non-ASCII names are still accepted", async () => {
  const files = await readZip(
    makeZip([{ name: "café/naïve-日本.txt", data: "x" }]),
    limits,
  );
  assert.deepStrictEqual(
    files.map((f) => f.name),
    ["café/naïve-日本.txt"],
  );
});

test("bug 4: readZip drops setuid, setgid and sticky bits and keeps the permission bits", async () => {
  const buf = await yazlZip([
    { name: "suid.sh", data: "x", mode: 0o104755 },
    { name: "sgid.sh", data: "x", mode: 0o102750 },
    { name: "sticky.txt", data: "x", mode: 0o101644 },
    { name: "plain.txt", data: "x", mode: 0o100600 },
  ]);
  const modes = Object.fromEntries(
    (await readZip(buf, limits)).map((f) => [f.name, f.mode]),
  );
  assert.deepStrictEqual(modes, {
    "suid.sh": 0o100755,
    "sgid.sh": 0o100750,
    "sticky.txt": 0o100644,
    "plain.txt": 0o100600,
  });
});

test("bug 4: buildZip never writes setuid, setgid or sticky bits", async () => {
  const out = await buildZip([
    { name: "a.sh", data: Buffer.from("x"), mtime: new Date(), mode: 0o107777 },
    { name: "b.txt", data: Buffer.from("x"), mtime: new Date(), mode: 0 },
  ]);
  const modes = await rawModes(out);
  assert.strictEqual(modes["a.sh"], 0o100777);
  assert.strictEqual(modes["b.txt"] & 0o7000, 0);
});

test("bug 4: an extracted and repacked upload carries no special mode bits", async () => {
  const upload = await yazlZip([
    { name: "style.css", data: "/*\nTheme Name: T\n*/", mode: 0o104755 },
    { name: ".git/HEAD", data: "x", mode: 0o100644 },
  ]);
  const { files, trimmed } = await extractPackage(upload, rules);
  assert.strictEqual(trimmed, true);
  const modes = await rawModes(await repackPackage(files));
  assert.deepStrictEqual(modes, { "style.css": 0o100755 });
});

test("bug 21: a file and a folder with the same name are DUPLICATE_PATH, in either order and any case", async () => {
  await rejectsWith(
    makeZip([
      { name: "a", data: "x" },
      { name: "a/b", data: "y" },
    ]),
    "DUPLICATE_PATH",
    "a/b",
  );
  await rejectsWith(
    makeZip([
      { name: "a/b", data: "y" },
      { name: "a", data: "x" },
    ]),
    "DUPLICATE_PATH",
    "a",
  );
  await rejectsWith(
    makeZip([
      { name: "Inc", data: "x" },
      { name: "inc/deep/c.php", data: "y" },
    ]),
    "DUPLICATE_PATH",
    "inc/deep/c.php",
  );
  await rejectsWith(
    makeZip([
      { name: "x/y/z", data: "y" },
      { name: "X/Y", data: "x" },
    ]),
    "DUPLICATE_PATH",
    "X/Y",
  );
});

test("bug 21: similar but distinct file and folder names are still accepted", async () => {
  const files = await readZip(
    makeZip([
      { name: "a/", dir: true },
      { name: "a/b", data: "y" },
      { name: "a.txt", data: "x" },
      { name: "ab/c", data: "z" },
      { name: "a/bc", data: "w" },
    ]),
    limits,
  );
  assert.deepStrictEqual(
    files.map((f) => f.name),
    ["a/b", "a.txt", "ab/c", "a/bc"],
  );
});

test("bug 38: a legacy CP437 name (bit 11 clear) is decoded instead of rejected", async () => {
  const name = Buffer.concat([
    Buffer.from("caf"),
    Buffer.from([0x82]),
    Buffer.from("/gr"),
    Buffer.from([0x81, 0xe1]),
    Buffer.from("e"),
    Buffer.from([0x9c]),
    Buffer.from(".txt"),
  ]);
  const files = await readZip(rawNameZip(name, { utf8Flag: false }), limits);
  assert.deepStrictEqual(
    files.map((f) => f.name),
    ["café/grüße£.txt"],
  );
});

test("bug 38: a name without bit 11 that is valid UTF-8 keeps its UTF-8 reading", async () => {
  const files = await readZip(
    rawNameZip(Buffer.from("café.txt"), { utf8Flag: false }),
    limits,
  );
  assert.deepStrictEqual(
    files.map((f) => f.name),
    ["café.txt"],
  );
});

test("bug 38: legacy names keep the existing safety checks and error codes", async () => {
  await rejectsWith(
    rawNameZip(Buffer.from([0x61, 0x01, 0x62]), { utf8Flag: false }),
    "UNSAFE_PATH",
  );
  await rejectsWith(
    rawNameZip(Buffer.from("../x"), { utf8Flag: false }),
    "UNSAFE_PATH",
    "../x",
  );
  await rejectsWith(
    rawNameZip(Buffer.from("a\\b"), { utf8Flag: false }),
    "UNSAFE_PATH",
    "a\\b",
  );
  await rejectsWith(
    rawNameZip(Buffer.from([0x63, 0x82, 0x64]), { utf8Flag: true }),
    "UNSAFE_PATH",
  );
});

test("bug 39: Windows-1252 text files get a decoded preview and keep their bytes", async () => {
  const css = Buffer.from(
    '/*\nTheme Name: Caf\xe9 \x80\n*/\nbody{content:"\x93q\x94"}\n',
    "latin1",
  );
  const php = Buffer.from("<?php\n// R\xe9sum\xe9\n", "latin1");
  const { files } = await extractPackage(
    makeZip([
      { name: "style.css", data: css },
      { name: "inc/a.php", data: php },
    ]),
    rules,
  );
  const by = Object.fromEntries(files.map((f) => [f.path, f]));
  assert.strictEqual(by["style.css"].binary, false);
  assert.strictEqual(by["inc/a.php"].binary, false);
  assert.ok(
    by["style.css"].data.equals(css),
    "stored bytes must stay byte-identical",
  );

  const { manifest, rendered } = renderPackage(files, {
    maxPreviewBytes: 1000,
    maxPreviewTotalBytes: 10000,
    pinnedPath: "style.css",
  });
  assert.strictEqual(
    manifest.find((e) => e.path === "style.css").preview,
    "text",
  );
  assert.strictEqual(
    rendered["style.css"].raw,
    '/*\nTheme Name: Café €\n*/\nbody{content:"“q”"}\n',
  );
  assert.strictEqual(rendered["inc/a.php"].raw, "<?php\n// Résumé\n");

  const repacked = await readZip(await repackPackage(files), limits);
  assert.ok(repacked.find((f) => f.name === "style.css").data.equals(css));
});

test("bug 39: non-UTF-8 files without NUL bytes stay binary unless they are a known text type with plausible text", async () => {
  const { files } = await extractPackage(
    makeZip([
      { name: "style.css", data: "/*\nTheme Name: T\n*/" },
      {
        name: "img.png",
        data: Buffer.from([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff,
        ]),
      },
      { name: "blob.bin", data: Buffer.from([0xff, 0xfe, 0x41]) },
      { name: "noext", data: Buffer.from([0xe9, 0x41]) },
      { name: "ctl.php", data: Buffer.from([0x3c, 0x3f, 0x01, 0x02, 0xe9]) },
      { name: "undef.js", data: Buffer.from([0x61, 0x81, 0x8d]) },
      { name: "nul.css", data: Buffer.from([0x61, 0x00, 0xe9]) },
    ]),
    rules,
  );
  const by = Object.fromEntries(files.map((f) => [f.path, f.binary]));
  assert.deepStrictEqual(by, {
    "style.css": false,
    "img.png": true,
    "blob.bin": true,
    noext: true,
    "ctl.php": true,
    "undef.js": true,
    "nul.css": true,
  });
});

test("bug 40: timeLeft rounds up into the next unit at unit boundaries", () => {
  const inFuture = (seconds) => timeLeft(Date.now() + seconds * 1000);
  assert.strictEqual(inFuture(59.6), "1 minute");
  assert.strictEqual(inFuture(3599.5), "1 hour");
  assert.strictEqual(inFuture(86399.5), "1 day");
  assert.strictEqual(inFuture(364.9 * 86400), "1 year");
  assert.strictEqual(inFuture(30 * 60), "30 minutes");
  assert.strictEqual(inFuture(5 * 3600 + 10), "5 hours");
  assert.strictEqual(inFuture(200 * 86400 + 10), "200 days");
});

test("bug 40: timeLeft uses the singular for one year", () => {
  const inFuture = (seconds) => timeLeft(Date.now() + seconds * 1000 + 500);
  assert.strictEqual(inFuture(365 * 86400), "1 year");
  assert.strictEqual(inFuture(1.5 * 365 * 86400), "1.5 years");
  assert.strictEqual(inFuture(2 * 365 * 86400), "2.0 years");
});

test("bug 40: timeLeft does not throw on NaN", () => {
  assert.doesNotThrow(() => timeLeft(NaN));
  assert.strictEqual(timeLeft(NaN), "expired");
  assert.strictEqual(timeLeft(undefined), "expired");
});

test("bug 44: linkPaths builds its regex once per package folder, not once per file", () => {
  const all = [];
  for (let i = 0; i < 300; i++) all.push(`inc/f${i}.php`);
  all.push("readme.md");

  const OriginalRegExp = RegExp;
  let built = 0;
  global.RegExp = new Proxy(OriginalRegExp, {
    construct(target, args) {
      built++;
      return new target(...args);
    },
  });
  let outputs;
  try {
    outputs = all.map((p) =>
      linkPaths(`see f1.php and inc/f2.php and readme.md in ${p}`, p, all),
    );
  } finally {
    global.RegExp = OriginalRegExp;
  }
  assert.ok(built <= 2, `RegExp built ${built} times for ${all.length} files`);

  all.forEach((p, i) => {
    assert.strictEqual(
      outputs[i],
      linkPaths(`see f1.php and inc/f2.php and readme.md in ${p}`, p, [...all]),
    );
  });
  assert.ok(outputs[0].includes('<a data-path="inc/f1.php"'));
  assert.ok(outputs[0].includes('<a data-path="inc/f2.php"'));
});
