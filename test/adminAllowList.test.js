const { test, before, after } = require("node:test");
const assert = require("node:assert");
const net = require("net");
const http = require("http");
const path = require("path");
const { spawn } = require("child_process");
const { ready, tmpDir } = require("./helpers/setup");
const { adminAllowList, guardPaths } = require("../middleware/adminAllowList");
const { makeZip } = require("./helpers/makeZip");
const { loadConfig } = require("../config/load");
const { db } = require("../lib/infra/db");

const SERVER = path.join(__dirname, "..", "server.js");

const valid = {
  CSRF_SECRET: "a".repeat(32),
  SESSION_SECRET: "b".repeat(32),
  ADMIN_USERNAME: "admin",
  ADMIN_PASSWORD: "p".repeat(12),
};

const LOGIN = "/admin/login";
const ADMIN_PATHS = [
  ["GET", "/admin", false],
  ["GET", "/admin/page/2", false],
  ["POST", "/admin/login", false],
  ["POST", "/admin/logout", false],
  ["DELETE", "/admin/packages", true],
  ["DELETE", "/admin/packages/1", true],
  ["GET", "/js/admin.js", false],
];
const PUBLIC_PATHS = ["/js/package.js"];

before(() => ready);
after(() => db.destroy());

const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

const childEnv = (port, env) => ({
  ...process.env,
  ...valid,
  DB_PATH: `${tmpDir}/db.sqlite`,
  UPLOAD_DIR: `${tmpDir}/uploads`,
  PORT: String(port),
  IP_ADDRESS: "127.0.0.1",
  LOG_LEVEL: "error",
  ADMIN_ALLOWED_IPS: "",
  TRUST_PROXY: "",
  ...env,
});

const startApp = async (env) => {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: childEnv(port, env),
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise((resolve) =>
    child.on("exit", (code) => resolve(code)),
  );
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  for (;;) {
    const code = await Promise.race([
      exited,
      new Promise((r) => setTimeout(() => r("tick"), 100)),
    ]);
    if (code !== "tick")
      throw new Error(`server exited early (${code}): ${stderr}`);
    try {
      await fetch(`${base}/css/app.css`);
      break;
    } catch {
      if (Date.now() > deadline) throw new Error("server did not start");
    }
  }
  const send = (method, url, { xff, headers = {}, json = false, body } = {}) =>
    fetch(base + url, {
      method,
      redirect: "manual",
      headers: {
        ...(xff === undefined ? {} : { "X-Forwarded-For": xff }),
        ...(json ? { Accept: "application/json" } : {}),
        ...headers,
      },
      body,
    });
  const raw = (rawPath) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method: "GET", path: rawPath },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (d) => (body += d));
          res.on("end", () => resolve({ status: res.statusCode, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
  const stop = async () => {
    child.kill("SIGKILL");
    await exited;
  };
  return { send, raw, stop, stderr: () => stderr };
};

const runWithApp = async (env, fn) => {
  const app = await startApp(env);
  try {
    return await fn(app);
  } finally {
    await app.stop();
  }
};

const withApp = (env, fn) => () => runWithApp(env, fn);

const startFailure = (env) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER], {
      env: childEnv(3000, env),
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const killer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.on("exit", (code) => {
      clearTimeout(killer);
      resolve({ code, stderr });
    });
  });

const hasLoginForm = (html) =>
  /name="password"|name="username"|Admin Login/.test(html);

test("C1: list unset gives an empty list", () => {
  assert.deepStrictEqual(loadConfig(valid).ADMIN_ALLOWED_IPS, []);
});

test("C2: entries are trimmed and blanks dropped", () => {
  const config = loadConfig({
    ...valid,
    TRUST_PROXY: "1",
    ADMIN_ALLOWED_IPS: " 203.0.113.4 ,, 198.51.100.7,",
  });
  assert.deepStrictEqual(config.ADMIN_ALLOWED_IPS, [
    "203.0.113.4",
    "198.51.100.7",
  ]);
});

test("C3: IPv6 is lowercased", () => {
  const config = loadConfig({
    ...valid,
    TRUST_PROXY: "1",
    ADMIN_ALLOWED_IPS: "2001:DB8::1",
  });
  assert.deepStrictEqual(config.ADMIN_ALLOWED_IPS, ["2001:db8::1"]);
});

test("C4: IPv4-mapped IPv6 is stored as IPv4", () => {
  const config = loadConfig({
    ...valid,
    TRUST_PROXY: "1",
    ADMIN_ALLOWED_IPS: "::ffff:203.0.113.4",
  });
  assert.deepStrictEqual(config.ADMIN_ALLOWED_IPS, ["203.0.113.4"]);
});

test("C5: CIDR entries are masked to their network", () => {
  const config = loadConfig({
    ...valid,
    TRUST_PROXY: "1",
    ADMIN_ALLOWED_IPS: "192.168.1.77/24, 2001:db8::/32",
  });
  assert.deepStrictEqual(config.ADMIN_ALLOWED_IPS, [
    "192.168.1.0/24",
    "2001:db8::/32",
  ]);
});

test("C6: bad entries fail configuration naming ADMIN_ALLOWED_IPS", () => {
  for (const bad of ["203.0.113.4, nonsense", "192.168.1.0/33"]) {
    assert.throws(
      () => loadConfig({ ...valid, TRUST_PROXY: "1", ADMIN_ALLOWED_IPS: bad }),
      (error) =>
        /Invalid configuration/.test(error.message) &&
        /ADMIN_ALLOWED_IPS/.test(error.message),
    );
  }
});

test("C6: a bad entry stops the server at startup", async () => {
  const { code, stderr } = await startFailure({
    TRUST_PROXY: "1",
    ADMIN_ALLOWED_IPS: "203.0.113.4, nonsense",
  });
  assert.notStrictEqual(code, 0);
  assert.match(stderr, /ADMIN_ALLOWED_IPS/);
});

test("C7: a list without TRUST_PROXY fails configuration", () => {
  for (const trust of [undefined, "", "0"]) {
    assert.throws(
      () =>
        loadConfig({
          ...valid,
          TRUST_PROXY: trust,
          ADMIN_ALLOWED_IPS: "203.0.113.4",
        }),
      (error) =>
        /ADMIN_ALLOWED_IPS/.test(error.message) &&
        /TRUST_PROXY/.test(error.message),
    );
  }
});

test("C7: a list without TRUST_PROXY stops the server at startup", async () => {
  const { code, stderr } = await startFailure({
    ADMIN_ALLOWED_IPS: "203.0.113.4",
  });
  assert.notStrictEqual(code, 0);
  assert.match(stderr, /TRUST_PROXY/);
});

test("C8: TRUST_PROXY with no list is fine", () => {
  assert.doesNotThrow(() => loadConfig({ ...valid, TRUST_PROXY: "1" }));
});

test("R5: a list of only separators means no restriction and needs no proxy", async () => {
  assert.deepStrictEqual(
    loadConfig({ ...valid, ADMIN_ALLOWED_IPS: " , ," }).ADMIN_ALLOWED_IPS,
    [],
  );
  await runWithApp(
    { ADMIN_ALLOWED_IPS: " , ,", TRUST_PROXY: "0" },
    async ({ send }) => {
      assert.strictEqual((await send("GET", LOGIN)).status, 200);
    },
  );
});

test(
  "A1: list unset leaves the login open",
  withApp({}, async ({ send }) => {
    const res = await send("GET", LOGIN);
    assert.strictEqual(res.status, 200);
    assert.match(await res.text(), /name="password"/);
  }),
);

test(
  "A2: the direct address is allowed when listed",
  withApp(
    { ADMIN_ALLOWED_IPS: "203.0.113.4, 127.0.0.1", TRUST_PROXY: "1" },
    async ({ send }) => {
      assert.strictEqual((await send("GET", LOGIN)).status, 200);
    },
  ),
);

test(
  "A3: a mapped IPv4 address matches its IPv4 entry",
  withApp(
    { ADMIN_ALLOWED_IPS: "198.51.100.7", TRUST_PROXY: "1" },
    async ({ send }) => {
      assert.strictEqual(
        (await send("GET", LOGIN, { xff: "::ffff:198.51.100.7" })).status,
        200,
      );
    },
  ),
);

test(
  "A4: loopback range allows the local address",
  withApp(
    { ADMIN_ALLOWED_IPS: "127.0.0.0/8", TRUST_PROXY: "1" },
    async ({ send }) => {
      assert.strictEqual((await send("GET", LOGIN)).status, 200);
    },
  ),
);

test(
  "A5: a range that excludes the address is refused",
  withApp(
    { ADMIN_ALLOWED_IPS: "10.0.0.0/8", TRUST_PROXY: "1" },
    async ({ send }) => {
      assert.strictEqual((await send("GET", LOGIN)).status, 403);
    },
  ),
);

test(
  "A6: IPv4 range edges",
  withApp(
    { ADMIN_ALLOWED_IPS: "203.0.113.0/24", TRUST_PROXY: "1" },
    async ({ send }) => {
      assert.strictEqual(
        (await send("GET", LOGIN, { xff: "203.0.113.99" })).status,
        200,
      );
      assert.strictEqual(
        (await send("GET", LOGIN, { xff: "203.0.114.1" })).status,
        403,
      );
    },
  ),
);

test(
  "A7: IPv6 range edges",
  withApp(
    { ADMIN_ALLOWED_IPS: "2001:db8::/32", TRUST_PROXY: "1" },
    async ({ send }) => {
      assert.strictEqual(
        (await send("GET", LOGIN, { xff: "2001:db8:5::9" })).status,
        200,
      );
      assert.strictEqual(
        (await send("GET", LOGIN, { xff: "2001:db9::9" })).status,
        403,
      );
    },
  ),
);

test(
  "A8: single address and range together",
  withApp(
    { ADMIN_ALLOWED_IPS: "198.51.100.7, 203.0.113.0/24", TRUST_PROXY: "1" },
    async ({ send }) => {
      assert.strictEqual(
        (await send("GET", LOGIN, { xff: "198.51.100.7" })).status,
        200,
      );
      assert.strictEqual(
        (await send("GET", LOGIN, { xff: "203.0.113.8" })).status,
        200,
      );
      assert.strictEqual(
        (await send("GET", LOGIN, { xff: "198.51.100.8" })).status,
        403,
      );
    },
  ),
);

test(
  "R3: uppercase IPv6 from the proxy matches",
  withApp(
    { ADMIN_ALLOWED_IPS: "2001:db8::1", TRUST_PROXY: "1" },
    async ({ send }) => {
      assert.strictEqual(
        (await send("GET", LOGIN, { xff: "2001:DB8::1" })).status,
        200,
      );
    },
  ),
);

test(
  "D1 D2 D3 D6 R1 R2 R4: refusal for an address not on the list",
  withApp(
    { ADMIN_ALLOWED_IPS: "203.0.113.4", TRUST_PROXY: "1" },
    async ({ send }) => {
      const res = await send("GET", LOGIN);
      assert.strictEqual(res.status, 403);
      const body = await res.text();
      assert.ok(!hasLoginForm(body));
      assert.doesNotMatch(body, /name="password"/);
      assert.match(body, /<h1[^>]*>\s*Access denied\s*<\/h1>/);
      assert.ok(
        body.includes(
          "This address is not on the allow list for this install.",
        ),
      );
      assert.ok(!body.includes("127.0.0.1"));
      assert.ok(!body.includes("ADMIN_ALLOWED_IPS"));
      assert.ok(body.includes('<meta name="robots" content="noindex" />'));
      assert.strictEqual(res.headers.get("cache-control"), "no-store");
      assert.strictEqual(res.headers.get("x-robots-tag"), "noindex");

      const upper = await send("GET", "/ADMIN/login");
      assert.strictEqual(upper.status, 403);
      assert.ok(!hasLoginForm(await upper.text()));

      const spoofed = await send("GET", LOGIN, {
        xff: "203.0.113.4, 10.0.0.9",
      });
      assert.strictEqual(spoofed.status, 403);

      assert.strictEqual((await send("HEAD", LOGIN)).status, 403);

      const owner = await send("GET", LOGIN, { xff: "203.0.113.4" });
      assert.strictEqual(owner.status, 200);
      assert.match(await owner.text(), /name="password"/);
    },
  ),
);

test(
  "D4: every admin path is refused, admin APIs with JSON",
  withApp(
    { ADMIN_ALLOWED_IPS: "203.0.113.4", TRUST_PROXY: "1" },
    async ({ send }) => {
      for (const [method, url, wantsJson] of ADMIN_PATHS) {
        const res = await send(method, url, { json: wantsJson });
        assert.strictEqual(res.status, 403, `${method} ${url}`);
        assert.strictEqual(
          res.headers.get("cache-control"),
          "no-store",
          `${method} ${url}`,
        );
        assert.strictEqual(
          res.headers.get("x-robots-tag"),
          "noindex",
          `${method} ${url}`,
        );
        if (wantsJson) {
          assert.deepStrictEqual(
            await res.json(),
            { error: "Forbidden" },
            `${method} ${url}`,
          );
        } else {
          assert.ok(!hasLoginForm(await res.text()), `${method} ${url}`);
        }
      }
    },
  ),
);

test(
  "D4: /js/admin.js path variants are refused with 403 for a refused address",
  withApp(
    { ADMIN_ALLOWED_IPS: "203.0.113.4", TRUST_PROXY: "1" },
    async ({ send, raw }) => {
      const direct = await send("GET", "/js/admin.js");
      assert.strictEqual(direct.status, 403);
      assert.doesNotMatch(await direct.text(), /csrf-token/);
      for (const url of [
        "/js//admin.js",
        "/js/%61dmin.js",
        "/js/admin%2ejs",
        "/js/./admin.js",
        "/js/x/../admin.js",
        "/JS/ADMIN.JS",
        "/js/admin.js/",
        "//js/admin.js",
        "/js/admin.js//",
      ]) {
        const res = await raw(url);
        assert.strictEqual(res.status, 403, url);
        assert.doesNotMatch(res.body, /csrf-token/, url);
      }
    },
  ),
);

test(
  "D4: a double encoded /js/admin.js is not served to a refused address",
  withApp(
    { ADMIN_ALLOWED_IPS: "203.0.113.4", TRUST_PROXY: "1" },
    async ({ raw }) => {
      for (const url of ["/js/%2561dmin.js", "/js/admin%252ejs"]) {
        const res = await raw(url);
        assert.notStrictEqual(res.status, 200, url);
        assert.doesNotMatch(res.body, /csrf-token/, url);
      }
    },
  ),
);

test(
  "D5: a public script is still served to a refused address",
  withApp(
    { ADMIN_ALLOWED_IPS: "203.0.113.4", TRUST_PROXY: "1" },
    async ({ send }) => {
      const res = await send("GET", "/js/package.js");
      assert.strictEqual(res.status, 200);
    },
  ),
);

test("G1: guardPaths guards only the listed paths after normalizing", () => {
  const guard = (req, res, next) => next("guarded");
  const mw = guardPaths(["/js/Admin.js"], guard);
  const run = (reqPath) => {
    let out;
    mw({ path: reqPath }, {}, (arg) => {
      out = arg;
    });
    return out;
  };
  for (const p of [
    "/js/admin.js",
    "/js//admin.js",
    "/js/./admin.js",
    "/js/x/../admin.js",
    "/js/%61dmin.js",
    "/js/admin%2ejs",
    "/JS/ADMIN.JS",
    "/js/admin.js/",
    "/js/admin.js//",
  ]) {
    assert.strictEqual(run(p), "guarded", p);
  }
  for (const p of [
    "/",
    "/js/new.js",
    "/js/%2561dmin.js",
    "/js/admin.js.map",
    "/js/admin",
  ]) {
    assert.strictEqual(run(p), undefined, p);
  }
});

test("G2: guardPaths calls next on a decode error and keeps the root path", () => {
  const guard = (req, res, next) => next("guarded");
  const mw = guardPaths(["/"], guard);
  let out = "unset";
  mw({ path: "/js/%E0%A4%A" }, {}, (arg) => {
    out = arg;
  });
  assert.strictEqual(out, undefined);
  out = "unset";
  mw({ path: "/" }, {}, (arg) => {
    out = arg;
  });
  assert.strictEqual(out, "guarded");
});

test(
  "D6: an allowed address still gets the admin script",
  withApp(
    { ADMIN_ALLOWED_IPS: "203.0.113.4", TRUST_PROXY: "1" },
    async ({ send }) => {
      const res = await send("GET", "/js/admin.js", { xff: "203.0.113.4" });
      assert.strictEqual(res.status, 200);
      assert.match(res.headers.get("content-type"), /javascript/);
      assert.match(await res.text(), /csrf-token/);
    },
  ),
);

test("D5: public paths behave as with no list", async () => {
  const statuses = async (env) =>
    runWithApp(env, async ({ send }) => {
      const out = [];
      for (const url of PUBLIC_PATHS) out.push((await send("GET", url)).status);
      return out;
    });
  const open = await statuses({});
  const restricted = await statuses({
    ADMIN_ALLOWED_IPS: "203.0.113.4",
    TRUST_PROXY: "1",
  });
  assert.deepStrictEqual(open, [200]);
  assert.deepStrictEqual(restricted, open);
});

const runAllowList = (allowed, options, ip) => {
  const calls = [];
  const res = {
    statusCode: 200,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(name, value) {
      this.headers[name] = value;
      return this;
    },
    setHeader(name, value) {
      this.headers[name] = value;
    },
  };
  const refuse = () => calls.push("refuse");
  const next = () => calls.push("next");
  adminAllowList(allowed, { refuse, ...options })({ ip }, res, next);
  return { calls, res };
};

test("allowWhenEmpty false refuses everyone when the list is empty", () => {
  const { calls, res } = runAllowList(
    [],
    { allowWhenEmpty: false },
    "127.0.0.1",
  );
  assert.deepStrictEqual(calls, ["refuse"]);
  assert.strictEqual(res.statusCode, 403);
  assert.strictEqual(res.headers["Cache-Control"], "no-store");
});

test("allowWhenEmpty defaults to true: empty list calls next", () => {
  assert.deepStrictEqual(runAllowList([], {}, "127.0.0.1").calls, ["next"]);
});

test("allowWhenEmpty false still allows a listed address", () => {
  const { calls } = runAllowList(
    ["203.0.113.4"],
    { allowWhenEmpty: false },
    "203.0.113.4",
  );
  assert.deepStrictEqual(calls, ["next"]);
});

const CREATE = "/upload";
const EMPTY_WARNING =
  /ADMIN_ALLOWED_IPS is empty, so package upload is disabled for everyone/;
const PKG_PHP =
  "<?php\n/**\n * Plugin Name: pdf-package\n * Description: Works with PDFs\n */\n";
const packageCount = async () =>
  (await db("packages").count("* as n").first()).n;
const zipForm = (zip = makeZip([{ name: "hello.php", data: PKG_PHP }])) => {
  const form = new FormData();
  form.append(
    "file",
    new Blob([zip], { type: "application/zip" }),
    "hello.zip",
  );
  return form;
};
const cookiesFrom = (res) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

test(
  "W1: an empty list warns at startup that uploads are disabled",
  withApp({ LOG_LEVEL: "warn" }, async ({ stderr }) => {
    await new Promise((r) => setTimeout(r, 300));
    assert.match(stderr(), EMPTY_WARNING);
  }),
);

test(
  "W2: a set list does not warn",
  withApp(
    { ADMIN_ALLOWED_IPS: "127.0.0.1", TRUST_PROXY: "1", LOG_LEVEL: "warn" },
    async ({ stderr }) => {
      await new Promise((r) => setTimeout(r, 300));
      assert.doesNotMatch(stderr(), EMPTY_WARNING);
    },
  ),
);

test(
  "P1: empty list refuses the upload page and upload, admin stays open",
  withApp({}, async ({ send }) => {
    const page = await send("GET", "/");
    assert.strictEqual(page.status, 403);
    assert.match(await page.text(), /<h1[^>]*>\s*Access denied\s*<\/h1>/);
    assert.strictEqual(page.headers.get("cache-control"), "no-store");
    assert.strictEqual((await send("POST", CREATE)).status, 403);
    assert.strictEqual((await send("GET", LOGIN)).status, 200);
  }),
);

test(
  "P2: a refused address gets 403 on every upload path and nothing is stored",
  withApp(
    { ADMIN_ALLOWED_IPS: "203.0.113.4", TRUST_PROXY: "1", MAX_UPLOAD_MB: "1" },
    async ({ send }) => {
      const before = await packageCount();
      for (const [method, url] of [
        ["GET", "/"],
        ["HEAD", "/"],
        ["POST", CREATE],
        ["POST", CREATE.toUpperCase()],
        ["POST", `${CREATE}/`],
      ]) {
        assert.strictEqual(
          (await send(method, url)).status,
          403,
          `${method} ${url}`,
        );
      }
      const big = await send("POST", CREATE, {
        body: zipForm(Buffer.alloc(2_000_000)),
      });
      assert.strictEqual(big.status, 403);
      assert.strictEqual(big.headers.get("cache-control"), "no-store");
      assert.strictEqual(
        (await send("POST", CREATE, { body: zipForm() })).status,
        403,
      );
      assert.strictEqual(await packageCount(), before);
    },
  ),
);

test(
  "P3 V1: an allowed address gets the upload page and can upload; a refused address can still view it",
  withApp(
    { ADMIN_ALLOWED_IPS: "203.0.113.4", TRUST_PROXY: "1" },
    async ({ send }) => {
      const xff = "203.0.113.4";
      const page = await send("GET", "/", { xff });
      assert.strictEqual(page.status, 200);
      const html = await page.text();
      assert.ok(html.includes(`data-upload-url="${CREATE}"`));
      const token = /name="csrf-token" content="([^"]+)"/.exec(html)[1];
      const created = await send("POST", CREATE, {
        xff,
        json: true,
        headers: { Cookie: cookiesFrom(page), "x-csrf-token": token },
        body: zipForm(),
      });
      assert.strictEqual(created.status, 201, await created.clone().text());
      const { url } = await created.json();
      assert.match(url, /^\/p\/\w{8}$/);
      assert.strictEqual(
        (await send("GET", url)).status,
        200,
        "a refused address can still view the package",
      );
    },
  ),
);

test(
  "P4: the upload script's JSON request gets a JSON 403 it can show",
  withApp(
    { ADMIN_ALLOWED_IPS: "203.0.113.4", TRUST_PROXY: "1" },
    async ({ send }) => {
      const res = await send("POST", CREATE, { json: true, body: zipForm() });
      assert.strictEqual(res.status, 403);
      assert.deepStrictEqual(await res.json(), { error: "Forbidden" });
    },
  ),
);
