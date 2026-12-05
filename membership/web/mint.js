import { byId, copyField, dateTime, errorNotice, fragment, modeName, notice, post, useButton } from "./ui.mjs";
import { assertWallet, connectWallet, metaMask, sendTransaction, signPresentation } from "./wallet.mjs";

const message = byId("message");
const connect = byId("connect");
const authorize = byId("authorize");
const send = byId("send");
const refresh = byId("refresh");
const browserToken = fragment.get("link");
const admissionToken = fragment.get("invite");
addEventListener("hashchange", () => location.reload());
let info;
let provider;
let identity;
let permit;
let completed = false;
let submitted = false;
let pollTimer;

async function checkResult(poll) {
  if (completed) return "claimed";
  const result = await post("mint/result", { browserToken });
  const canContinue = result.status === "waiting" || result.status === "pending";
  authorize.hidden = !canContinue || !identity || Boolean(permit) || submitted;
  send.hidden = result.status !== "pending" || !identity || !permit || submitted;
  if (result.status === "claimed") {
    completed = true;
    clearTimeout(pollTimer);
    byId("wallet").hidden = true;
    byId("result").hidden = false;
    byId("address").textContent = result.address;
    byId("token").textContent = result.tokenId;
    byId("transaction").textContent = result.txHash;
    byId("transaction").href = `${info.network.explorer}/tx/${result.txHash}`;
    notice(message, "");
    return result.status;
  }
  if (result.status === "cancelled" || result.status === "expired") {
    notice(message, result.status === "cancelled" ? "発行許可は取り消されました。運営に確認してください。"
      : "発行許可は期限切れです。開催中は招待ページから開き直してください。", "inactive");
    return result.status;
  }
  if (result.status === "unavailable") notice(message, "チェーンを照会できません。時間をおいて再確認してください。");
  else if (poll) notice(message, "発行トランザクションの確認を待っています。");
  return result.status;
}

async function trackResult() {
  try {
    const status = await checkResult(true);
    if (["claimed", "cancelled", "expired"].includes(status)) return;
  } catch (error) {
    errorNotice(message, error);
    if (error.code === "link") return;
  }
  pollTimer = setTimeout(trackResult, 2500);
}

function resetWallet() {
  if (!identity || completed) return;
  identity = undefined;
  permit = undefined;
  authorize.hidden = true;
  send.hidden = true;
  byId("recipient").textContent = info.recipient || "MetaMaskを接続してください。";
  notice(message, "ウォレットの接続先が変わりました。接続し直してください。");
}

async function load() {
  if (!admissionToken && !browserToken) return;
  info = browserToken ? await post("mint/info", { browserToken }) : await post("mint/invitation", { admissionToken });
  byId("title").textContent = `${modeName(info.mode)}のNFT発行`;
  byId("preview-image").src = `/assets/nft/${info.mode}.png`;
  byId("preview").hidden = false;
  byId("initial").textContent = `${dateTime(info.startsAt)} 〜 ${dateTime(info.endsAt)}`;
  if (!browserToken) {
    byId("invite").hidden = false;
    return;
  }
  byId("wallet").hidden = false;
  byId("network").textContent = info.network.name;
  if (info.recipient) byId("recipient").textContent = info.recipient;
  await checkResult(false);
}

byId("get-code").addEventListener("click", (event) => useButton(event.currentTarget, message, async () => {
  const { code } = await post("mint/code", { admissionToken });
  byId("code").value = code;
  byId("code-panel").hidden = false;
}));
byId("copy-code").addEventListener("click", () => copyField(byId("code"), message));
connect.addEventListener("click", () => useButton(connect, message, async () => {
  const injected = metaMask();
  if (provider !== injected) {
    injected.on?.("accountsChanged", resetWallet);
    injected.on?.("chainChanged", resetWallet);
    provider = injected;
  }
  identity = await connectWallet(provider, info.network, info.recipient);
  byId("recipient").textContent = identity.address;
  await checkResult(false);
}));
authorize.addEventListener("click", () => useButton(authorize, message, async () => {
  const selected = identity;
  if (!selected) throw new Error("MetaMaskを接続し直してください。");
  const challenge = await post("mint/challenge", { browserToken, address: selected.address });
  const signature = await signPresentation(provider, selected, challenge.message);
  const approved = await post("mint/authorize", { browserToken, id: challenge.id, message: challenge.message, signature });
  await assertWallet(provider, selected);
  info.recipient = approved.recipient;
  permit = approved;
  if (await checkResult(false) === "pending") {
    notice(message, "発行許可を確認しました。MetaMaskでトランザクションを承認してください。");
  }
}));
send.addEventListener("click", () => useButton(send, message, async () => {
  const approved = permit;
  if (!identity || !approved) throw new Error("ウォレット署名をやり直してください。");
  if (submitted || await checkResult(false) !== "pending" || approved !== permit) return;
  await sendTransaction(provider, { address: approved.recipient, chainId: approved.chainId }, approved);
  submitted = true;
  send.hidden = true;
  await trackResult();
}));
refresh.addEventListener("click", () => useButton(refresh, message, async () => {
  await checkResult(submitted);
  if (!completed && !message.textContent) notice(message, "発行はまだ確認できません。");
}));
load().catch((error) => errorNotice(message, error));
