const fs = require("fs");
const path = require("path");
const { test } = require("node:test");
const assert = require("node:assert");
const { JSDOM } = require("jsdom");
const { renderPackage } = require("../lib/package/render");
const { extractPackage } = require("../lib/package/extract");
const { makeZip } = require("./helpers/makeZip");

const LIMITS = { maxPreviewBytes: 256_000, maxPreviewTotalBytes: 2_000_000 };
const ZIP_RULES = {
  maxEntries: 100,
  maxRawEntries: 1000,
  maxUnzippedBytes: 10_000_000,
  maxFileBytes: 1_000_000,
  maxDsStoreBytes: 65_536,
  alwaysIgnoredDirs: [],
  dependencyDirs: {},
};

test("bug 39 follow-up: manifest entries record the encoding of each text preview", async () => {
  const latin = Buffer.from([
    0x3c, 0x3f, 0x70, 0x68, 0x70, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x0a,
  ]);
  const zip = makeZip([
    { name: "a.php", data: "<?php echo 1;\n" },
    { name: "b.php", data: latin },
  ]);
  const { files } = await extractPackage(zip, ZIP_RULES);
  const { manifest } = renderPackage(files, { ...LIMITS, pinnedPath: "a.php" });
  const byPath = Object.fromEntries(manifest.map((e) => [e.path, e]));
  assert.strictEqual(byPath["b.php"].preview, "text");
  assert.strictEqual(byPath["a.php"].encoding, "UTF-8");
  assert.strictEqual(byPath["b.php"].encoding, "Windows-1252");
});

test("bug 39 follow-up: the status bar shows the selected file's encoding", () => {
  const dom = new JSDOM(
    `<!doctype html><body><header></header>
    <div id="packageBar"><button id="copyLinkBtn" data-share-url="x"></button>
      <button id="downloadBtn" data-zip-url="/p/k.zip" data-download-name="k.zip"></button></div>
    <section id="viewer"><div id="breadcrumb"></div><span id="langBadge"></span>
      <span id="lineCount"></span><button id="copyFileBtn"></button><button id="rawBtn"></button>
      <pre><code>
        <div class="file-pane active" data-path="a.php" data-preview="text" data-lang="php" data-lines="1" data-encoding="UTF-8"></div>
        <div class="file-pane" data-path="b.php" data-preview="text" data-lang="php" data-lines="1" data-encoding="Windows-1252"></div>
        <div class="file-pane" data-path="c.php" data-preview="text" data-lang="php" data-lines="1" data-encoding=""></div>
      </code></pre>
      <span id="encodingLabel" data-default="UTF-8">UTF-8</span></section>
    <button class="tree-file" data-path="b.php"></button><button class="tree-file" data-path="c.php"></button>
    <div id="rawModal"><span id="rawName"></span><textarea id="rawText"></textarea><button id="rawClose"></button></div>
    <div id="toast"><span id="toastMsg"></span></div></body>`,
    { runScripts: "outside-only", url: "http://localhost/" },
  );
  const { window } = dom;
  window.ResizeObserver = class {
    observe() {}
  };
  window.Element.prototype.scrollIntoView = () => {};
  window.eval(
    fs.readFileSync(
      path.join(__dirname, "..", "public", "js", "package.js"),
      "utf8",
    ),
  );
  const label = window.document.getElementById("encodingLabel");
  window.document.querySelector('.tree-file[data-path="b.php"]').click();
  assert.strictEqual(label.textContent, "Windows-1252");
  window.document.querySelector('.tree-file[data-path="c.php"]').click();
  assert.strictEqual(label.textContent, "UTF-8");
});
