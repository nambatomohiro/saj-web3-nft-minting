export const byId = (id) => document.getElementById(id);
export const fragment = new URLSearchParams(location.hash.slice(1));
const formatter = new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeStyle: "short" });
export const dateTime = (seconds) => formatter.format(new Date(seconds * 1000));
export const modeName = (mode) => mode === "official" ? "正式会員証" : "体験セミナー";
export const statusText = {
  active: "有効な会員証を確認しました。",
  inactive: "有効な会員証を確認できませんでした。",
  unavailable: "チェーンを照会できません。時間をおいて再試行してください。",
  waiting: "ウォレットの確認を待っています。",
  expired: "QRの有効時間が過ぎました。",
};

export async function post(endpoint, data = {}) {
  const response = await fetch(`/api/${endpoint}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.message || "処理を完了できませんでした。"), { code: result.code });
  return result;
}

export function notice(element, message, status = "") {
  element.textContent = message;
  element.dataset.status = status;
}

export function errorNotice(element, error) {
  notice(element, error.code === 4001 ? "ウォレットで操作をキャンセルしました。" : error.message, "error");
}

export async function useButton(button, message, operation) {
  button.disabled = true;
  notice(message, "");
  try {
    await operation();
  } catch (error) {
    errorNotice(message, error);
  } finally {
    button.disabled = false;
  }
}

export async function copyField(field, message) {
  field.focus();
  field.select();
  try {
    await navigator.clipboard.writeText(field.value);
    notice(message, "コピーしました。", "active");
  } catch {
    notice(message, "選択した文字列をコピーしてください。");
  }
}

export function staffLogin(form, role, message, onLogin) {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    useButton(form.querySelector("button"), message, async () => {
      await post("staff/login", { role, secret: form.elements.secret.value });
      form.reset();
      await onLogin();
    });
  });
}
