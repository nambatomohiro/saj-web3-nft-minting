const assert = require("node:assert/strict");
const test = require("node:test");
const { createHash } = require("node:crypto");
const { Wallet } = require("ethers");
const { openStore } = require("../../membership/store");
const { createIssuance } = require("../../membership/issuance");
const { chainsFixture } = require("./helpers");

const alice = Wallet.createRandom().address;
const bob = Wallet.createRandom().address;

function fixture(t) {
  const store = openStore(":memory:");
  t.after(() => store.close());
  const chains = chainsFixture();
  let now = 2_000_000_000;
  const issuance = createIssuance({ store, chains, clock: () => now });
  const seminar = (options) => issuance.createSeminar({ mode: "practice", admission: "shared_qr", startsAt: now - 30, endsAt: now + 3_600, capacity: 1, ...options });
  const authorize = (token, wallet = alice) => issuance.authorizeClaim({ admissionToken: token, verifiedWallet: wallet });
  return { store, chains, issuance, seminar, authorize, advance: (time) => { now = time; }, now };
}

test("shared QR retries return the same signed claim and store a hashed token", async (t) => {
  const { store, seminar, authorize } = fixture(t);
  const { admissionToken } = seminar();
  const stored = store.get("SELECT token_hash FROM invitations");
  assert.equal(stored.token_hash, createHash("sha256").update(admissionToken).digest("hex"));
  const claim = await authorize(admissionToken);
  assert.equal(claim.chainId, 84532);
  assert.equal(claim.recipient, alice);
  assert.deepEqual(await authorize(admissionToken), claim);
});

test("two concurrent wallets cannot reserve the last shared QR slot", async (t) => {
  const { seminar, authorize } = fixture(t);
  const { admissionToken } = seminar();
  const requests = await Promise.allSettled([authorize(admissionToken), authorize(admissionToken, bob)]);
  assert.equal(requests.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(requests.find((result) => result.status === "rejected").reason.code, "capacity");
});

test("the shared QR window is closed before the start and at the end", async (t) => {
  const { now, seminar, authorize, advance } = fixture(t);
  const { admissionToken } = seminar({ startsAt: now + 60, endsAt: now + 120 });
  await assert.rejects(authorize(admissionToken), { code: "closed" });
  advance(now + 120);
  await assert.rejects(authorize(admissionToken), { code: "closed" });
});

test("a slot is released only after finalized chain state proves it expired unused", async (t) => {
  const { seminar, authorize, chains, advance } = fixture(t);
  const { admissionToken } = seminar();
  const claim = await authorize(admissionToken);
  advance(claim.expiresAt + 1);
  chains.practice.available = false;
  await assert.rejects(authorize(admissionToken, bob), { code: "capacity" });
  chains.practice.available = true;
  await assert.rejects(authorize(admissionToken, bob), { code: "capacity" });
  chains.practice.finalizedTime = claim.expiresAt;
  assert.notEqual((await authorize(admissionToken, bob)).authorizationId, claim.authorizationId);
});

test("a claim mined before expiration permanently uses its seminar slot", async (t) => {
  const { seminar, authorize, chains, advance } = fixture(t);
  const { admissionToken } = seminar();
  const claim = await authorize(admissionToken);
  chains.practice.confirm(claim);
  advance(claim.expiresAt + 1);
  chains.practice.finalizedTime = claim.expiresAt;
  await assert.rejects(authorize(admissionToken, bob), { code: "capacity" });
});

test("an individual invitation binds to the first verified wallet", async (t) => {
  const { seminar, issuance, authorize } = fixture(t);
  const { id } = seminar({ admission: "individual" });
  const { admissionToken } = issuance.createInvitation({ seminarId: id });
  const claim = await authorize(admissionToken);
  assert.deepEqual(await authorize(admissionToken), claim);
  await assert.rejects(authorize(admissionToken, bob), { code: "wallet" });
});

test("an official seminar cannot use a shared QR and requires an active roster entry", async (t) => {
  const { seminar, issuance, authorize } = fixture(t);
  assert.throws(() => seminar({ mode: "official" }), { code: "seminar" });
  const { id } = seminar({ mode: "official", admission: "individual" });
  assert.throws(() => issuance.createInvitation({ seminarId: id, memberId: "123", wallet: alice }), { code: "roster" });
  issuance.importRoster("member_id,active\n123,true\n");
  const invite = issuance.createInvitation({ seminarId: id, memberId: "123", wallet: alice });
  issuance.importRoster("member_id,active\n123,false\n");
  await assert.rejects(authorize(invite.admissionToken), { code: "disabled" });
});

test("the roster import accepts quoted CSV and rolls back on invalid rows", async (t) => {
  const { issuance, store } = fixture(t);
  assert.equal(issuance.importRoster('\uFEFFmember_id,active\r\n"SAJ,東京",1\r\n').imported, 1);
  assert.throws(() => issuance.importRoster("member_id,active\nunused,true\ninvalid,maybe\n"), { code: "roster" });
  assert.equal(store.get("SELECT COUNT(*) AS n FROM members").n, 1);
});

test("the same official member cannot hold two permits across seminars", async (t) => {
  const { seminar, issuance, authorize } = fixture(t);
  issuance.importRoster("member_id,active\n123,1\n");
  const firstId = seminar({ mode: "official", admission: "individual" }).id;
  const secondId = seminar({ mode: "official", admission: "individual" }).id;
  const first = issuance.createInvitation({ seminarId: firstId, memberId: "123", wallet: alice });
  await assert.rejects(authorize(first.admissionToken, bob), { code: "wallet" });
  assert.equal((await authorize(first.admissionToken)).chainId, 8453);
  issuance.disableInvitation(first.id);
  const second = issuance.createInvitation({ seminarId: secondId, memberId: "123", wallet: bob });
  await assert.rejects(authorize(second.admissionToken, bob), { code: "member_reserved" });
});

test("a cancelled official invitation releases its member only after on-chain confirmation", async (t) => {
  const { seminar, issuance, authorize, chains } = fixture(t);
  issuance.importRoster("member_id,active\n123,true\n");
  const { id } = seminar({ mode: "official", admission: "individual" });
  const first = issuance.createInvitation({ seminarId: id, memberId: "123", wallet: alice });
  const permit = await authorize(first.admissionToken);
  issuance.disableInvitation(first.id);
  const second = issuance.createInvitation({ seminarId: id, memberId: "123", wallet: bob });
  await assert.rejects(authorize(first.admissionToken), { code: "disabled" });
  assert.equal((await issuance.invitationAction(first.id)).transaction.method, "cancelAuthorization");
  await assert.rejects(authorize(second.admissionToken, bob), { code: "member_reserved" });
  chains.official.cancelled.add(permit.authorizationId);
  assert.equal((await issuance.invitationAction(first.id)).status, "complete");
  assert.equal((await authorize(second.admissionToken, bob)).recipient, bob);
});

test("when mint wins the cancellation race, staff must revoke that exact token", async (t) => {
  const { seminar, issuance, authorize, chains } = fixture(t);
  issuance.importRoster("member_id,active\n123,true\n");
  const { id } = seminar({ mode: "official", admission: "individual" });
  const first = issuance.createInvitation({ seminarId: id, memberId: "123", wallet: alice });
  const permit = await authorize(first.admissionToken);
  issuance.disableInvitation(first.id);
  const result = chains.official.confirm(permit, "12");
  const action = await issuance.invitationAction(first.id);
  assert.equal(action.transaction.method, "revoke");
  assert.equal(action.transaction.argument, "12");
  result.active = false;
  assert.equal((await issuance.invitationAction(first.id)).status, "complete");
});

test("a failed signature can be retried using the committed reservation", async (t) => {
  const { store, seminar, authorize, chains } = fixture(t);
  const { admissionToken } = seminar();
  const original = chains.practice.signClaim;
  chains.practice.signClaim = async () => { throw new Error("signer unavailable"); };
  await assert.rejects(authorize(admissionToken), /signer unavailable/);
  const reserved = store.get("SELECT id FROM authorizations").id;
  chains.practice.signClaim = original;
  assert.equal((await authorize(admissionToken)).authorizationId, reserved);
});

test("finalized claimed slots count toward capacity without repeated RPC scans", async (t) => {
  const { seminar, authorize, chains, advance } = fixture(t);
  const { admissionToken } = seminar();
  const permit = await authorize(admissionToken);
  chains.practice.confirm(permit);
  advance(permit.expiresAt + 1);
  chains.practice.finalizedTime = permit.expiresAt;
  const observe = chains.practice.observe;
  let checks = 0;
  chains.practice.observe = async (...args) => { checks++; return observe(...args); };
  await assert.rejects(authorize(admissionToken, bob), { code: "capacity" });
  assert.equal(checks, 1);
  await assert.rejects(authorize(admissionToken, bob), { code: "capacity" });
  assert.equal(checks, 1);
});

test("a member has only one enabled official invitation at a time", async (t) => {
  const { seminar, issuance, authorize } = fixture(t);
  issuance.importRoster("member_id,active\n123,true\n");
  const id = seminar({ mode: "official", admission: "individual" }).id;
  const old = issuance.createInvitation({ seminarId: id, memberId: "123", wallet: alice });
  assert.throws(() => issuance.createInvitation({ seminarId: id, memberId: "123", wallet: bob }), { code: "member_invited" });
  issuance.disableInvitation(old.id);
  const next = issuance.createInvitation({ seminarId: id, memberId: "123", wallet: bob });
  await assert.rejects(authorize(old.admissionToken), { code: "disabled" });
  assert.equal((await authorize(next.admissionToken, bob)).recipient, bob);
});
