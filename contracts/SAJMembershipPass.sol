// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

/// @notice Non-transferable SAJ seminar passes, deployed separately for each mode.
contract SAJMembershipPass is ERC721, EIP712, Ownable2Step {
    enum Status { Unused, Claimed, Cancelled }

    struct Authorization {
        Status status;
        uint64 claimBlock;
    }

    bytes32 private constant CLAIM_TYPEHASH =
        keccak256("Claim(address recipient,bytes32 authorizationId,uint64 expiresAt)");

    bool public immutable official;
    string public metadataURI;
    address public authorizationSigner;
    mapping(bytes32 => Authorization) public authorizationState;
    uint256 private _nextTokenId = 1;

    event Locked(uint256 tokenId);
    event PassClaimed(bytes32 indexed authorizationId, address indexed wallet, uint256 indexed tokenId);
    event AuthorizationCancelled(bytes32 indexed authorizationId);
    event AuthorizationSignerChanged(address indexed signer);

    error WrongRecipient();
    error AuthorizationExpired();
    error AuthorizationUnavailable();
    error InvalidAuthorization();
    error AlreadyActive();
    error NonTransferable();
    error InvalidAuthorizationSigner();

    constructor(address initialOwner, address signer, bool isOfficial, string memory uri)
        ERC721(isOfficial ? "SAJ Membership Pass" : "SAJ Practice Pass", isOfficial ? "SAJ" : "SAJP")
        EIP712("SAJMembershipPass", "1")
        Ownable(initialOwner)
    {
        official = isOfficial;
        metadataURI = uri;
        _setAuthorizationSigner(signer);
    }

    function claim(address recipient, bytes32 authorizationId, uint64 expiresAt, bytes calldata signature)
        external
        returns (uint256 tokenId)
    {
        if (msg.sender != recipient) revert WrongRecipient();
        if (block.timestamp >= expiresAt) revert AuthorizationExpired();
        if (authorizationState[authorizationId].status != Status.Unused) revert AuthorizationUnavailable();
        if (official && balanceOf(recipient) != 0) revert AlreadyActive();

        bytes32 digest = _hashTypedDataV4(keccak256(abi.encode(CLAIM_TYPEHASH, recipient, authorizationId, expiresAt)));
        (address recovered, ECDSA.RecoverError error,) = ECDSA.tryRecover(digest, signature);
        if (error != ECDSA.RecoverError.NoError || recovered != authorizationSigner) revert InvalidAuthorization();

        authorizationState[authorizationId] = Authorization(Status.Claimed, uint64(block.number));
        tokenId = _nextTokenId++;
        _safeMint(recipient, tokenId);
        emit Locked(tokenId);
        emit PassClaimed(authorizationId, recipient, tokenId);
    }

    function cancelAuthorization(bytes32 authorizationId) external onlyOwner {
        if (authorizationState[authorizationId].status != Status.Unused) revert AuthorizationUnavailable();
        authorizationState[authorizationId].status = Status.Cancelled;
        emit AuthorizationCancelled(authorizationId);
    }

    function revoke(uint256 tokenId) external onlyOwner {
        _burn(tokenId);
    }

    function isActiveMember(address wallet) external view returns (bool) {
        return wallet != address(0) && balanceOf(wallet) != 0;
    }

    function isActiveToken(uint256 tokenId) external view returns (bool) {
        return _ownerOf(tokenId) != address(0);
    }

    function locked(uint256 tokenId) external view returns (bool) {
        _requireOwned(tokenId);
        return true;
    }

    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        _requireOwned(tokenId);
        return metadataURI;
    }

    function supportsInterface(bytes4 interfaceId) public view override returns (bool) {
        return interfaceId == 0xb45a3c0e || super.supportsInterface(interfaceId);
    }

    function setAuthorizationSigner(address signer) external onlyOwner {
        _setAuthorizationSigner(signer);
    }

    function transferOwnership(address newOwner) public override onlyOwner {
        if (newOwner == authorizationSigner) revert InvalidAuthorizationSigner();
        super.transferOwnership(newOwner);
    }

    function _setAuthorizationSigner(address signer) private {
        if (signer == address(0) || signer == owner() || signer == pendingOwner()) revert InvalidAuthorizationSigner();
        authorizationSigner = signer;
        emit AuthorizationSignerChanged(signer);
    }

    function _update(address to, uint256 tokenId, address auth) internal override returns (address) {
        if (to != address(0) && _ownerOf(tokenId) != address(0)) revert NonTransferable();
        return super._update(to, tokenId, auth);
    }
}
