const { randomUUID, timingSafeEqual } = require("node:crypto");
const { createServer } = require("node:http");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { Readable } = require("node:stream");
const qr = require("qrcode");
const { publicOrigin, loadChains } = require("./deployments");
const { createIssuance, permitFor, walletAddress } = require("./issuance");
const { openStore, RequestError, fail, nowSeconds, randomToken, hashToken, tokenHash } = require("./store");
const { createVerification } = require("./verification");

const MINUTE = 60;
const LINK_SECONDS = 24 * 60 * MINUTE;
const STAFF_SECONDS = 8 * 60 * MINUTE;
const MEMBER_SECONDS = 15 * MINUTE;
const QR_SECONDS = 3 * MINUTE;
const BODY_LIMIT = 1024 * 1024;
const STATIC = new Map([
  ["/", "mint.html"], ["/mint", "mint.html"], ["/admin", "admin.html"],
  ["/reception", "reception.html"], ["/verify", "verify.html"], ["/styles.css", "styles.css"],
  ["/mint.js", "mint.js"], ["/admin.js", "admin.js"], ["/reception.js", "reception.js"],
  ["/verify.js", "verify.js"], ["/ui.mjs", "ui.mjs"], ["/wallet.mjs", "wallet.mjs"],
  ...["practice", "official"].flatMap((mode) => ["json", "png"].map((ext) => {
    const file = `assets/nft/${mode}.${ext}`;
    return [`/${file}`, file];
  })),
]);
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".png": "image/png" };

async function readJson(request, origin) {
  if (request.headers.has("origin") && request.headers.get("origin") !== origin) {
    fail(403, "origin", "このサイトから操作してください。");
  }
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json" || !request.body) {
    fail(415, "body", "JSONで送信してください。");
  }
  const buffer = [];
  let size = 0;
  const reader = request.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > BODY_LIMIT) {
      await reader.cancel();
      fail(413, "body", "送信データが大きすぎます。CSVは分割してください。");
    }
    buffer.push(value);
  }
  try {
    const value = JSON.parse(Buffer.concat(buffer).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("object expected");
    return value;
  } catch {
    fail(400, "body", "送信内容を確認してください。");
  }
}

function cookieValue(request, name) {
  return (request.headers.get("cookie") || "").split(";").map((value) => value.trim())
    .find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1);
}

function idValue(id) {
  return typeof id === "string" && id.length <= 64 ? id : null;
}

function createMembershipApp({ origin: value, store, chains, staffSecrets, clock = nowSeconds }) {
  const origin = publicOrigin(value);
  if (Object.values(staffSecrets).some((secret) => typeof secret !== "string" || secret.length < 32) ||
      !staffSecrets.admin || !staffSecrets.reception || staffSecrets.admin === staffSecrets.reception) {
    throw new Error("Set distinct staff login secrets of at least 32 characters");
  }
  const issuance = createIssuance({ store, chains, clock });
  const verification = createVerification({ store, chains, origin, clock });
  const staffHashes = { admin: hashToken(staffSecrets.admin), reception: hashToken(staffSecrets.reception) };
  let nextExpiration = 0;

  function sessionCookie(role, token, age) {
    return `saj_${role}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${origin.startsWith("https:") ? "; Secure" : ""}`;
  }

  function staff(request, role) {
    const session = store.get("SELECT id FROM staff_sessions WHERE token_hash = ? AND role = ? AND expires_at > ?",
      tokenHash(cookieValue(request, `saj_${role}`)), role, clock());
    if (!session) fail(401, "staff", "担当者ログインが必要です。");
    return session;
  }

  function staffLogin({ role, secret }) {
    if (!["admin", "reception"].includes(role) || typeof secret !== "string" ||
        !timingSafeEqual(Buffer.from(staffHashes[role], "hex"), Buffer.from(hashToken(secret), "hex"))) {
      fail(401, "staff", "担当者のログインコードを確認してください。");
    }
    const token = randomToken();
    store.run("INSERT INTO staff_sessions VALUES (?, ?, ?, ?)", randomUUID(), role, hashToken(token), clock() + STAFF_SECONDS);
    return Response.json({ role }, { headers: { "set-cookie": sessionCookie(role, token, STAFF_SECONDS) } });
  }

  function inviteInfo(invitation) {
    return { mode: invitation.mode, admission: invitation.admission, startsAt: invitation.starts_at, endsAt: invitation.ends_at,
      network: chains[invitation.mode].network };
  }

  async function invitationLink(result, shared) {
    const { admissionToken, ...identified } = result;
    if (!admissionToken) return identified;
    const url = `${origin}/mint#invite=${admissionToken}`;
    return { ...identified, url, ...(shared && { qr: await qr.toDataURL(url, { width: 300 }) }) };
  }

  function mintLink(body) {
    const link = body.browserToken !== undefined
      ? store.get("SELECT * FROM mint_links WHERE browser_hash = ?", tokenHash(body.browserToken))
      : store.get("SELECT * FROM mint_links WHERE poll_hash = ?", tokenHash(body.pollToken));
    if (!link || link.linked_expires_at <= clock()) fail(401, "link", "この連携は期限切れです。招待ページで新しい連携コードを取得してください。");
    return link;
  }

  function createMintCode(admissionToken) {
    const invitation = issuance.invitationForToken(admissionToken);
    issuance.requireOpen(invitation, clock());
    const code = randomToken(16);
    store.run("INSERT INTO mint_links (id, invitation_id, code_hash, code_expires_at) VALUES (?, ?, ?, ?)",
      randomUUID(), invitation.id, hashToken(code), clock() + 5 * MINUTE);
    return { ...inviteInfo(invitation), code: `${origin}/mint#code=${code}` };
  }

  function pairMint(code) {
    const browserToken = randomToken();
    const pollToken = randomToken();
    const paired = store.run(`UPDATE mint_links SET browser_hash = ?, poll_hash = ?, linked_expires_at = ?
      WHERE code_hash = ? AND browser_hash IS NULL AND code_expires_at > ?`, hashToken(browserToken), hashToken(pollToken),
    clock() + LINK_SECONDS, tokenHash(code), clock());
    if (paired.changes !== 1) fail(401, "link", "未使用の連携コードを確認してください。コードは5分間有効です。");
    return { browserUrl: `${origin}/mint#link=${browserToken}`, resumeUrl: `${origin}/mint#resume=${pollToken}` };
  }

  function mintScope(link) {
    const invitation = issuance.readInvitation(link.invitation_id);
    return { purpose: "issuance", contextId: link.id, mode: invitation.mode,
      deadline: Math.min(link.linked_expires_at, invitation.ends_at) };
  }

  async function authorizeMint(body, link) {
    const scope = mintScope(link);
    const wallet = verification.authenticate(body, scope);
    if (link.wallet && wallet !== link.wallet) fail(403, "wallet", "この連携で使用したウォレットに切り替えてください。");
    const permit = await issuance.authorizeClaim({ invitationId: link.invitation_id, verifiedWallet: wallet, onReserved(reserved) {
      const bound = store.run(`UPDATE mint_links SET wallet = ?, authorization_id = ?
        WHERE id = ? AND linked_expires_at > ? AND (wallet IS NULL OR wallet = ?)`,
      wallet, reserved.authorizationId, link.id, clock(), wallet);
      if (bound.changes !== 1) fail(403, "wallet", "この連携で使用したウォレットに切り替えてください。");
    } });
    return { ...permit, data: issuance.chainFor(scope.mode, permit).encodeClaim(permit) };
  }

  async function mintResult(link) {
    if (!link.authorization_id) return { status: "waiting" };
    const record = store.get("SELECT * FROM authorizations WHERE id = ?", link.authorization_id);
    const permit = permitFor(record);
    const { mode } = issuance.readInvitation(link.invitation_id);
    const chain = issuance.chainFor(mode, permit);
    try {
      const { status, chainId, address, tokenId, txHash } = await chain.observe(permit);
      if (status === "claimed") return { status, chainId, address, tokenId, txHash };
      return { status };
    } catch {
      return { status: "unavailable" };
    }
  }

  async function createReception(mode, staffId) {
    if (!["practice", "official"].includes(mode)) fail(400, "reception", "練習用か正式受付を選択してください。");
    const id = randomUUID();
    const token = randomToken();
    const expiresAt = clock() + QR_SECONDS;
    store.run("INSERT INTO receptions (id, staff_id, mode, token_hash, expires_at) VALUES (?, ?, ?, ?, ?)",
      id, staffId, mode, hashToken(token), expiresAt);
    const url = `${origin}/verify#reception=${token}`;
    return { id, url, expiresAt, qr: await qr.toDataURL(url, { width: 300 }) };
  }

  function receptionResult(id, staffId) {
    const row = store.get("SELECT * FROM receptions WHERE id = ? AND staff_id = ?", idValue(id), staffId);
    if (!row) fail(404, "reception", "この受付セッションが発行したQRを開いてください。");
    if (!row.status) return { status: row.expires_at <= clock() ? "expired" : "waiting" };
    return { status: row.status, address: row.address, checkedBlock: row.checked_block };
  }

  function presentationScope(token) {
    if (token === undefined) return { contextId: "member", purpose: "member_login", mode: "official" };
    const reception = store.get("SELECT * FROM receptions WHERE token_hash = ? AND expires_at > ? AND status IS NULL",
      tokenHash(token), clock());
    if (!reception) fail(401, "reception", "受付で新しいQRを表示してもらってください。");
    return { contextId: reception.id, purpose: `${reception.mode}_reception`, mode: reception.mode, deadline: reception.expires_at };
  }

  async function verifyVisitor(body) {
    const scope = presentationScope(body.receptionToken);
    const result = await verification.verifyPresentation(body, scope);
    if (scope.purpose !== "member_login") {
      const written = store.run(`UPDATE receptions SET status = ?, address = ?, checked_block = ?
        WHERE id = ? AND status IS NULL AND expires_at > ?`, result.status, result.address, result.checkedBlock, scope.contextId, clock());
      if (written.changes !== 1) fail(401, "reception", "受付で新しいQRを表示してもらってください。");
    } else if (result.status === "active") {
      const token = randomToken();
      store.run("INSERT INTO member_sessions VALUES (?, ?, ?)", hashToken(token), result.address, clock() + MEMBER_SECONDS);
      return Response.json(result, { headers: { "set-cookie": sessionCookie("member", token, MEMBER_SECONDS) } });
    }
    return result;
  }

  async function protectedRequest(request, wantsPage) {
    const session = store.get("SELECT address FROM member_sessions WHERE token_hash = ? AND expires_at > ?",
      tokenHash(cookieValue(request, "saj_member")), clock());
    if (!session) {
      if (wantsPage) return new Response(null, { status: 303, headers: { location: "/verify" } });
      fail(401, "member", "会員限定ページを開くにはウォレット署名が必要です。");
    }
    const result = await verification.memberStatus("official", session.address);
    if (result.status === "active") {
      if (wantsPage) return staticResponse("member.html", request.method);
      return Response.json({ ...result, content: "SAJ会員限定ページのサンプル資料" });
    }
    const status = result.status === "unavailable" ? 503 : 403;
    if (!wantsPage) return Response.json(result, { status });
    const explanation = result.status === "unavailable"
      ? "ネットワークを照会できません。時間をおいて再読み込みしてください。" : "有効な正式会員証を確認できませんでした。";
    return new Response(`<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/styles.css"><title>会員限定ページ</title><main class="page narrow"><h1>会員限定ページ</h1><p>${explanation}</p><a href="/verify">ウォレット確認に戻る</a></main></html>`,
      { status, headers: { "content-type": MIME[".html"] } });
  }

  async function staticResponse(file, method) {
    const data = await readFile(path.join(__dirname, "web", file));
    const nft = file.startsWith("assets/nft/");
    const headers = nft ? { "cache-control": "public, max-age=3600", "access-control-allow-origin": "*" } : {};
    if (file.endsWith(".json")) {
      const metadata = JSON.parse(data);
      return Response.json({ ...metadata, image: new URL(metadata.image, origin).href }, { headers });
    }
    return new Response(method === "HEAD" ? null : data, { headers: { ...headers, "content-type": MIME[path.extname(file)] } });
  }

  const routes = new Map([
    ["/api/staff/login", (body) => staffLogin(body)],
    ["/api/staff/session", (body, _actor, request) => {
      if (!["admin", "reception"].includes(body.role)) fail(401, "staff", "担当者ログインが必要です。");
      staff(request, body.role);
      return { role: body.role };
    }],
    ["/api/admin/state", () => ({
      seminars: store.all("SELECT * FROM seminars ORDER BY starts_at DESC"),
      invitations: store.all(`SELECT id, seminar_id, member_id, wallet, disabled_at FROM invitations ORDER BY rowid DESC`),
    })],
    ["/api/admin/seminars", (body) => invitationLink(issuance.createSeminar(body), body.admission === "shared_qr")],
    ["/api/admin/roster", (body) => issuance.importRoster(body.csv)],
    ["/api/admin/invitations", (body) => invitationLink(issuance.createInvitation(body))],
    ["/api/admin/disable", (body) => issuance.disableInvitation(idValue(body.id))],
    ["/api/admin/action", (body) => issuance.invitationAction(idValue(body.id))],
    ["/api/reception/create", (body, actor) => createReception(body.mode, actor.id)],
    ["/api/reception/result", (body, actor) => receptionResult(body.id, actor.id)],
    ["/api/present/info", (body) => {
      const scope = presentationScope(body.receptionToken);
      return { purpose: scope.purpose, network: chains[scope.mode].network };
    }],
    ["/api/present/challenge", (body) => verification.createChallenge({ ...presentationScope(body.receptionToken), address: body.address })],
    ["/api/present/verify", (body) => verifyVisitor(body)],
    ["/api/mint/invitation", (body) => inviteInfo(issuance.invitationForToken(body.admissionToken))],
    ["/api/mint/code", (body) => createMintCode(body.admissionToken)],
    ["/api/mint/pair", (body) => pairMint(body.code)],
    ["/api/mint/info", (body) => {
      const link = mintLink({ browserToken: body.browserToken ?? null });
      const invitation = issuance.readInvitation(link.invitation_id);
      return { ...inviteInfo(invitation), recipient: link.wallet || invitation.wallet };
    }],
    ["/api/mint/challenge", (body) => {
      const link = mintLink({ browserToken: body.browserToken ?? null });
      const invitation = issuance.readInvitation(link.invitation_id);
      const wallet = walletAddress(body.address);
      issuance.requireOpen(invitation, clock(), wallet);
      if (link.wallet && wallet !== link.wallet) fail(403, "wallet", "この連携で使用したウォレットに切り替えてください。");
      return verification.createChallenge({ ...mintScope(link), address: wallet });
    }],
    ["/api/mint/authorize", (body) => authorizeMint(body, mintLink({ browserToken: body.browserToken ?? null }))],
    ["/api/mint/result", (body) => mintResult(mintLink(body))],
  ]);

  async function route(request, url) {
    const pathname = url.pathname;
    if (request.method === "GET" || request.method === "HEAD") {
      if (pathname === "/member" || pathname === "/api/member/resource") return protectedRequest(request, pathname === "/member");
      const file = STATIC.get(pathname);
      if (file) return staticResponse(file, request.method);
    }
    const endpoint = routes.get(pathname);
    if (request.method !== "POST" || !endpoint) fail(404, "route", "ページが見つかりません。");
    const actor = pathname.startsWith("/api/admin/") ? staff(request, "admin")
      : pathname.startsWith("/api/reception/") ? staff(request, "reception") : null;
    const result = await endpoint(await readJson(request, origin), actor, request);
    return result instanceof Response ? result : Response.json(result);
  }

  async function handle(request) {
    const url = new URL(request.url);
    let response;
    try {
      if (url.origin !== origin) fail(400, "origin", "サービスのURLを確認してください。");
      const now = clock();
      if (now >= nextExpiration) {
        nextExpiration = now + MINUTE;
        store.expire(now);
      }
      response = await route(request, url);
    } catch (error) {
      if (error instanceof RequestError) response = Response.json({ code: error.code, message: error.message }, { status: error.status });
      else {
        console.error(`membership request failed: ${request.method} ${routes.has(url.pathname) ? url.pathname : "page"} (${error.code || error.name})`);
        response = Response.json({ code: "server", message: "サービスに接続できません。時間をおいて再試行してください。" }, { status: 500 });
      }
    }
    if (!response.headers.has("cache-control")) response.headers.set("cache-control", "no-store");
    response.headers.set("content-security-policy", "default-src 'self'; base-uri 'none'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'");
    response.headers.set("referrer-policy", "no-referrer");
    response.headers.set("x-content-type-options", "nosniff");
    return response;
  }

  return { handle, issuance };
}

function httpServer(app, origin) {
  return createServer(async (request, response) => {
    try {
      const hasBody = !["GET", "HEAD"].includes(request.method);
      const incoming = new Request(`${origin}${request.url}`, { method: request.method, headers: request.headers,
        ...(hasBody && { body: Readable.toWeb(request), duplex: "half" }) });
      const outgoing = await app.handle(incoming);
      response.writeHead(outgoing.status, Object.fromEntries(outgoing.headers));
      response.end(request.method === "HEAD" ? undefined : Buffer.from(await outgoing.arrayBuffer()));
    } catch {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    }
  });
}

async function start(env = process.env) {
  const origin = publicOrigin(env.MEMBERSHIP_PUBLIC_URL);
  if (!env.MEMBERSHIP_ADMIN_SECRET || !env.MEMBERSHIP_RECEPTION_SECRET) {
    throw new Error("Set MEMBERSHIP_ADMIN_SECRET and MEMBERSHIP_RECEPTION_SECRET");
  }
  const connections = await loadChains(env, origin);
  let store;
  try {
    const defaultFile = env.MEMBERSHIP_REHEARSAL === "1" ? "membership-rehearsal.sqlite" : "membership.sqlite";
    store = openStore(env.MEMBERSHIP_DB || path.join(__dirname, "..", "deployments", defaultFile));
    const app = createMembershipApp({ origin, store, chains: connections.chains,
      staffSecrets: { admin: env.MEMBERSHIP_ADMIN_SECRET, reception: env.MEMBERSHIP_RECEPTION_SECRET } });
    const server = httpServer(app, origin);
    const port = Number(env.MEMBERSHIP_PORT || 8787);
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, env.MEMBERSHIP_HOST || "127.0.0.1", resolve);
    });
    server.once("close", () => { store.close(); connections.close(); });
    console.log(`SAJ会員証NFT ${origin} (port ${port})`);
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close());
    return server;
  } catch (error) {
    store?.close();
    connections.close();
    throw error;
  }
}

if (require.main === module) start().catch((error) => {
  console.error(`会員証サービスを起動できませんでした (${error.shortMessage || error.message})`);
  process.exitCode = 1;
});

module.exports = { createMembershipApp, httpServer, start };
