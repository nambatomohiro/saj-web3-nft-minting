const assert = require("node:assert/strict");
const test = require("node:test");
const { Wallet } = require("ethers");
const { appFixture } = require("./helpers");

const visitor = Wallet.createRandom();

async function sign(app, receptionToken, wallet = visitor) {
  const request = { receptionToken, address: wallet.address };
  const challenge = await app.json("/api/present/challenge", request);
  return { receptionToken, id: challenge.id, message: challenge.message, signature: await wallet.signMessage(challenge.message) };
}

async function desk(app, cookie, mode = "practice") {
  const reception = await app.json("/api/reception/create", { mode }, cookie);
  return { ...reception, token: new URLSearchParams(new URL(reception.url).hash.slice(1)).get("reception") };
}

test("a separate visitor session returns a result exclusively to the staff session that owns the QR", async (t) => {
  const app = appFixture(t);
  const staff = await app.login("reception");
  const other = await app.login("reception");
  const admin = await app.login("admin");
  const reception = await desk(app, staff);
  assert.match(reception.qr, /^data:image\/png;base64,/);
  assert.equal((await app.json("/api/reception/result", { id: reception.id }, staff)).status, "waiting");
  assert.equal((await app.post("/api/reception/result", { id: reception.id }, other)).status, 404);
  assert.equal((await app.post("/api/reception/result", { id: reception.id }, admin)).status, 401);
  assert.equal((await app.post("/api/admin/state", {}, staff)).status, 401);
  app.chains.practice.active.add(visitor.address);
  const result = await app.json("/api/present/verify", await sign(app, reception.token));
  assert.deepEqual(result, { status: "active", address: visitor.address, checkedBlock: 42 });
  assert.deepEqual(await app.json("/api/reception/result", { id: reception.id }, staff), result);
});

test("a SIWE signature is bound to its context, purpose, domain and chain and is one-time", async (t) => {
  const app = appFixture(t);
  const staff = await app.login("reception");
  const first = await desk(app, staff);
  const other = await desk(app, staff);
  const proof = await sign(app, first.token);
  assert.match(proof.message, /^https:\/\/seminar\.example wants you to sign in/);
  assert.match(proof.message, /Chain ID: 84532\n/);
  await assert.rejects(app.json("/api/present/verify", { ...proof, receptionToken: other.token }), { code: "signature" });
  await assert.rejects(app.json("/api/present/verify", { ...proof, receptionToken: undefined }), { code: "signature" });
  const altered = proof.message.replace("Chain ID: 84532", "Chain ID: 8453").replaceAll("seminar.example", "other.example");
  await assert.rejects(app.json("/api/present/verify", { ...proof, message: altered, signature: await visitor.signMessage(altered) }), { code: "signature" });
  assert.equal((await app.json("/api/present/verify", proof)).status, "inactive");
  await assert.rejects(app.json("/api/present/verify", proof), { status: 401 });
});

test("expired challenges require a new signature", async (t) => {
  const app = appFixture(t);
  const proof = await sign(app);
  app.advance(121);
  await assert.rejects(app.json("/api/present/verify", proof), { code: "signature" });
});

test("practice ownership never grants official reception or member access", async (t) => {
  const app = appFixture(t);
  app.chains.practice.active.add(visitor.address);
  const official = await desk(app, await app.login("reception"), "official");
  assert.equal((await app.json("/api/present/verify", await sign(app, official.token))).status, "inactive");
  const response = await app.post("/api/present/verify", await sign(app));
  assert.equal((await response.json()).status, "inactive");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal((await app.fetch(`${app.origin}/api/member/resource`)).status, 401);
});

test("the next protected request rechecks validity and distinguishes revocation from RPC failure", async (t) => {
  const app = appFixture(t);
  app.chains.official.active.add(visitor.address);
  const login = await app.post("/api/present/verify", await sign(app));
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const read = () => app.fetch(`${app.origin}/api/member/resource`, { headers: { cookie } });
  assert.equal((await read()).status, 200);
  app.chains.official.available = false;
  const offline = await read();
  assert.equal(offline.status, 503);
  assert.deepEqual(await offline.json(), { status: "unavailable", address: visitor.address, checkedBlock: null });
  app.chains.official.available = true;
  app.chains.official.active.delete(visitor.address);
  app.chains.official.checkedBlock++;
  const revoked = await read();
  assert.equal(revoked.status, 403);
  assert.deepEqual(await revoked.json(), { status: "inactive", address: visitor.address, checkedBlock: 43 });
});

test("an offline reception reports unavailable and keeps its result scoped to the desk", async (t) => {
  const app = appFixture(t);
  const cookie = await app.login("reception");
  const reception = await desk(app, cookie, "official");
  app.chains.official.available = false;
  await app.json("/api/present/verify", await sign(app, reception.token));
  assert.deepEqual(await app.json("/api/reception/result", { id: reception.id }, cookie),
    { status: "unavailable", address: visitor.address, checkedBlock: null });
});

test("expired ephemeral data is removed on subsequent use, while live links, reception results and issuance reservations remain", async (t) => {
  const app = appFixture(t);
  const { admissionToken } = app.seminar();
  await app.issuance.authorizeClaim({ admissionToken, verifiedWallet: visitor.address });
  const oldCookie = await app.login("reception");
  const oldDesk = await desk(app, oldCookie);
  await app.json("/api/present/verify", await sign(app, oldDesk.token));
  const { code } = await app.json("/api/mint/code", { admissionToken });
  await app.json("/api/mint/pair", { code: new URLSearchParams(new URL(code).hash.slice(1)).get("code") });
  await app.json("/api/mint/code", { admissionToken });
  app.advance(8 * 3600 + 1);
  const newDesk = await desk(app, await app.login("reception"));
  assert.equal(app.store.get("SELECT COUNT(*) AS n FROM challenges").n, 0);
  assert.equal(app.store.get("SELECT COUNT(*) AS n FROM mint_links").n, 1);
  assert.equal(app.store.get("SELECT COUNT(*) AS n FROM receptions WHERE id = ?", oldDesk.id).n, 0);
  assert.equal(app.store.get("SELECT COUNT(*) AS n FROM receptions WHERE id = ?", newDesk.id).n, 1);
  assert.equal(app.store.get("SELECT COUNT(*) AS n FROM authorizations").n, 1);
});
