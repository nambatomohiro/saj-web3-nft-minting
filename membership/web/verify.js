import { byId, copyField, errorNotice, fragment, notice, post, statusText, useButton } from "./ui.mjs";
import { connectWallet, metaMask, signPresentation } from "./wallet.mjs";

const message = byId("message");
const verify = byId("verify");
const receptionToken = fragment.has("reception") ? fragment.get("reception") : undefined;
addEventListener("hashchange", () => location.reload());
let info;

byId("current-url").value = location.href;
byId("copy").addEventListener("click", () => copyField(byId("current-url"), message));
verify.addEventListener("click", () => useButton(verify, message, async () => {
  const provider = metaMask();
  const identity = await connectWallet(provider, info.network);
  const challenge = await post("present/challenge", { receptionToken, address: identity.address });
  const signature = await signPresentation(provider, identity, challenge.message);
  const result = await post("present/verify", { receptionToken, id: challenge.id, message: challenge.message, signature });
  notice(message, statusText[result.status], result.status);
  byId("members").hidden = info.purpose !== "member_login" || result.status !== "active";
  if (info.purpose !== "member_login") verify.hidden = true;
}));
post("present/info", { receptionToken }).then((scope) => {
  info = scope;
  byId("heading").textContent = { practice_reception: "練習用受付", official_reception: "正式受付", member_login: "会員証を確認する" }[scope.purpose];
  if (scope.purpose !== "member_login") byId("guide").textContent = `受付で照合するため、${scope.network.name} のウォレットで署名してください。`;
  verify.hidden = false;
}).catch((error) => errorNotice(message, error));
