const { spawn } = require("node:child_process");
const path = require("node:path");
const { main: mintMember, prompt } = require("./member-mint");

const root = path.join(__dirname, "..");
const choices = "1. 体験セミナー\n2. 正式会員証セミナー\n3. 旧教材（Amoy）\n> ";

function runInTerminal(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args.join(" ")} が終了しました (${signal || code})`));
    });
  });
}

async function runMenu({ ask = prompt, write = console.log, run = runInTerminal, mint = mintMember } = {}) {
  const selection = (await ask(choices)).trim();
  if (selection === "1" || selection === "2") {
    write("運営の招待リンクまたは会場のQRを開き、連携コードを取得してください。");
    return mint();
  }
  if (selection !== "3") throw new Error("1、2、3のいずれかを選択してください。");

  write("旧教材のシェルで実行できるコマンド\nnpm run deploy:amoy\nnpm run mint:amoy\nnpm run check-membership:amoy\nnpm run transfer:amoy\nnpm run burn:amoy\nタスクの一覧は npx hardhat --help で表示できます。終了するには exit と入力します。");
  await run("docker", ["compose", "up", "-d", "hardhat"], root);
  await run("docker", ["compose", "exec", "hardhat", "sh"], root);
}

if (require.main === module) runMenu().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { runMenu };
