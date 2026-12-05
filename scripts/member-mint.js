const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline/promises");
const { setTimeout: wait } = require("node:timers/promises");
const { publicOrigin } = require("../membership/deployments");

function parseCode(code, fields = ["code", "resume"]) {
  try {
    const url = new URL(code.trim());
    const origin = publicOrigin(url.origin);
    const [entry, ...extra] = new URLSearchParams(url.hash.slice(1));
    if (url.username || url.password || url.pathname !== "/mint" || url.search || extra.length ||
        !entry || !fields.includes(entry[0]) || !/^[A-Za-z0-9_-]{22,64}$/.test(entry[1])) throw new Error("invalid code");
    return { origin, kind: entry[0], token: entry[1], url: url.href };
  } catch {
    throw new Error("招待ページの連携コード、または以前の再開コードを貼り付けてください。");
  }
}

function launchBrowser(url) {
  const command = { darwin: "open", win32: "explorer.exe", linux: "xdg-open" }[process.platform];
  if (!command) return;
  const child = spawn(command, [url], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

async function post(fetch, origin, endpoint, body) {
  const response = await fetch(`${origin}/api/mint/${endpoint}`, {
    method: "POST", headers: { "content-type": "application/json" }, redirect: "error",
    signal: AbortSignal.timeout(12_000), body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.message || "会員証サービスから応答がありません。"), { status: response.status });
  return data;
}

async function runMint({ code, fetch = globalThis.fetch, launch = launchBrowser, write = console.log, wait: pause = wait }) {
  const parsed = parseCode(code);
  const { origin } = parsed;
  let pollToken = parsed.token;
  if (parsed.kind === "code") {
    const pair = await post(fetch, origin, "pair", { code: parsed.token });
    const browser = parseCode(pair.browserUrl, ["link"]);
    const resume = parseCode(pair.resumeUrl, ["resume"]);
    if (browser.origin !== origin || resume.origin !== origin) throw new Error("連携先のオリジンが招待ページと異なります。");
    pollToken = resume.token;
    write(`MetaMask が使えるブラウザーで開いてください\n${browser.url}`);
    write(`再開コード（24時間有効）\n${resume.url}`);
    write("中断したら npm run mint:member を実行し、再開コードを貼り付けてください。");
    await launch(browser.url);
  }
  write("発行結果を待っています。ブラウザーで署名と発行を完了してください。");
  let lastStatus;
  for (;;) {
    let result;
    try {
      result = await post(fetch, origin, "result", { pollToken });
    } catch (error) {
      if (error.status && error.status < 500) throw error;
      result = { status: "unavailable" };
    }
    if (result.status === "claimed") {
      const { chainId, address, tokenId, txHash } = result;
      write(JSON.stringify({ chainId, address, tokenId, txHash }, null, 2));
      write("MetaMask のPC拡張版またはスマホ版で発行先ネットワークを選び、NFTタブを開きます。");
      write("画像が表示されない場合は、NFTをインポートでコントラクトアドレスとトークンIDを入力してください。");
      return { chainId, address, tokenId, txHash };
    }
    if (result.status === "cancelled") throw new Error("発行許可は取り消されました。セミナーの運営に確認してください。");
    if (result.status === "expired") throw new Error("発行許可は期限切れです。開催中は招待ページから開き直してください。");
    if (result.status === "unavailable" && lastStatus !== result.status) write("チェーンに接続できません。照会を続けています。");
    lastStatus = result.status;
    await pause(2500);
  }
}

async function prompt(question, input = process.stdin, output = process.stdout) {
  const readline = createInterface({ input, output });
  try {
    return await readline.question(question);
  } finally {
    readline.close();
  }
}

async function main() {
  return runMint({ code: await prompt("招待ページの連携コード、または再開コードを貼り付けてください\n> ") });
}

if (require.main === module) main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { runMint, prompt, main };
