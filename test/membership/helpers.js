const { randomBytes } = require("node:crypto");
const { Wallet } = require("ethers");

function chainFixture(chainId, address) {
  const claimed = new Map();
  const cancelled = new Set();
  const active = new Set();
  const owner = Wallet.createRandom().address;
  const chain = {
    chainId, address, active, claimed, cancelled, finalizedTime: 0, checkedBlock: 42, available: true,
    network: { chainId, name: chainId === 8453 ? "Base" : "Base Sepolia", rpcUrl: "https://rpc.example", explorer: "https://explorer.example" },
    async signClaim(permit) { return `signed:${permit.authorizationId}`; },
    encodeClaim: () => "0x1234",
    async ownerAction(method, argument) { return { chainId, address, network: chain.network, owner, method, argument }; },
    async memberStatus(wallet) {
      if (!chain.available) throw new Error("offline");
      return { active: active.has(wallet), checkedBlock: chain.checkedBlock };
    },
    async observe(permit, { finalized = false } = {}) {
      if (!chain.available) throw new Error("offline");
      if (claimed.has(permit.authorizationId)) return claimed.get(permit.authorizationId);
      if (cancelled.has(permit.authorizationId)) return { status: "cancelled" };
      return { status: finalized && chain.finalizedTime >= permit.expiresAt ? "expired" : "pending" };
    },
    confirm(permit, tokenId = "1") {
      const result = { status: "claimed", chainId, address, tokenId, txHash: `0x${randomBytes(32).toString("hex")}`, active: true };
      claimed.set(permit.authorizationId, result);
      active.add(permit.recipient);
      return result;
    },
  };
  return chain;
}

function chainsFixture() {
  return {
    practice: chainFixture(84532, "0x0000000000000000000000000000000000000010"),
    official: chainFixture(8453, "0x0000000000000000000000000000000000000020"),
  };
}

module.exports = { chainsFixture };

function appFixture(t) {
  const { openStore } = require("../../membership/store");
  const { createMembershipApp } = require("../../membership/server");
  const store = openStore(":memory:");
  t.after(() => store.close());
  const origin = "https://seminar.example";
  const staffSecrets = { admin: "admin-fixture-secret-0000000000000000", reception: "reception-fixture-secret-000000000000" };
  const chains = chainsFixture();
  let now = 2_000_000_000;
  const { handle, issuance } = createMembershipApp({ origin, store, chains, staffSecrets, clock: () => now });
  const fetch = (url, options) => handle(new Request(url, options));
  const post = (pathname, body, cookie) => fetch(origin + pathname, {
    method: "POST", headers: { "content-type": "application/json", ...(cookie && { cookie }) },
    body: JSON.stringify(body),
  });
  const json = async (pathname, body, cookie) => {
    const response = await post(pathname, body, cookie);
    const payload = await response.json();
    if (!response.ok) throw Object.assign(new Error(payload.message), { code: payload.code, status: response.status });
    return payload;
  };
  const login = async (role) => {
    const response = await post("/api/staff/login", { role, secret: staffSecrets[role] });
    if (!response.ok) throw new Error("Staff login failed");
    return response.headers.get("set-cookie").split(";")[0];
  };
  const seminar = (options) => issuance.createSeminar({ mode: "practice", admission: "shared_qr",
    startsAt: now - 60, endsAt: now + 3600, capacity: 5, ...options });
  return { origin, store, fetch, post, json, login, chains, issuance, seminar, advance: (seconds) => { now += seconds; } };
}

module.exports.appFixture = appFixture;
