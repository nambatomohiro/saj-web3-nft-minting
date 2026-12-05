const { task } = require("hardhat/config");
const { existsSync, mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const { BASE, BASE_SEPOLIA, deploymentFile, metadataUrl, publicOrigin } = require("../membership/deployments");

task("membership-deploy", "SAJ会員証NFTをBaseに配備する")
  .addParam("mode", "practice または official")
  .addParam("owner", "運営管理ウォレットのアドレス")
  .addParam("signer", "発行許可に署名するウォレットのアドレス")
  .setAction(async ({ mode, owner, signer }, hre) => {
    const network = { base: BASE, baseSepolia: BASE_SEPOLIA }[hre.network.name];
    if (!network || !["practice", "official"].includes(mode) || (network === BASE && mode !== "official")) {
      throw new Error("配備先は baseSepolia の practice/official、または base の official を指定してください");
    }
    const { chainId } = network;
    if ((await hre.ethers.provider.getNetwork()).chainId !== BigInt(chainId)) throw new Error("RPCのチェーンIDが配備先と異なります");
    const ownerAddress = hre.ethers.getAddress(owner);
    const signerAddress = hre.ethers.getAddress(signer);
    if ([ownerAddress, signerAddress].includes(hre.ethers.ZeroAddress) || ownerAddress === signerAddress) {
      throw new Error("管理ウォレットと発行署名者には別々の有効なアドレスを指定してください");
    }
    const origin = publicOrigin(process.env.MEMBERSHIP_PUBLIC_URL);
    if (!origin.startsWith("https://")) throw new Error("NFT画像の公開HTTPSオリジンを指定してください");
    const rehearsal = process.env.MEMBERSHIP_REHEARSAL === "1" || (network === BASE_SEPOLIA && mode === "official");
    if (rehearsal && network === BASE) throw new Error("リハーサルには baseSepolia を指定してください");
    const file = deploymentFile(mode, rehearsal);
    if (existsSync(file)) throw new Error(`配備記録がすでに存在します (${file})`);
    mkdirSync(path.dirname(file), { recursive: true });
    const [deployer] = await hre.ethers.getSigners();
    if (!deployer) throw new Error("MEMBERSHIP_DEPLOYER_PRIVATE_KEY を設定してください");
    await hre.run("compile");
    const uri = metadataUrl(origin, mode);
    const contract = await hre.ethers.deployContract("SAJMembershipPass", [ownerAddress, signerAddress, mode === "official", uri], deployer);
    await contract.waitForDeployment();
    const address = await contract.getAddress();
    console.log(JSON.stringify({ chainId, address }));
    writeFileSync(file, JSON.stringify({ chainId, address }, null, 2) + "\n", { flag: "wx" });
    console.log(`配備記録を保存しました (${file})`);
  });
