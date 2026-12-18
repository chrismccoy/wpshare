const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { test } = require("node:test");
const assert = require("node:assert");

const SERVER = path.join(__dirname, "..", "server.js");

const runServer = (env, { onOutput } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wpshare-proc-"));
  const child = spawn(process.execPath, [SERVER], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      CSRF_SECRET: "c".repeat(32),
      SESSION_SECRET: "s".repeat(32),
      ADMIN_USERNAME: "admin",
      ADMIN_PASSWORD: "a-long-admin-password",
      DISPLAY_TIME_ZONE: "UTC",
      DB_PATH: path.join(dir, "db.sqlite"),
      UPLOAD_DIR: path.join(dir, "uploads"),
      IP_ADDRESS: "127.0.0.1",
      ...env,
    },
  });
  let output = "";
  const collect = (chunk) => {
    output += chunk;
    onOutput?.(output, child);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const killer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  return new Promise((resolve) => {
    child.on("exit", (code) => {
      clearTimeout(killer);
      fs.rmSync(dir, { recursive: true, force: true });
      resolve({ code, output });
    });
  });
};

const freePort = () =>
  new Promise((resolve) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });

test("bug 16: a storage failure at start-up is logged and exits 1", async () => {
  const blocker = path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "wpshare-file-")),
    "not-a-dir",
  );
  fs.writeFileSync(blocker, "x");
  const { code, output } = await runServer({
    UPLOAD_DIR: path.join(blocker, "uploads"),
    PORT: String(await freePort()),
  });
  assert.strictEqual(code, 1);
  assert.match(output, /Failed to start/);
  assert.doesNotMatch(
    output,
    /UnhandledPromiseRejection|triggerUncaughtException/,
  );
});

test("bug 17: a port already in use is reported and exits 1", async () => {
  const busy = net.createServer();
  await new Promise((resolve) => busy.listen(0, "127.0.0.1", resolve));
  try {
    const { code, output } = await runServer({
      PORT: String(busy.address().port),
    });
    assert.strictEqual(code, 1);
    assert.match(output, /EADDRINUSE/);
    assert.doesNotMatch(output, /App running/);
  } finally {
    busy.close();
  }
});

test("bug 49: the shutdown log line has no leading blank line", async () => {
  const { code, output } = await runServer(
    { PORT: String(await freePort()) },
    {
      onOutput: (out, child) => {
        if (out.includes("App running") && !child.signalled) {
          child.signalled = true;
          child.kill("SIGTERM");
        }
      },
    },
  );
  assert.strictEqual(code, 0, output);
  assert.match(output, /SIGTERM received/);
  assert.doesNotMatch(output, /\n\nSIGTERM|^\nSIGTERM/m);
  assert.ok(
    !output.trimEnd().split("\n").includes(""),
    `blank line in: ${JSON.stringify(output)}`,
  );
});
