const { randomBytes, randomUUID } = require("node:crypto");
const { parse } = require("csv-parse/sync");
const { getAddress, ZeroAddress } = require("ethers");
const { fail, nowSeconds, randomToken, hashToken, tokenHash } = require("./store");

const SHARE_RESERVATION_SECONDS = 10 * 60;

function walletAddress(value) {
  try {
    const address = getAddress(value);
    if (address !== ZeroAddress) return address;
  } catch {
    // Return the same input error for all malformed addresses.
  }
  fail(400, "wallet", "有効なウォレットアドレスを指定してください。");
}

function permitFor(record) {
  return { chainId: record.chain_id, address: record.contract_address, recipient: record.wallet,
    authorizationId: record.id, expiresAt: record.expires_at };
}

const INVITE_WITH_SEMINAR = `SELECT i.*, s.mode, s.admission, s.starts_at, s.ends_at, s.capacity
  FROM invitations i JOIN seminars s ON s.id = i.seminar_id`;

function createIssuance({ store, chains, clock = nowSeconds }) {
  function addInvite(seminarId, memberId = null, wallet = null) {
    const id = randomUUID();
    const admissionToken = randomToken();
    store.run("INSERT INTO invitations (id, seminar_id, token_hash, member_id, wallet) VALUES (?, ?, ?, ?, ?)",
      id, seminarId, hashToken(admissionToken), memberId, wallet);
    return { id, admissionToken };
  }

  function createSeminar({ mode, admission, startsAt, endsAt, capacity }) {
    if (!["practice", "official"].includes(mode) || !["shared_qr", "individual"].includes(admission) ||
        (mode === "official" && admission !== "individual") || !Number.isSafeInteger(startsAt) ||
        !Number.isSafeInteger(endsAt) || startsAt < 1 || endsAt <= startsAt || endsAt > 253402300799 ||
        (admission === "shared_qr" && (!Number.isSafeInteger(capacity) || capacity < 1))) {
      fail(400, "seminar", "発行モード、受付方式、開催時間と共通QRの定員を確認してください。");
    }
    return store.write(() => {
      const id = randomUUID();
      store.run("INSERT INTO seminars VALUES (?, ?, ?, ?, ?, ?)", id, mode, admission, startsAt, endsAt,
        admission === "shared_qr" ? capacity : null);
      if (admission === "individual") return { id };
      const invite = addInvite(id);
      return { id, invitationId: invite.id, admissionToken: invite.admissionToken };
    });
  }

  function importRoster(csv) {
    if (typeof csv !== "string") fail(400, "roster", "会員名簿のCSVを指定してください。");
    let rows;
    try {
      rows = parse(csv, { bom: true, trim: true, skip_empty_lines: true });
    } catch {
      fail(400, "roster", "CSVの列数または引用符を確認してください。");
    }
    const [header, ...entries] = rows;
    const seen = new Set();
    if (!header || header.length !== 2 || header[0] !== "member_id" || header[1] !== "active" ||
        entries.some(([id, active]) => {
          const invalid = !id || id.length > 128 || /[\x00-\x1f\x7f]/.test(id) || seen.has(id) ||
            !["true", "false", "1", "0"].includes(active.toLowerCase());
          seen.add(id);
          return invalid;
        })) {
      fail(400, "roster", "CSVの見出しは member_id,active です。会員IDの重複と有効状態を確認してください。");
    }
    return store.write(() => {
      for (const [id, flag] of entries) {
        const active = Number(["true", "1"].includes(flag.toLowerCase()));
        store.run("INSERT INTO members VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET active = excluded.active", id, active);
        if (!active) store.run("UPDATE invitations SET disabled_at = COALESCE(disabled_at, ?) WHERE member_id = ?", clock(), id);
      }
      return { imported: entries.length };
    });
  }

  function createInvitation({ seminarId, memberId, wallet }) {
    return store.write(() => {
      const seminar = store.get("SELECT * FROM seminars WHERE id = ?", seminarId ?? null);
      if (!seminar || seminar.admission !== "individual") fail(400, "seminar", "個別招待方式のセミナーを指定してください。");
      const boundWallet = wallet ? walletAddress(wallet) : null;
      if (seminar.mode === "practice") return addInvite(seminarId, null, boundWallet);
      const member = store.get("SELECT active FROM members WHERE id = ?", memberId ?? null);
      if (!member?.active) fail(403, "roster", "有効な会員IDを指定してください。");
      if (!boundWallet) fail(400, "wallet", "名簿で確認したウォレットアドレスを指定してください。");
      const now = clock();
      store.run(`UPDATE invitations SET disabled_at = ? WHERE member_id = ? AND disabled_at IS NULL
        AND seminar_id IN (SELECT id FROM seminars WHERE ends_at <= ?)`, now, memberId, now);
      if (store.get("SELECT id FROM invitations WHERE member_id = ? AND disabled_at IS NULL", memberId)) {
        fail(409, "member_invited", "この会員には有効な招待があります。作り直す場合は先に旧招待を無効化してください。");
      }
      return addInvite(seminarId, memberId, boundWallet);
    });
  }

  function readInvitation(id) {
    const invitation = store.get(`${INVITE_WITH_SEMINAR} WHERE i.id = ?`, id);
    if (!invitation) fail(404, "invitation", "招待が見つかりません。");
    return invitation;
  }

  function invitationForToken(token) {
    const result = store.get(`${INVITE_WITH_SEMINAR} WHERE i.token_hash = ?`, tokenHash(token));
    if (!result) fail(404, "invitation", "招待が見つかりません。案内されたリンクを開いてください。");
    return result;
  }

  function requireOpen(invitation, now, wallet) {
    if (invitation.disabled_at !== null) fail(403, "disabled", "この招待は無効です。");
    if (now < invitation.starts_at || now >= invitation.ends_at) fail(409, "closed", "セミナーの開催時間内にお試しください。");
    if (wallet && invitation.wallet && wallet !== invitation.wallet) fail(403, "wallet", "招待に登録されたウォレットで接続してください。");
    if (invitation.member_id && !store.get("SELECT active FROM members WHERE id = ?", invitation.member_id)?.active) {
      fail(403, "roster", "名簿上の会員資格を運営に確認してください。");
    }
  }

  function chainFor(mode, permit) {
    const chain = chains[mode];
    if (permit && (chain.chainId !== permit.chainId || chain.address !== permit.address)) {
      fail(503, "deployment", "許可の配備先を照合できません。運営に確認してください。");
    }
    return chain;
  }

  function existingReservation(invitation, wallet) {
    return store.get("SELECT * FROM authorizations WHERE seminar_id = ? AND wallet = ? AND released_at IS NULL",
      invitation.seminar_id, wallet);
  }

  function usedSlots(id) {
    return store.get("SELECT COUNT(*) AS n FROM authorizations WHERE seminar_id = ? AND released_at IS NULL", id).n;
  }

  async function releaseExpiredSlots(invitation, wallet, now) {
    const existing = existingReservation(invitation, wallet);
    if (existing ? existing.expires_at > now || existing.finalized_claim_at !== null
      : usedSlots(invitation.seminar_id) < invitation.capacity) return;
    const expired = existing ? [existing] : store.all(`SELECT * FROM authorizations
      WHERE seminar_id = ? AND expires_at <= ? AND released_at IS NULL AND finalized_claim_at IS NULL
      ORDER BY expires_at`, invitation.seminar_id, now);
    for (const record of expired) {
      const permit = permitFor(record);
      const chain = chainFor("practice", permit);
      const state = await chain.observe(permit, { finalized: true, statusOnly: true }).catch(() => null);
      if (!state || state.status === "pending") return;
      if (state.status === "claimed") {
        store.run("UPDATE authorizations SET finalized_claim_at = ? WHERE id = ?", clock(), record.id);
      }
      if (state.status === "expired") {
        store.run("UPDATE authorizations SET released_at = ? WHERE id = ? AND released_at IS NULL", clock(), record.id);
        return;
      }
    }
  }

  async function authorizeClaim({ admissionToken, invitationId, verifiedWallet, onReserved }) {
    const wallet = walletAddress(verifiedWallet);
    const initial = invitationId ? readInvitation(invitationId) : invitationForToken(admissionToken);
    requireOpen(initial, clock(), wallet);
    if (initial.admission === "shared_qr") await releaseExpiredSlots(initial, wallet, clock());

    const permit = store.write(() => {
      const invitation = readInvitation(initial.id);
      const now = clock();
      requireOpen(invitation, now, wallet);
      const { id, seminar_id: seminarId, member_id: memberId, admission, mode } = invitation;
      let record = existingReservation(invitation, wallet);
      if (record && record.invitation_id !== id) fail(409, "wallet_reserved", "このウォレットには発行許可が割り当てられています。");
      if (!record) {
        if (admission === "shared_qr" && usedSlots(seminarId) >= invitation.capacity) {
          fail(409, "capacity", "共通QRの定員に達しました。運営に確認してください。");
        }
        if (memberId && store.get(`SELECT id FROM authorizations WHERE released_at IS NULL AND member_id IS NOT NULL
            AND (member_id = ? OR wallet = ?)`, memberId, wallet)) {
          fail(409, "member_reserved", "既存の正式会員証または発行許可の失効を運営に確認してください。");
        }
        const chain = chainFor(mode);
        record = { id: `0x${randomBytes(32).toString("hex")}`, wallet, chain_id: chain.chainId,
          contract_address: chain.address, expires_at: admission === "shared_qr"
            ? Math.min(invitation.ends_at, now + SHARE_RESERVATION_SECONDS) : invitation.ends_at };
        if (admission === "individual") store.run("UPDATE invitations SET wallet = ? WHERE id = ?", wallet, id);
        store.run(`INSERT INTO authorizations (id, invitation_id, seminar_id, member_id, wallet, chain_id, contract_address, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, record.id, id, seminarId, memberId, wallet, record.chain_id, record.contract_address, record.expires_at);
      }
      const reserved = permitFor(record);
      onReserved?.(reserved);
      return reserved;
    });
    const signature = await chainFor(initial.mode, permit).signClaim(permit);
    requireOpen(readInvitation(initial.id), clock(), wallet);
    return { ...permit, signature };
  }

  function disableInvitation(id) {
    readInvitation(id);
    store.run("UPDATE invitations SET disabled_at = COALESCE(disabled_at, ?) WHERE id = ?", clock(), id);
    return { id };
  }

  async function invitationAction(id) {
    const invitation = readInvitation(id);
    if (invitation.admission !== "individual" || invitation.disabled_at === null) {
      fail(409, "invitation", "失効する個別招待を先に無効化してください。");
    }
    const record = store.get("SELECT * FROM authorizations WHERE invitation_id = ? AND released_at IS NULL", id);
    if (!record) return { status: "complete" };
    const permit = permitFor(record);
    const chain = chainFor(invitation.mode, permit);
    try {
      const state = await chain.observe(permit);
      if (state.status === "claimed" && state.active) {
        return { status: "revoke", tokenId: state.tokenId, transaction: await chain.ownerAction("revoke", state.tokenId) };
      }
      if (state.status !== "cancelled" && state.status !== "claimed") {
        return { status: "cancel", transaction: await chain.ownerAction("cancelAuthorization", permit.authorizationId) };
      }
      const confirmed = await chain.observe(permit, { finalized: true });
      if (confirmed.status !== "cancelled" && !(confirmed.status === "claimed" && !confirmed.active)) {
        return { status: "finalizing" };
      }
      store.run("UPDATE authorizations SET released_at = ? WHERE id = ? AND released_at IS NULL", clock(), record.id);
      return { status: "complete" };
    } catch {
      return { status: "unavailable" };
    }
  }

  return { createSeminar, importRoster, createInvitation, readInvitation, invitationForToken, requireOpen,
    authorizeClaim, disableInvitation, invitationAction, chainFor };
}

module.exports = { createIssuance, permitFor, walletAddress };
