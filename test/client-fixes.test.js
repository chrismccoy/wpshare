const fs = require("fs");
const path = require("path");
const { test } = require("node:test");
const assert = require("node:assert");
const { JSDOM, VirtualConsole } = require("jsdom");

const source = (...parts) =>
  fs.readFileSync(path.join(__dirname, "..", ...parts), "utf8");

const ADMIN_JS = source("public", "js", "admin.js");
const UPLOAD_JS = source("public", "js", "upload.js");
const PACKAGE_JS = source("public", "js", "package.js");
const FILES_JS = source("lib", "shared", "files.js");

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const afterFade = () => sleep(300);

const withTimeout = (promise, ms = 2000) =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms),
    ),
  ]);

const page = (body, { head = "", bodyAttrs = "" } = {}) => {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (err) => errors.push(err));
  const dom = new JSDOM(
    `<!doctype html><html><head>${head}</head><body ${bodyAttrs}>${body}</body></html>`,
    { runScripts: "outside-only", url: "http://localhost/", virtualConsole },
  );
  return { window: dom.window, errors };
};

const CSRF_META = '<meta name="csrf-token" content="tok">';

const row = (id) => `
    <tr data-row-id="${id}"><td><div>
      <button class="delete-btn text-red-400 hover:bg-red-500/10" data-id="${id}">Delete</button>
    </div></td></tr>`;

const adminBody = ({ total, ids, trash = true }) => `
  ${trash ? '<button id="trashAllBtn" class="text-red-400 hover:bg-red-500/10">Trash all</button>' : ""}
  <span id="packageCount">${total} total</span>
  <div data-package-table><table><tbody>${ids.map(row).join("")}</tbody></table></div>
  <div data-pagination>pages</div>
  <template id="emptyStateTpl"><p>No packages yet.</p></template>`;

const loadAdmin = (opts, route) => {
  const { window, errors } = page(adminBody(opts), { head: CSRF_META });
  const calls = [];
  window.fetch = (url, init) => {
    calls.push({ url, init });
    return route(url, init);
  };
  window.eval(ADMIN_JS);
  const doc = window.document;
  return {
    window,
    doc,
    errors,
    calls,
    trash: doc.getElementById("trashAllBtn"),
  };
};

const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

const navigationErrors = (errors) =>
  errors.filter((e) => /navigation/i.test(e.message));
const otherErrors = (errors) =>
  errors.filter((e) => !/navigation/i.test(e.message));

test("bug 25: a delete that finishes after 'Trash all' does not show '-1 total'", async () => {
  const pending = deferred();
  const { doc, errors, calls, trash } = loadAdmin(
    { total: 2, ids: [5, 6] },
    (url) =>
      url === "/admin/packages/5"
        ? pending.promise
        : Promise.resolve({ ok: true, status: 204 }),
  );
  const btn = doc.querySelector('.delete-btn[data-id="5"]');
  btn.click();
  btn.click();
  trash.click();
  trash.click();
  await flush();
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(doc.getElementById("packageCount").textContent, "0 total");

  pending.resolve({ ok: true, status: 204 });
  await withTimeout(pending.promise);
  await afterFade();
  assert.strictEqual(doc.getElementById("packageCount").textContent, "0 total");
  assert.deepStrictEqual(
    errors.map((e) => e.message),
    [],
  );
});

test("bug 25: a row fade that ends after 'Trash all' does not throw", async () => {
  const { doc, errors, trash } = loadAdmin(
    { total: 1, ids: [5] },
    async () => ({
      ok: true,
      status: 204,
    }),
  );
  const btn = doc.querySelector('.delete-btn[data-id="5"]');
  btn.click();
  btn.click();
  await flush();
  trash.click();
  trash.click();
  await flush();
  assert.strictEqual(doc.querySelector("[data-package-table]"), null);
  await afterFade();
  assert.deepStrictEqual(
    errors.map((e) => e.message),
    [],
  );
  assert.strictEqual(doc.getElementById("packageCount").textContent, "0 total");
  assert.strictEqual(
    doc.body.textContent.match(/No packages yet\./g).length,
    1,
  );
});

test("bug 26: deleting the last row on a page does not claim there are no packages", async () => {
  const { doc, errors } = loadAdmin({ total: 3, ids: [5] }, async () => ({
    ok: true,
    status: 204,
  }));
  const btn = doc.querySelector(".delete-btn");
  btn.click();
  btn.click();
  await flush();
  await afterFade();
  assert.strictEqual(doc.getElementById("packageCount").textContent, "2 total");
  assert.ok(
    !doc.body.textContent.includes("No packages yet."),
    "false empty state shown",
  );
  assert.strictEqual(
    navigationErrors(errors).length,
    1,
    "expected a page load",
  );
  assert.deepStrictEqual(
    otherErrors(errors).map((e) => e.message),
    [],
  );
});

test("bug 26: deleting the very last package still shows the empty state", async () => {
  const { doc, errors } = loadAdmin({ total: 1, ids: [5] }, async () => ({
    ok: true,
    status: 204,
  }));
  const btn = doc.querySelector(".delete-btn");
  btn.click();
  btn.click();
  await flush();
  await afterFade();
  assert.ok(doc.body.textContent.includes("No packages yet."));
  assert.deepStrictEqual(
    errors.map((e) => e.message),
    [],
  );
});

test("bug 27: a failed delete drops the confirm background and restores the hover class", async () => {
  for (const which of ["row", "trash"]) {
    const { doc, trash } = loadAdmin({ total: 1, ids: [5] }, async () => ({
      ok: false,
      status: 500,
    }));
    const btn = which === "row" ? doc.querySelector(".delete-btn") : trash;
    btn.click();
    assert.ok(
      btn.classList.contains("bg-red-500/10"),
      `${which}: confirm styling applied`,
    );
    btn.click();
    await flush();
    assert.strictEqual(btn.disabled, false, which);
    assert.ok(
      !btn.classList.contains("bg-red-500/10"),
      `${which}: confirm background kept`,
    );
    assert.ok(
      btn.classList.contains("hover:bg-red-500/10"),
      `${which}: hover class missing`,
    );
  }
});

test("bug 28: a failed delete shows the JSON error body", async () => {
  const { doc } = loadAdmin({ total: 1, ids: [5], trash: false }, async () => ({
    ok: false,
    status: 400,
    json: async () => ({ error: "Invalid ID" }),
  }));
  const btn = doc.querySelector(".delete-btn");
  btn.click();
  btn.click();
  await flush();
  assert.strictEqual(btn.textContent, "Invalid ID");
});

test("bug 28: a network error says so instead of 'Error'", async () => {
  for (const which of ["row", "trash"]) {
    const { doc, trash } = loadAdmin({ total: 1, ids: [5] }, async () => {
      throw new TypeError("Failed to fetch");
    });
    const btn = which === "row" ? doc.querySelector(".delete-btn") : trash;
    btn.click();
    btn.click();
    await flush();
    assert.match(btn.textContent, /network/i, which);
  }
});

test("bug 28: a non-JSON failure body still gets a label", async () => {
  const { doc } = loadAdmin({ total: 1, ids: [5], trash: false }, async () => ({
    ok: false,
    status: 502,
    json: async () => {
      throw new SyntaxError("Unexpected token <");
    },
  }));
  const btn = doc.querySelector(".delete-btn");
  btn.click();
  btn.click();
  await flush();
  assert.strictEqual(btn.textContent, "Error");
  assert.strictEqual(btn.disabled, false);
});

class FakeXhr {
  constructor() {
    this.listeners = {};
    this.upload = { addEventListener() {} };
    this.status = 0;
    this.responseText = "";
    FakeXhr.instances.push(this);
  }

  open() {}

  setRequestHeader() {}

  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }

  send(body) {
    this.body = body;
  }

  fire(type) {
    for (const fn of this.listeners[type] ?? []) fn();
  }
}
FakeXhr.instances = [];

const UPLOAD_BODY = `<div id="dropzone"><input id="fileInput" type="file"></div>
  <div id="status" class="hidden"><span id="fileName"></span><span id="fileSize"></span></div>
  <span id="ready" class="hidden"></span>
  <button id="submitBtn" disabled>Upload</button>
  <div id="progressWrap" class="hidden"><div id="progress"></div></div>
  <p id="error" class="hidden"></p>
  <p id="expiryHint"></p>
  <input type="radio" name="expiry" value="7d" data-hint="7 days" checked>`;

const loadUploadPage = ({
  files = true,
  bodyAttrs = 'data-max-bytes="1000000" data-upload-url="/upload"',
} = {}) => {
  const { window, errors } = page(UPLOAD_BODY, { head: CSRF_META, bodyAttrs });
  FakeXhr.instances = [];
  window.XMLHttpRequest = FakeXhr;
  if (files) window.eval(FILES_JS);
  let thrown = null;
  try {
    window.eval(UPLOAD_JS);
  } catch (err) {
    thrown = err;
  }
  return { window, errors, thrown, doc: window.document };
};

const dropFile = (window, name = "s.zip", size = 3) => {
  const drop = new window.Event("drop", { cancelable: true });
  drop.dataTransfer = { files: [new window.File(["x".repeat(size)], name)] };
  window.document.getElementById("dropzone").dispatchEvent(drop);
};

test("bug 29: the upload request has a timeout, so the timeout handler can fire", () => {
  const { window, doc, thrown } = loadUploadPage();
  assert.strictEqual(thrown, null);
  dropFile(window);
  doc.getElementById("submitBtn").click();
  assert.strictEqual(FakeXhr.instances.length, 1);
  const { timeout } = FakeXhr.instances[0];
  assert.ok(
    Number.isFinite(timeout) && timeout > 0,
    `request.timeout is ${timeout}`,
  );
});

test("bug 30: a missing wpshareFiles global shows a load error instead of throwing", () => {
  const { doc, thrown, errors } = loadUploadPage({ files: false });
  assert.strictEqual(thrown, null, thrown && thrown.message);
  assert.deepStrictEqual(errors, []);
  const error = doc.getElementById("error");
  assert.ok(!error.classList.contains("hidden"), "no error shown");
  assert.match(error.textContent, /reload/i);
  assert.strictEqual(doc.getElementById("submitBtn").disabled, true);
});

test("bug 30: a missing data-max-bytes is reported instead of skipping the size check", () => {
  const { window, doc, thrown } = loadUploadPage({
    bodyAttrs: 'data-upload-url="/upload"',
  });
  assert.strictEqual(thrown, null, thrown && thrown.message);
  const error = doc.getElementById("error");
  assert.ok(!error.classList.contains("hidden"), "no error shown");
  assert.match(error.textContent, /reload/i);
  dropFile(window, "big.zip", 5000);
  assert.strictEqual(
    doc.getElementById("submitBtn").disabled,
    true,
    "oversize file accepted",
  );
});

test("bug 31: a 403 on upload tells the user to reload the page", () => {
  const { window, doc } = loadUploadPage();
  dropFile(window);
  doc.getElementById("submitBtn").click();
  const request = FakeXhr.instances[0];
  request.status = 403;
  request.responseText = JSON.stringify({
    error: "You do not have permission to perform this action.",
  });
  request.fire("load");
  const error = doc.getElementById("error");
  assert.ok(!error.classList.contains("hidden"));
  assert.match(error.textContent, /reload/i, error.textContent);
});

test("a 403 from the IP allow-list says the address may not upload, not that the session expired", () => {
  const { window, doc } = loadUploadPage();
  dropFile(window);
  doc.getElementById("submitBtn").click();
  const request = FakeXhr.instances[0];
  request.status = 403;
  request.responseText = JSON.stringify({ error: "Forbidden" });
  request.fire("load");
  const error = doc.getElementById("error");
  assert.ok(!error.classList.contains("hidden"));
  assert.match(error.textContent, /not allowed to upload/i, error.textContent);
  assert.doesNotMatch(error.textContent, /session/i, error.textContent);
});

test("bug 32: links between files work when another <pre> comes before the viewer", () => {
  const { window, errors } = page(`
    <header></header>
    <pre id="otherPre">unrelated</pre>
    <div id="packageBar">
      <button id="copyLinkBtn" data-share-url="http://x/p/k">Copy</button>
      <button id="downloadBtn" data-zip-url="/p/k.zip" data-download-name="k.zip">Get</button>
    </div>
    <section id="viewer">
      <div id="breadcrumb"></div><span id="langBadge"></span><span id="lineCount"></span>
      <button id="copyFileBtn"></button><button id="rawBtn"></button>
      <pre><code>
        <div class="file-pane" data-path="a.php" data-preview="text" data-lang="php" data-lines="1"><a href="#b" data-path="b.php">b</a></div>
        <div class="file-pane" data-path="b.php" data-preview="text" data-lang="php" data-lines="2"></div>
      </code></pre>
    </section>
    <div id="rawModal"><span id="rawName"></span><textarea id="rawText"></textarea>
      <button id="rawClose"></button></div>
    <div id="toast" class="hidden-toast"><span id="toastMsg"></span></div>`);
  window.ResizeObserver = class {
    observe() {}
  };
  window.Element.prototype.scrollIntoView = () => {};
  window.eval(PACKAGE_JS);
  const doc = window.document;
  const link = doc.querySelector("a[data-path]");
  const click = new window.MouseEvent("click", {
    bubbles: true,
    cancelable: true,
  });
  link.dispatchEvent(click);
  assert.strictEqual(click.defaultPrevented, true, "link was followed");
  assert.strictEqual(doc.getElementById("breadcrumb").textContent, "b.php");
  assert.ok(
    doc
      .querySelector('.file-pane[data-path="b.php"]')
      .classList.contains("active"),
  );
  assert.deepStrictEqual(errors, []);
});

test("bug 43: formatMb rounds fractional limits", () => {
  const { formatMb } = require("../lib/shared/files");
  assert.strictEqual(formatMb(10_000_000), "10 MB");
  assert.strictEqual(formatMb(256_000), "0.256 MB");
  assert.strictEqual(formatMb(1_234_567), "1.235 MB");
  assert.strictEqual(formatMb(52_428_800), "52.429 MB");
  assert.strictEqual(formatMb(1_500_000), "1.5 MB");
});
