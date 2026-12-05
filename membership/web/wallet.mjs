export function metaMask() {
  const injected = globalThis.ethereum;
  const provider = injected?.providers?.find((candidate) => candidate.isMetaMask) || injected;
  if (!provider?.isMetaMask) throw new Error("MetaMaskのPC拡張が有効なブラウザー、またはスマホ版MetaMaskのブラウザーで開いてください。");
  return provider;
}

const request = (provider, method, params) => provider.request({ method, ...(params && { params }) });
const sameAccount = (left, right) => left?.toLowerCase() === right?.toLowerCase();

export async function connectWallet(provider, network, expectedAddress) {
  await request(provider, "eth_requestAccounts");
  const chainId = `0x${network.chainId.toString(16)}`;
  if (Number(await request(provider, "eth_chainId")) !== network.chainId) {
    try {
      await request(provider, "wallet_switchEthereumChain", [{ chainId }]);
    } catch (error) {
      if (error.code !== 4902) throw error;
      await request(provider, "wallet_addEthereumChain", [{ chainId, chainName: network.name,
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: [network.rpcUrl],
        blockExplorerUrls: [network.explorer] }]);
      if (Number(await request(provider, "eth_chainId")) !== network.chainId) {
        await request(provider, "wallet_switchEthereumChain", [{ chainId }]);
      }
    }
  }
  const [address] = await request(provider, "eth_accounts");
  const identity = { address: expectedAddress || address, chainId: network.chainId };
  await assertWallet(provider, identity);
  return identity;
}

export async function assertWallet(provider, identity) {
  const [[address], chain] = await Promise.all([request(provider, "eth_accounts"), request(provider, "eth_chainId")]);
  if (Number(chain) !== identity.chainId) throw new Error("ネットワークが変わりました。画面に表示されたネットワークで接続し直してください。");
  if (!address || !sameAccount(address, identity.address)) throw new Error("アカウントが変わりました。指定のウォレットで接続し直してください。");
}

export async function signPresentation(provider, identity, message) {
  await assertWallet(provider, identity);
  const hex = Array.from(new TextEncoder().encode(message), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const signature = await request(provider, "personal_sign", [`0x${hex}`, identity.address]);
  await assertWallet(provider, identity);
  return signature;
}

export async function sendTransaction(provider, identity, { address, data }) {
  await assertWallet(provider, identity);
  return request(provider, "eth_sendTransaction", [{ from: identity.address, to: address, data }]);
}
