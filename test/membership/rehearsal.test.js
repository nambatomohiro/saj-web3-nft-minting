const assert = require("node:assert/strict");
const test = require("node:test");
const hre = require("hardhat");
const { createChain } = require("../../membership/deployments");
const { createMembershipApp } = require("../../membership/server");
const { openStore } = require("../../membership/store");
const { runMint } = require("../../scripts/member-mint");

const origin = "https://rehearsal.example";
const tokens = (url, field) => new URLSearchParams(new URL(url).hash.slice(1)).get(field);

test("real EIP-712 claims, receipt recovery, reception, revocation and reissue on local Hardhat", async (t) => {
  await hre.run("compile");
  const { ethers } = hre;
  const [owner, signer, member, replacement, guest] = await ethers.getSigners();
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const network = { chainId, name: "Hardhat", rpcUrl: "http://127.0.0.1:8545", explorer: "https://explorer.example" };
  const chains = {};
  for (const mode of ["practice", "official"]) {
    const metadataURI = `${origin}/assets/nft/${mode}.json`;
    const contract = await ethers.deployContract("SAJMembershipPass", [owner.address, signer.address, mode === "official", metadataURI]);
    chains[mode] = createChain({ provider: ethers.provider, contract, signer, network, address: await contract.getAddress(), metadataURI });
  }
  const store = openStore(":memory:");
  t.after(() => store.close());
  const now = (await ethers.provider.getBlock("latest")).timestamp;
  const staffSecrets = { admin: "admin-rehearsal-fixture-for-testing-00", reception: "reception-rehearsal-fixture-for-testing" };
  const { handle } = createMembershipApp({ origin, store, chains, staffSecrets, clock: () => now });
  const fetch = (url, options) => handle(new Request(url, options));
  const post = (endpoint, body, cookie) => fetch(`${origin}/api/${endpoint}`, {
    method: "POST", headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: JSON.stringify(body),
  });
  async function json(endpoint, body, cookie) {
    const response = await post(endpoint, body, cookie);
    const payload = await response.json();
    assert.ok(response.ok, `${endpoint}: ${JSON.stringify(payload)}`);
    return payload;
  }
  async function login(role) {
    const response = await post("staff/login", { role, secret: staffSecrets[role] });
    assert.equal(response.status, 200);
    return response.headers.get("set-cookie").split(";")[0];
  }
  const admin = await login("admin");
  const staff = await login("reception");
  const times = { startsAt: now - 60, endsAt: now + 3600 };
  async function mint(invite, wallet) {
    const { code } = await json("mint/code", { admissionToken: tokens(invite.url, "invite") });
    let mined;
    const result = await runMint({ code, fetch, write: () => {}, launch: async (browserUrl) => {
      const browserToken = tokens(browserUrl, "link");
      const challenge = await json("mint/challenge", { browserToken, address: wallet.address });
      const permit = await json("mint/authorize", { browserToken, id: challenge.id, message: challenge.message,
        signature: await wallet.signMessage(challenge.message) });
      const tx = await wallet.sendTransaction({ to: permit.address, data: permit.data });
      mined = await tx.wait();
    }, wait: () => { throw new Error("Already-mined claim was not recovered from its event and receipt"); } });
    assert.equal(result.txHash, mined.hash);
    assert.equal(result.chainId, chainId);
    const tokenUri = await ethers.getContractAt("SAJMembershipPass", result.address).then((pass) => pass.tokenURI(result.tokenId));
    const metadata = await fetch(tokenUri).then((response) => response.json());
    assert.equal((await fetch(metadata.image)).headers.get("content-type"), "image/png");
    return result;
  }
  async function present(endpoint, wallet, receptionToken) {
    const challenge = await json("present/challenge", { receptionToken, address: wallet.address });
    return post(endpoint, { receptionToken, id: challenge.id, message: challenge.message, signature: await wallet.signMessage(challenge.message) });
  }

  const shared = await json("admin/seminars", { ...times, mode: "practice", admission: "shared_qr", capacity: 1 }, admin);
  const practice = await mint(shared, member);
  const individual = await json("admin/seminars", { ...times, mode: "practice", admission: "individual" }, admin);
  const guestInvite = await json("admin/invitations", { seminarId: individual.id }, admin);
  assert.equal((await mint(guestInvite, guest)).address, practice.address);
  const desk = await json("reception/create", { mode: "official" }, staff);
  const receptionToken = tokens(desk.url, "reception");
  assert.equal((await (await present("present/verify", member, receptionToken)).json()).status, "inactive");
  assert.equal((await json("reception/result", { id: desk.id }, staff)).status, "inactive");

  await json("admin/roster", { csv: "member_id,active\nSAJ-01,true\n" }, admin);
  const official = await json("admin/seminars", { ...times, mode: "official", admission: "individual" }, admin);
  const invite = await json("admin/invitations", { seminarId: official.id, memberId: "SAJ-01", wallet: member.address }, admin);
  const pass = await mint(invite, member);
  assert.notEqual(pass.address, practice.address);
  const memberLogin = await present("present/verify", member);
  const cookie = memberLogin.headers.get("set-cookie").split(";")[0];
  assert.equal((await fetch(`${origin}/member`, { headers: { cookie } })).status, 200);

  await json("admin/disable", { id: invite.id }, admin);
  const action = await json("admin/action", { id: invite.id }, admin);
  assert.equal(action.status, "revoke");
  assert.equal(action.tokenId, pass.tokenId);
  await (await owner.sendTransaction({ to: action.transaction.address, data: action.transaction.data })).wait();
  assert.equal((await fetch(`${origin}/member`, { headers: { cookie } })).status, 403);
  assert.equal((await json("admin/action", { id: invite.id }, admin)).status, "complete");
  const next = await json("admin/invitations", { seminarId: official.id, memberId: "SAJ-01", wallet: replacement.address }, admin);
  assert.notEqual((await mint(next, replacement)).tokenId, pass.tokenId);
});
