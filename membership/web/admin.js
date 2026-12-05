import { byId, copyField, dateTime, errorNotice, modeName, notice, post, staffLogin, useButton } from "./ui.mjs";
import { connectWallet, metaMask, sendTransaction } from "./wallet.mjs";

const message = byId("message");
const login = byId("login");
const seminar = byId("seminar");
const invitation = byId("invitation");
const select = invitation.elements.seminarId;
const actionStatus = byId("action-status");
const send = byId("submit-action");
let seminars = new Map();
let selectedInvite;
let ownerTransaction;

function admissionInputs() {
  const official = seminar.elements.mode.value === "official";
  seminar.elements.admission.options[0].disabled = official;
  if (official) seminar.elements.admission.value = "individual";
  const shared = seminar.elements.admission.value === "shared_qr";
  byId("capacity").hidden = !shared;
  seminar.elements.capacity.required = shared;
}

function invitationInputs() {
  const official = seminars.get(select.value)?.mode === "official";
  byId("member-id").hidden = !official;
  invitation.elements.memberId.required = official;
  invitation.elements.wallet.required = official;
  byId("wallet-hint").textContent = official ? "名簿で会員本人と確認済みのアドレスを入力してください。"
    : "空欄の場合は、最初に署名したウォレットに紐づきます。";
}

function showLink(result, title) {
  if (!result.url) return;
  byId("invite-title").textContent = title;
  byId("invite-url").value = result.url;
  byId("invite-qr").hidden = !result.qr;
  if (result.qr) byId("invite-qr").src = result.qr;
  byId("invite-link").hidden = false;
}

async function showAction(id) {
  selectedInvite = id;
  ownerTransaction = undefined;
  send.hidden = true;
  byId("owner-panel").hidden = true;
  byId("action").hidden = false;
  byId("action-text").textContent = "チェーンを照会しています。";
  const result = await post("admin/action", { id });
  if (selectedInvite !== id) return;
  byId("action-text").textContent = {
    revoke: `会員証 #${result.tokenId} が発行されています。管理ウォレットで失効してください。`,
    cancel: "未使用の発行許可を管理ウォレットで取り消してください。",
    finalizing: "ブロックの確定を待っています。時間をおいて状態を再確認してください。",
    complete: "未処理の発行許可と有効な旧会員証はありません。",
    unavailable: "チェーンを照会できません。時間をおいて再試行してください。",
  }[result.status];
  if (result.transaction) {
    ownerTransaction = result.transaction;
    byId("owner").textContent = ownerTransaction.owner;
    byId("owner-panel").hidden = false;
    send.hidden = false;
  }
}

async function load() {
  const state = await post("admin/state");
  login.hidden = true;
  byId("operations").hidden = false;
  seminars = new Map(state.seminars.map((item) => [item.id, item]));
  const previous = select.value;
  select.replaceChildren(new Option("選択してください", ""));
  for (const item of state.seminars.filter(({ admission }) => admission === "individual")) {
    select.add(new Option(`${modeName(item.mode)} ${dateTime(item.starts_at)}`, item.id));
  }
  if (seminars.has(previous)) select.value = previous;
  invitationInputs();
  const list = byId("invitations");
  list.replaceChildren();
  if (!state.invitations.length) list.textContent = "セミナーを作成すると招待を表示できます。";
  for (const item of state.invitations) {
    const target = seminars.get(item.seminar_id);
    const article = document.createElement("article");
    const title = document.createElement("h3");
    title.textContent = `${modeName(target.mode)} ${target.admission === "individual" ? "個別招待" : "共通QR"}`;
    const details = document.createElement("p");
    details.textContent = [dateTime(target.starts_at), item.member_id, item.wallet].filter(Boolean).join(" / ");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary";
    button.textContent = item.disabled_at === null ? "招待を無効化" : "オンチェーンの状態を確認";
    article.append(title, details);
    if (item.disabled_at === null || target.admission === "individual") article.append(button);
    else article.append("無効化済み");
    button.addEventListener("click", () => useButton(button, message, async () => {
      if (item.disabled_at === null) {
        await post("admin/disable", { id: item.id });
        await load();
      }
      if (target.admission === "individual") await showAction(item.id);
    }));
    list.append(article);
  }
}

staffLogin(login, "admin", message, load);
seminar.elements.mode.addEventListener("change", admissionInputs);
seminar.elements.admission.addEventListener("change", admissionInputs);
select.addEventListener("change", invitationInputs);

function formAction(form, operation) {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    useButton(form.querySelector("button[type=submit]"), message, operation);
  });
}

formAction(seminar, async () => {
  const form = seminar.elements;
  const result = await post("admin/seminars", { mode: form.mode.value, admission: form.admission.value,
    capacity: Number(form.capacity.value), startsAt: new Date(form.startsAt.value).getTime() / 1000,
    endsAt: new Date(form.endsAt.value).getTime() / 1000 });
  showLink(result, "セミナーの共通QR");
  await load();
  notice(message, "セミナーを作成しました。", "active");
});
formAction(byId("roster"), async () => {
  const csv = await byId("roster").elements.file.files[0].text();
  const result = await post("admin/roster", { csv });
  await load();
  notice(message, `会員名簿を${result.imported}件取り込みました。`, "active");
});
formAction(invitation, async () => {
  const result = await post("admin/invitations", { seminarId: select.value,
    memberId: invitation.elements.memberId.value.trim(), wallet: invitation.elements.wallet.value.trim() });
  showLink(result, "個別の招待リンク");
  await load();
  notice(message, "個別招待を作成しました。", "active");
});
byId("copy").addEventListener("click", () => copyField(byId("invite-url"), message));
byId("check-action").addEventListener("click", (event) => useButton(event.currentTarget, actionStatus, () => showAction(selectedInvite)));
send.addEventListener("click", () => useButton(send, actionStatus, async () => {
  const transaction = ownerTransaction;
  if (!transaction) return;
  const provider = metaMask();
  const identity = await connectWallet(provider, transaction.network, transaction.owner);
  const hash = await sendTransaction(provider, identity, transaction);
  send.hidden = true;
  notice(actionStatus, `送信しました。承認後に状態を再確認してください。 ${hash}`);
}));
load().catch((error) => { if (error.code !== "staff") errorNotice(message, error); });
