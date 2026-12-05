const { randomBytes, randomUUID } = require("node:crypto");
const { verifyMessage } = require("ethers");
const { walletAddress } = require("./issuance");
const { fail, nowSeconds } = require("./store");

const statements = {
  issuance: "Confirm this wallet for your SAJ membership NFT claim.",
  practice_reception: "Confirm this wallet for SAJ practice reception.",
  official_reception: "Confirm this wallet for official SAJ reception.",
  member_login: "Sign in to the SAJ members area.",
};

function createVerification({ store, chains, origin, clock = nowSeconds }) {
  function messageFor(challenge) {
    const resource = challenge.purpose === "issuance" ? "/mint" : "/verify";
    return `${origin} wants you to sign in with your Ethereum account:\n${challenge.address}\n\n` +
      `${statements[challenge.purpose]}\n\nURI: ${origin}${resource}\nVersion: 1\n` +
      `Chain ID: ${challenge.chain_id}\nNonce: ${challenge.nonce}\n` +
      `Issued At: ${new Date(challenge.issued_at * 1000).toISOString()}\n` +
      `Expiration Time: ${new Date(challenge.expires_at * 1000).toISOString()}\nRequest ID: ${challenge.id}\n` +
      `Resources:\n- urn:saj:${challenge.purpose}:${challenge.context_id}`;
  }

  function createChallenge({ purpose, contextId, address, mode, deadline = Infinity }) {
    const now = clock();
    const expiresAt = Math.min(now + 120, deadline);
    if (expiresAt <= now) fail(401, "signature", "署名の受付時間が終了しました。新しい案内から開き直してください。");
    const normalized = walletAddress(address);
    const id = randomUUID();
    const nonce = randomBytes(16).toString("hex");
    const chainId = chains[mode].chainId;
    store.run(`INSERT INTO challenges (id, nonce, purpose, context_id, mode, chain_id, address, issued_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, nonce, purpose, contextId, mode, chainId, normalized, now, expiresAt);
    return { id, nonce, expiresAt, message: messageFor({ id, nonce, purpose, context_id: contextId,
      chain_id: chainId, address: normalized, issued_at: now, expires_at: expiresAt }) };
  }

  function authenticate({ id, message, signature }, { purpose, contextId, mode }) {
    const challenge = store.get("SELECT * FROM challenges WHERE id = ?", typeof id === "string" ? id : null);
    const now = clock();
    if (!challenge || challenge.consumed_at !== null || challenge.expires_at <= now || challenge.purpose !== purpose ||
        challenge.context_id !== contextId || challenge.mode !== mode || challenge.chain_id !== chains[mode].chainId ||
        message !== messageFor(challenge)) {
      fail(401, "signature", "この画面で新しい署名を作成してください。");
    }
    let recovered;
    try {
      recovered = verifyMessage(message, signature);
    } catch {
      fail(401, "signature", "ウォレット署名を確認できませんでした。");
    }
    if (recovered !== challenge.address) fail(401, "signature", "署名したウォレットと接続先が異なります。");
    const consumed = store.run("UPDATE challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND expires_at > ?",
      now, id, now);
    if (consumed.changes !== 1) fail(401, "signature", "この署名はすでに使用されています。もう一度署名してください。");
    return challenge.address;
  }

  async function memberStatus(mode, address) {
    try {
      const { active, checkedBlock } = await chains[mode].memberStatus(address);
      return { status: active ? "active" : "inactive", address, checkedBlock };
    } catch {
      return { status: "unavailable", address, checkedBlock: null };
    }
  }

  async function verifyPresentation(proof, scope) {
    const address = authenticate(proof, scope);
    return memberStatus(scope.mode, address);
  }

  return { createChallenge, authenticate, verifyPresentation, memberStatus };
}

module.exports = { createVerification };
