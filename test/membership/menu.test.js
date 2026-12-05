const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { runMenu } = require("../../scripts/seminar");

const repo = path.resolve(__dirname, "..", "..");

test("the launch menu shows all modes and opens the old Compose shell", async () => {
  const calls = [];
  const output = [];
  await runMenu({ ask: async (question) => { output.push(question); return "3"; }, write: (line) => output.push(line),
    run: async (...args) => { calls.push(args); }, mint: () => { throw new Error("unexpected mint path"); } });
  for (const label of ["体験セミナー", "正式会員証セミナー", "旧教材（Amoy）", "burn:amoy"]) {
    assert.match(output.join("\n"), new RegExp(label));
  }
  assert.deepEqual(calls, [
    ["docker", ["compose", "up", "-d", "hardhat"], repo],
    ["docker", ["compose", "exec", "hardhat", "sh"], repo],
  ]);
});

for (const item of ["1", "2"]) {
  test(`menu option ${item} uses the same mint entry point and leaves the mode to the invitation`, async () => {
    const choices = [];
    await runMenu({ ask: async () => item, write: () => {}, mint: async (...args) => { choices.push(args); },
      run: () => { throw new Error("unexpected Docker path"); } });
    assert.deepEqual(choices, [[]]);
  });
}

test("a failed startup never opens the legacy shell", async () => {
  await assert.rejects(runMenu({ ask: async () => "3", write: () => {}, run: async (_, args) => {
    assert.deepEqual(args, ["compose", "up", "-d", "hardhat"]);
    throw new Error("Docker daemon unavailable");
  } }), /Docker daemon unavailable/);
});
