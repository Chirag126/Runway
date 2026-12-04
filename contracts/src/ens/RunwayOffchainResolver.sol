// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title RunwayOffchainResolver
/// @notice ENSIP-10 extended resolver for live.<name> that answers with CCIP-Read (EIP-3668): resolve() reverts with
///  OffchainLookup pointing at the Runway gateway (a route inside runway-web); the client fetches the answer and
///  calls resolveWithProof, which accepts it only if it is signed by the current gateway signer and not expired.
///  Signature scheme as ENS's reference offchain resolver:
///    hash = keccak256(0x1900 || this || uint64 expires || keccak256(request) || keccak256(result))
///  The signer and the gateway URLs can be changed ONLY by the owner, set once to the board Safe.
contract RunwayOffchainResolver {
    /// keccak256("resolve(bytes,bytes)")[:4]
    bytes4 internal constant EXTENDED_RESOLVER_ID = 0x9061b923;
    bytes4 internal constant ERC165_ID = 0x01ffc9a7;
    uint256 internal constant HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    address public immutable owner;
    address public signer;
    string[] internal _urls;

    event SignerChanged(address indexed previous, address indexed next);
    event UrlsChanged(string[] urls);

    error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);
    error NotOwner();
    error BadConfig();
    error ResponseExpired(uint64 expires, uint256 nowTs);
    error BadSignature();
    error WrongSigner(address recovered, address expected);

    constructor(address owner_, address signer_, string[] memory urls_) {
        if (owner_ == address(0) || signer_ == address(0) || urls_.length == 0) revert BadConfig();
        owner = owner_;
        signer = signer_;
        _store(urls_);
        emit SignerChanged(address(0), signer_);
        emit UrlsChanged(urls_);
    }

    /// Rotate the gateway signer (board Safe only).
    function setSigner(address next) external {
        if (msg.sender != owner) revert NotOwner();
        if (next == address(0)) revert BadConfig();
        emit SignerChanged(signer, next);
        signer = next;
    }

    /// Change the gateway URL templates (board Safe only).
    function setUrls(string[] memory next) external {
        if (msg.sender != owner) revert NotOwner();
        if (next.length == 0) revert BadConfig();
        _store(next);
        emit UrlsChanged(next);
    }

    /// Element-wise copy: the legacy code generator cannot copy a nested dynamic array straight into storage.
    function _store(string[] memory next) internal {
        delete _urls;
        for (uint256 i = 0; i < next.length; i++) _urls.push(next[i]);
    }

    function urls() external view returns (string[] memory) {
        return _urls;
    }

    /// ENSIP-10: always defers to the gateway.
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory) {
        bytes memory callData = abi.encodeWithSelector(EXTENDED_RESOLVER_ID, name, data);
        revert OffchainLookup(address(this), _urls, callData, this.resolveWithProof.selector, callData);
    }

    /// EIP-3668 callback: response = abi.encode(bytes result, uint64 expires, bytes signature); extraData = request.
    function resolveWithProof(bytes calldata response, bytes calldata extraData) external view returns (bytes memory) {
        (bytes memory result, uint64 expires, bytes memory sig) = abi.decode(response, (bytes, uint64, bytes));
        if (expires < block.timestamp) revert ResponseExpired(expires, block.timestamp);
        address who = _recover(makeSignatureHash(address(this), expires, extraData, result), sig);
        if (who == address(0)) revert BadSignature();
        if (who != signer) revert WrongSigner(who, signer);
        return result;
    }

    function makeSignatureHash(address target, uint64 expires, bytes memory request, bytes memory result) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(hex"1900", target, expires, keccak256(request), keccak256(result)));
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == EXTENDED_RESOLVER_ID || id == ERC165_ID;
    }

    /// ecrecover with malleability checks (65 bytes, low s, v in {27, 28}); address(0) when invalid.
    function _recover(bytes32 h, bytes memory sig) internal pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(sig, 0x20))
            s := mload(add(sig, 0x40))
            v := byte(0, mload(add(sig, 0x60)))
        }
        if (v < 27) v += 27;
        if ((v != 27 && v != 28) || uint256(s) > HALF_N) return address(0);
        return ecrecover(h, v, r, s);
    }
}
