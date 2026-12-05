import { byId, copyField, dateTime, errorNotice, notice, post, staffLogin, statusText, useButton } from "./ui.mjs";

const login = byId("login");
const message = byId("message");
const form = byId("create");
let receptionId;
let timer;

function showDesk() {
  login.hidden = true;
  byId("desk").hidden = false;
}

async function updateResult(id) {
  try {
    const result = await post("reception/result", { id });
    if (id !== receptionId) return;
    const output = byId("result");
    if (output.dataset.status !== result.status) notice(output, statusText[result.status], result.status);
    if (result.status === "waiting") {
      timer = setTimeout(() => updateResult(id), 2000);
      return;
    }
    byId("presentation").hidden = true;
    if (result.address) {
      byId("address").textContent = result.address;
      byId("block").textContent = result.checkedBlock ?? "照会不能";
      byId("result-details").hidden = false;
    }
  } catch (error) {
    if (id !== receptionId) return;
    errorNotice(message, error);
    if (error.code === "staff") {
      byId("desk").hidden = true;
      login.hidden = false;
    } else {
      timer = setTimeout(() => updateResult(id), 3000);
    }
  }
}

staffLogin(login, "reception", message, showDesk);
form.addEventListener("submit", (event) => {
  event.preventDefault();
  useButton(form.querySelector("button"), message, async () => {
    const mode = form.elements.mode.value;
    const result = await post("reception/create", { mode });
    clearTimeout(timer);
    receptionId = result.id;
    byId("result-details").hidden = true;
    byId("qr-title").textContent = mode === "official" ? "正式受付のQR" : "練習用受付のQR";
    byId("qr").src = result.qr;
    byId("link").value = result.url;
    byId("deadline").textContent = `${dateTime(result.expiresAt)}まで有効`;
    byId("presentation").hidden = false;
    await updateResult(result.id);
  });
});
byId("copy").addEventListener("click", () => copyField(byId("link"), message));
post("staff/session", { role: "reception" }).then(showDesk).catch((error) => {
  if (error.code !== "staff") errorNotice(message, error);
});
