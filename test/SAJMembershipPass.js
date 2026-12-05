const { expect } = require("chai");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { ethers } = require("hardhat");

const metadata = "https://seminar.example/assets/nft/official.json";
const types = { Claim: [
  { name: "recipient", type: "address" },
  { name: "authorizationId", type: "bytes32" },
  { name: "expiresAt", type: "uint64" },
] };

async function setup() {
  const [owner, issuer, member, stranger] = await ethers.getSigners();
  const official = await ethers.deployContract("SAJMembershipPass", [owner.address, issuer.address, true, metadata]);
  const practice = await ethers.deployContract("SAJMembershipPass", [owner.address, issuer.address, false, metadata]);
  const chainId = (await ethers.provider.getNetwork()).chainId;
  async function permit(contract = official, options = {}) {
    const recipient = options.recipient ?? member.address;
    const authorizationId = ethers.hexlify(ethers.randomBytes(32));
    const expiresAt = options.expiresAt ?? (await time.latest()) + 600;
    const signature = await issuer.signTypedData({
      name: "SAJMembershipPass", version: "1", chainId: options.chainId ?? chainId,
      verifyingContract: await contract.getAddress(),
    }, types, { recipient, authorizationId, expiresAt });
    return [recipient, authorizationId, expiresAt, signature];
  }
  return { official, practice, owner, issuer, member, stranger, permit, chainId };
}

describe("SAJMembershipPass", function () {
  it("claims the signed permit, records its block and serves the fixed metadata URI", async function () {
    const { official, member, permit } = await loadFixture(setup);
    const args = await permit();
    const tx = await official.connect(member).claim(...args);
    await expect(tx).to.emit(official, "PassClaimed").withArgs(args[1], member.address, 1);
    await expect(tx).to.emit(official, "Locked").withArgs(1);
    expect(await official.ownerOf(1)).to.equal(member.address);
    expect(await official.tokenURI(1)).to.equal(metadata);
    expect(await official.supportsInterface("0xb45a3c0e")).to.equal(true);
    expect(await official.locked(1)).to.equal(true);
    expect(await official.authorizationState(args[1])).to.deep.equal([1n, BigInt((await tx.wait()).blockNumber)]);
  });

  it("requires the recipient to send the transaction", async function () {
    const { official, stranger, permit } = await loadFixture(setup);
    await expect(official.connect(stranger).claim(...await permit()))
      .to.be.revertedWithCustomError(official, "WrongRecipient");
  });

  it("rejects reuse even after the pass has been revoked", async function () {
    const { official, member, permit } = await loadFixture(setup);
    const args = await permit();
    await official.connect(member).claim(...args);
    await official.revoke(1);
    await expect(official.connect(member).claim(...args))
      .to.be.revertedWithCustomError(official, "AuthorizationUnavailable");
  });

  it("rejects a permit at its expiration time", async function () {
    const { official, member, permit } = await loadFixture(setup);
    const expiresAt = (await time.latest()) + 60;
    const args = await permit(official, { expiresAt });
    await time.setNextBlockTimestamp(expiresAt);
    await expect(official.connect(member).claim(...args))
      .to.be.revertedWithCustomError(official, "AuthorizationExpired");
  });

  it("only allows the owner to cancel and refuses a cancelled permit", async function () {
    const { official, issuer, member, permit } = await loadFixture(setup);
    const args = await permit();
    await expect(official.connect(issuer).cancelAuthorization(args[1]))
      .to.be.revertedWithCustomError(official, "OwnableUnauthorizedAccount");
    await official.cancelAuthorization(args[1]);
    expect(await official.authorizationState(args[1])).to.deep.equal([2n, 0n]);
    await expect(official.connect(member).claim(...args))
      .to.be.revertedWithCustomError(official, "AuthorizationUnavailable");
  });

  it("rejects permits signed for a different contract or chain", async function () {
    const { official, practice, member, chainId, permit } = await loadFixture(setup);
    await expect(official.connect(member).claim(...await permit(practice)))
      .to.be.revertedWithCustomError(official, "InvalidAuthorization");
    await expect(official.connect(member).claim(...await permit(official, { chainId: chainId + 1n })))
      .to.be.revertedWithCustomError(official, "InvalidAuthorization");
  });

  it("enforces one active official pass per wallet and allows reissue after burn", async function () {
    const { official, member, permit } = await loadFixture(setup);
    const replacement = await permit();
    await official.connect(member).claim(...await permit());
    await expect(official.connect(member).claim(...replacement))
      .to.be.revertedWithCustomError(official, "AlreadyActive");
    await official.revoke(1);
    await official.connect(member).claim(...replacement);
    expect(await official.ownerOf(2)).to.equal(member.address);
  });

  it("accepts a fresh practice permit for a returning wallet", async function () {
    const { practice, member, permit } = await loadFixture(setup);
    await practice.connect(member).claim(...await permit(practice));
    await practice.connect(member).claim(...await permit(practice));
    await practice.revoke(1);
    expect(await practice.isActiveMember(member.address)).to.equal(true);
  });

  it("locks transfers and permits only the owner to revoke an active pass", async function () {
    const { official, member, stranger, permit } = await loadFixture(setup);
    expect(await official.isActiveMember(member.address)).to.equal(false);
    const args = await permit();
    await official.connect(member).claim(...args);
    expect(await official.isActiveMember(member.address)).to.equal(true);
    await expect(official.connect(member).transferFrom(member.address, stranger.address, 1))
      .to.be.revertedWithCustomError(official, "NonTransferable");
    await expect(official.connect(member).revoke(1))
      .to.be.revertedWithCustomError(official, "OwnableUnauthorizedAccount");
    await expect(official.cancelAuthorization(args[1]))
      .to.be.revertedWithCustomError(official, "AuthorizationUnavailable");
    await official.revoke(1);
    expect(await official.isActiveMember(member.address)).to.equal(false);
    expect(await official.isActiveToken(1)).to.equal(false);
    await expect(official.locked(1)).to.be.revertedWithCustomError(official, "ERC721NonexistentToken");
  });

  it("keeps the authorization signer separate from ownership", async function () {
    const { official, issuer, owner } = await loadFixture(setup);
    await expect(official.setAuthorizationSigner(owner.address))
      .to.be.revertedWithCustomError(official, "InvalidAuthorizationSigner");
    await expect(official.transferOwnership(issuer.address))
      .to.be.revertedWithCustomError(official, "InvalidAuthorizationSigner");
  });
});

describe("membership deployment validation", function () {
  it("checks the configured chain, contract code, mode, signer and metadata", async function () {
    const { verifyDeployment } = require("../membership/deployments");
    const { official, practice, issuer, stranger, chainId } = await loadFixture(setup);
    const record = { chainId: Number(chainId), address: await official.getAddress() };
    const expected = { provider: ethers.provider, record, chainId: record.chainId,
      mode: "official", signerAddress: issuer.address, metadataURI: metadata };
    expect(await (await verifyDeployment(expected)).getAddress()).to.equal(record.address);
    await expect(verifyDeployment({ ...expected, chainId: 8453 })).to.be.rejectedWith(/chain ID/);
    await expect(verifyDeployment({ ...expected, record: { ...record, address: stranger.address } }))
      .to.be.rejectedWith(/contract code/);
    await expect(verifyDeployment({ ...expected, record: { ...record, address: await practice.getAddress() } }))
      .to.be.rejectedWith(/mode/);
    await expect(verifyDeployment({ ...expected, signerAddress: stranger.address })).to.be.rejectedWith(/signer/);
    await expect(verifyDeployment({ ...expected, metadataURI: "https://other.example/pass.json" }))
      .to.be.rejectedWith(/metadata/);
  });
});

describe("membership deployment environments", function () {
  it("uses distinct practice records for rehearsal and production origins", async function () {
    const { deploymentFile, verifyDeployment } = require("../membership/deployments");
    const { owner, issuer, chainId } = await loadFixture(setup);
    expect(deploymentFile("practice", true)).to.match(/membership-practice-rehearsal\.json$/);
    expect(deploymentFile("practice")).to.match(/membership-practice\.json$/);
    for (const host of ["rehearsal.example", "seminar.example"]) {
      const uri = `https://${host}/assets/nft/practice.json`;
      const pass = await ethers.deployContract("SAJMembershipPass", [owner.address, issuer.address, false, uri]);
      const address = await pass.getAddress();
      const deployment = await verifyDeployment({ provider: ethers.provider, record: { chainId: Number(chainId), address },
        chainId: Number(chainId), mode: "practice", signerAddress: issuer.address, metadataURI: uri });
      expect(await deployment.metadataURI()).to.equal(uri);
    }
  });

  it("blocks outstanding unsubmitted permits after the owner rotates the signer", async function () {
    const { official, stranger, permit, member } = await loadFixture(setup);
    const olderPermit = await permit();
    await official.setAuthorizationSigner(stranger.address);
    await expect(official.connect(member).claim(...olderPermit)).to.be.revertedWithCustomError(official, "InvalidAuthorization");
    expect(await official.isActiveMember(member.address)).to.equal(false);
  });
});
