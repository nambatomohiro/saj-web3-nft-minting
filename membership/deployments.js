const { readFileSync } = require("node:fs");
const path = require("node:path");
const { Contract, FetchRequest, JsonRpcProvider, Wallet, ZeroAddress, getAddress } = require("ethers");

const BASE = { chainId: 8453, name: "Base", rpcUrl: "https://mainnet.base.org", explorer: "https://basescan.org" };
const BASE_SEPOLIA = { chainId: 84532, name: "Base Sepolia", rpcUrl: "https://sepolia.base.org", explorer: "https://sepolia.basescan.org" };
const PASS_ABI = [
  "function claim(address recipient, bytes32 authorizationId, uint64 expiresAt, bytes signature) returns (uint256)",
  "function authorizationState(bytes32 authorizationId) view returns (uint8 status, uint64 claimBlock)",
  "function owner() view returns (address)",
  "function official() view returns (bool)",
  "function authorizationSigner() view returns (address)",
  "function metadataURI() view returns (string)",
  "function supportsInterface(bytes4 interfaceId) view returns (bool)",
  "function isActiveMember(address wallet) view returns (bool)",
  "function isActiveToken(uint256 tokenId) view returns (bool)",
  "function revoke(uint256 tokenId)",
  "function cancelAuthorization(bytes32 authorizationId)",
  "event PassClaimed(bytes32 indexed authorizationId, address indexed wallet, uint256 indexed tokenId)",
];
const CLAIM_TYPES = { Claim: [
  { name: "recipient", type: "address" },
  { name: "authorizationId", type: "bytes32" },
  { name: "expiresAt", type: "uint64" },
] };

function publicOrigin(value) {
  const url = new URL(value);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("MEMBERSHIP_PUBLIC_URL must be a public HTTPS origin or loopback HTTP origin");
  }
  return url.origin;
}

function metadataUrl(origin, mode) {
  return `${origin}/assets/nft/${mode}.json`;
}

function deploymentFile(mode, rehearsal = false) {
  const suffix = rehearsal ? `${mode}-rehearsal` : mode;
  return path.join(__dirname, "..", "deployments", `membership-${suffix}.json`);
}

async function verifyDeployment({ provider, record, chainId, mode, signerAddress, metadataURI }) {
  if (record.chainId !== chainId || (await provider.getNetwork()).chainId !== BigInt(chainId)) {
    throw new Error(`${mode}: wrong chain ID in deployment record or RPC`);
  }
  const address = getAddress(record.address);
  if (address === ZeroAddress || await provider.getCode(address) === "0x") {
    throw new Error(`${mode}: no contract code at configured address`);
  }
  const contract = new Contract(address, PASS_ABI, provider);
  const [official, soulbound, owner, signer, uri] = await Promise.all([
    contract.official(), contract.supportsInterface("0xb45a3c0e"), contract.owner(),
    contract.authorizationSigner(), contract.metadataURI(),
  ]);
  if (!soulbound || official !== (mode === "official")) throw new Error(`${mode}: wrong contract mode`);
  if (owner === ZeroAddress || signer !== getAddress(signerAddress) || signer === owner) {
    throw new Error(`${mode}: wrong signer or owner configuration`);
  }
  if (uri !== metadataURI) throw new Error(`${mode}: wrong metadata URL on contract`);
  return contract;
}

function createChain({ provider, contract, signer, network, address, metadataURI }) {
  const { chainId } = network;
  const domain = { name: "SAJMembershipPass", version: "1", chainId, verifyingContract: address };

  async function readBlock(tag) {
    const block = await provider.getBlock(tag);
    if (!block?.hash) throw new Error(`Cannot read ${tag} block`);
    return block;
  }

  return {
    chainId, address, network, metadataURI,
    signClaim: (permit) => signer.signTypedData(domain, CLAIM_TYPES, permit),
    encodeClaim: ({ recipient, authorizationId, expiresAt, signature }) =>
      contract.interface.encodeFunctionData("claim", [recipient, authorizationId, expiresAt, signature]),
    async memberStatus(wallet) {
      const block = await readBlock("latest");
      return { active: await contract.isActiveMember(wallet, { blockTag: block.number }), checkedBlock: block.number };
    },
    async observe(permit, { finalized = false, statusOnly = false } = {}) {
      const block = await readBlock(finalized ? "finalized" : "latest");
      const options = { blockTag: block.number };
      const [status, claimBlock] = await contract.authorizationState(permit.authorizationId, options);
      if (status === 2n) return { status: "cancelled" };
      if (status === 0n) return { status: block.timestamp >= permit.expiresAt ? "expired" : "pending" };
      if (status !== 1n || claimBlock > block.number) throw new Error("Invalid authorization state");
      if (statusOnly) return { status: "claimed" };

      const filter = contract.filters.PassClaimed(permit.authorizationId, permit.recipient);
      const logs = await contract.queryFilter(filter, Number(claimBlock), Number(claimBlock));
      if (logs.length !== 1) throw new Error("Claim event missing or ambiguous");
      const [event] = logs;
      const tokenId = event.args.tokenId;
      const receipt = await provider.getTransactionReceipt(event.transactionHash);
      if (receipt?.status !== 1 || receipt.blockHash !== event.blockHash ||
          !receipt.logs.some((log) => log.address === address && log.index === event.index &&
            log.data === event.data && log.topics.join() === event.topics.join())) {
        throw new Error("Claim receipt does not match the contract event");
      }
      return {
        status: "claimed", chainId, address, tokenId: tokenId.toString(), txHash: event.transactionHash,
        active: await contract.isActiveToken(tokenId, options),
      };
    },
    async ownerAction(method, argument) {
      return {
        chainId, address, network, owner: await contract.owner(),
        data: contract.interface.encodeFunctionData(method, [argument]),
      };
    },
  };
}

async function loadChains(env, origin) {
  const rehearsal = env.MEMBERSHIP_REHEARSAL === "1";
  const modes = ["practice", "official"];
  // Set an explicit production RPC. The public Base endpoint is rate limited.
  const urls = {
    practice: env.BASE_SEPOLIA_RPC_URL || BASE_SEPOLIA.rpcUrl,
    official: rehearsal ? env.BASE_SEPOLIA_RPC_URL || BASE_SEPOLIA.rpcUrl : env.BASE_RPC_URL,
  };
  const chains = {};
  const providers = [];
  try {
    for (const mode of modes) {
      const network = mode === "practice" || rehearsal ? BASE_SEPOLIA : BASE;
      const { chainId } = network;
      const record = JSON.parse(readFileSync(deploymentFile(mode, rehearsal), "utf8"));
      const signer = new Wallet(mode === "practice" ? env.MEMBERSHIP_PRACTICE_SIGNER_KEY : env.MEMBERSHIP_OFFICIAL_SIGNER_KEY);
      if (!urls[mode]) throw new Error("Set BASE_RPC_URL for the official deployment");
      const request = new FetchRequest(urls[mode]);
      request.timeout = 8_000;
      const provider = new JsonRpcProvider(request, undefined, { cacheTimeout: -1 });
      providers.push(provider);
      const metadataURI = metadataUrl(origin, mode);
      const contract = await verifyDeployment({ provider, record, chainId, mode, signerAddress: signer.address, metadataURI });
      chains[mode] = createChain({ provider, signer, contract, network, address: getAddress(record.address), metadataURI });
    }
    return { chains, close: () => providers.forEach((provider) => provider.destroy()) };
  } catch (error) {
    providers.forEach((provider) => provider.destroy());
    throw error;
  }
}

module.exports = { BASE, BASE_SEPOLIA, publicOrigin, metadataUrl, deploymentFile, verifyDeployment, createChain, loadChains };
