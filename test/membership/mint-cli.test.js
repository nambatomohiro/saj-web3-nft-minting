const assert = require("node:assert/strict");
const test = require("node:test");
const { Wallet } = require("ethers");
const { runMint } = require("../../scripts/member-mint");
const { appFixture } = require("./helpers");

async function authorizeBrowser(app, browserUrl, wallet) {
  const browserToken = new URLSearchParams(new URL(browserUrl).hash.slice(1)).get("link");
  const challenge = await app.json("/api/mint/challenge", { browserToken, address: wallet.address });
  const signature = await wallet.signMessage(challenge.message);
  return app.json("/api/mint/authorize", { browserToken, id: challenge.id, message: challenge.message, signature });
}

for (const [mode, admission] of [["practice", "shared_qr"], ["practice", "individual"], ["official", "individual"]]) {
  test(`${mode} ${admission} goes from the same CLI to a receipt and image`, async (t) => {
    const app = appFixture(t);
    const wallet = Wallet.createRandom();
    const seminar = app.seminar({ mode, admission });
    if (mode === "official") app.issuance.importRoster("member_id,active\nSAJ-01,true\n");
    const invitation = admission === "shared_qr" ? seminar : app.issuance.createInvitation({
      seminarId: seminar.id, ...(mode === "official" && { memberId: "SAJ-01", wallet: wallet.address }),
    });
    const { code } = await app.json("/api/mint/code", { admissionToken: invitation.admissionToken });
    const output = [];
    const issued = await runMint({ code, fetch: app.fetch, write: (line) => output.push(line), launch: async (url) => {
      const permit = await authorizeBrowser(app, url, wallet);
      assert.equal(permit.recipient, wallet.address);
      assert.equal(permit.chainId, mode === "official" ? 8453 : 84532);
      app.chains[mode].confirm(permit, "8");
    } });
    assert.equal(issued.tokenId, "8");
    assert.equal(issued.address, app.chains[mode].address);
    assert.ok(output.some((line) => line.includes(issued.txHash)));
    const metadata = await app.fetch(`${app.origin}/assets/nft/${mode}.json`);
    assert.equal(metadata.status, 200);
    assert.match(metadata.headers.get("content-type"), /^application\/json/);
    const json = await metadata.json();
    assert.equal(json.image, `${app.origin}/assets/nft/${mode}.png`);
    const image = await app.fetch(json.image);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("content-type"), "image/png");
    assert.equal(Buffer.from(await image.arrayBuffer()).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  });
}

test("link code is one-use, expires, and cannot be used as a poll capability", async (t) => {
  const app = appFixture(t);
  const { admissionToken } = app.seminar();
  const tokenFrom = (code) => new URLSearchParams(new URL(code).hash.slice(1)).get("code");
  const shortCode = tokenFrom((await app.json("/api/mint/code", { admissionToken })).code);
  await app.json("/api/mint/pair", { code: shortCode });
  await assert.rejects(app.json("/api/mint/pair", { code: shortCode }), { code: "link" });
  await assert.rejects(app.json("/api/mint/result", { pollToken: shortCode }), { code: "link" });
  const other = tokenFrom((await app.json("/api/mint/code", { admissionToken })).code);
  app.advance(301);
  await assert.rejects(app.json("/api/mint/pair", { code: other }), { code: "link" });
});

test("a restart uses the same permit after a delayed RPC and a lost browser connection", async (t) => {
  const app = appFixture(t);
  const wallet = Wallet.createRandom();
  const { admissionToken } = app.seminar();
  const { code } = await app.json("/api/mint/code", { admissionToken });
  const { browserUrl, resumeUrl } = await app.json("/api/mint/pair", { code: new URLSearchParams(new URL(code).hash.slice(1)).get("code") });
  const permit = await authorizeBrowser(app, browserUrl, wallet);
  assert.deepEqual(await authorizeBrowser(app, browserUrl, wallet), permit);
  app.chains.practice.available = false;
  const result = await runMint({ code: resumeUrl, fetch: app.fetch, write: () => {},
    launch: () => { throw new Error("Resume should not open a new browser"); },
    wait: async () => { app.chains.practice.available = true; app.chains.practice.confirm(permit, "11"); },
  });
  assert.equal(result.tokenId, "11");
  assert.equal(app.store.get("SELECT COUNT(*) AS n FROM authorizations").n, 1);
});

test("link cannot authorize a second wallet or consume a second slot", async (t) => {
  const app = appFixture(t);
  const { admissionToken } = app.seminar();
  const { code } = await app.json("/api/mint/code", { admissionToken });
  const { browserUrl } = await app.json("/api/mint/pair", { code: new URLSearchParams(new URL(code).hash.slice(1)).get("code") });
  await authorizeBrowser(app, browserUrl, Wallet.createRandom());
  await assert.rejects(authorizeBrowser(app, browserUrl, Wallet.createRandom()), { code: "wallet" });
  assert.equal(app.store.get("SELECT COUNT(*) AS n FROM authorizations").n, 1);
});

test("the browser does not continue after rejection, network mismatch or account switch", async () => {
  const { signPresentation, sendTransaction } = await import("../../membership/web/wallet.mjs");
  const account = Wallet.createRandom().address;
  const other = Wallet.createRandom().address;
  const identity = { address: account, chainId: 84532 };
  let chain = "0x14a34";
  let address = account;
  let sent = 0;
  let sign = async () => { throw Object.assign(new Error("declined"), { code: 4001 }); };
  const provider = { async request({ method }) {
    if (method === "eth_accounts") return [address];
    if (method === "eth_chainId") return chain;
    if (method === "personal_sign") return sign();
    if (method === "eth_sendTransaction") return `sent-${++sent}`;
    throw new Error(method);
  } };
  await assert.rejects(signPresentation(provider, identity, "message"), { code: 4001 });
  chain = "0x1";
  await assert.rejects(sendTransaction(provider, identity, { address: other, data: "0x1234" }), /ネットワーク/);
  chain = "0x14a34";
  sign = async () => { address = other; return "0xsigned"; };
  await assert.rejects(signPresentation(provider, identity, "message"), /アカウント/);
  await assert.rejects(sendTransaction(provider, identity, { address: other, data: "0x1234" }), /アカウント/);
  assert.equal(sent, 0);
});
