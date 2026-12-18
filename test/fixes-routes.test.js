const { test, before, after } = require("node:test");
const assert = require("node:assert");
const request = require("supertest");
const { ready } = require("./helpers/setup");
const app = require("../server");
const { db } = require("../lib/infra/db");
const config = require("../config");

const PASSWORD = process.env.ADMIN_PASSWORD;

before(() => ready);
after(() => db.destroy());

const tokenFrom = (html) =>
  /name="(?:csrf-token|_csrf)" (?:content|value)="([^"]+)"/.exec(html)[1];

const freshLogin = async () => {
  const agent = request.agent(app);
  const page = await agent.get("/admin/login");
  return { agent, token: tokenFrom(page.text) };
};

test("bug 2: a CSRF token from one session is refused in another", async () => {
  const cookiePairs = (res) =>
    (res.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]);

  const attackerPage = await request(app).get("/admin/login");
  const attackerToken = tokenFrom(attackerPage.text);
  const csrfCookie = cookiePairs(attackerPage).find((c) =>
    c.startsWith(`${config.CSRF_COOKIE_NAME}=`),
  );

  const victimPage = await request(app).get("/admin/login");
  const victimSession = cookiePairs(victimPage).filter((c) =>
    c.startsWith(`${config.SESSION_COOKIE_NAME}=`),
  );

  const res = await request(app)
    .post("/admin/login")
    .set("Cookie", [...victimSession, csrfCookie].join("; "))
    .type("form")
    .send({ username: "admin", password: "wrong", _csrf: attackerToken });
  assert.strictEqual(res.status, 403);
});

test("bug 2: the normal login flow still works", async () => {
  const { agent, token } = await freshLogin();
  const res = await agent
    .post("/admin/login")
    .type("form")
    .send({ username: "admin", password: PASSWORD, _csrf: token });
  assert.strictEqual(res.status, 302);
  const dash = await agent.get("/admin");
  assert.strictEqual(dash.status, 200);
  const logout = await agent
    .post("/admin/logout")
    .type("form")
    .send({ _csrf: tokenFrom(dash.text) });
  assert.strictEqual(logout.status, 302);
});

test("bug 7: successful logins do not use up the login limit", async () => {
  for (let i = 0; i < config.LOGIN_RATE_LIMIT_MAX + 2; i++) {
    const { agent, token } = await freshLogin();
    const res = await agent
      .post("/admin/login")
      .type("form")
      .send({ username: "admin", password: PASSWORD, _csrf: token });
    assert.strictEqual(res.status, 302, `login ${i + 1}`);
  }
});

test("bug 34: an oversized form gets a form-size message, not the upload one", async () => {
  const res = await request(app)
    .post("/admin/login")
    .set("Accept", "application/json")
    .type("form")
    .send({ username: "admin", password: "x".repeat(200_000) });
  assert.strictEqual(res.status, 413);
  assert.match(res.body.error, /form/i);
  assert.doesNotMatch(res.body.error, /file/i);
});

test("bug 36: dashboard pages past the first are 404 when there are no packages", async () => {
  await db("packages").del();
  app.set("trust proxy", true);
  try {
    const agent = request.agent(app);
    const page = await agent
      .get("/admin/login")
      .set("X-Forwarded-For", "10.9.9.9");
    const login = await agent
      .post("/admin/login")
      .set("X-Forwarded-For", "10.9.9.9")
      .type("form")
      .send({
        username: "admin",
        password: PASSWORD,
        _csrf: tokenFrom(page.text),
      });
    assert.strictEqual(login.status, 302);
    const res = await agent
      .get("/admin/page/2")
      .set("Accept", "application/json");
    assert.strictEqual(res.status, 404);
  } finally {
    app.set("trust proxy", config.TRUST_PROXY);
  }
});

test("bug 7: failed logins are limited per username across IPs", async () => {
  app.set("trust proxy", true);
  try {
    const { agent, token } = await freshLogin();
    let limited = false;
    for (let i = 0; i < 200 && !limited; i++) {
      const res = await agent
        .post("/admin/login")
        .set("X-Forwarded-For", `10.0.${Math.floor(i / 250)}.${i % 250}`)
        .type("form")
        .send({ username: "admin", password: "wrong", _csrf: token });
      limited = res.status === 429;
    }
    assert.ok(limited, "rotating IPs never hit a per-username limit");
  } finally {
    app.set("trust proxy", config.TRUST_PROXY);
  }
});
