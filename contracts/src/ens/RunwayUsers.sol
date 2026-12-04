// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// ENSv2 UserRegistry subset (register as in ens-live / ens-setup).
interface IUsersRegistry {
    function register(string calldata label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry)
        external
        returns (uint256 tokenId);
}

/// @title RunwayUsers: first-come names <label>.users.<root> for "Runway for your wallet", plus their records.
/// @notice Registrar and resolver in one contract, on the ENS chain (Sepolia):
///  - claim(label): any wallet claims one free name; this contract registers it in the users UserRegistry (it holds
///    the registrar role there, granted once by the board Safe) with the claimer as owner and itself as resolver;
///  - the name's owner writes its text records (plan hash, plan contract, DCA settings);
///  - the Runway agent may write ONLY its status keys (runway.status, runway.updated) under any user name;
///  - the board Safe can change nothing on a user's name except rotating the agent address.
/// Resolution is ENSIP-10 (resolve(name, data)), so the ENSv2 Universal Resolver reads it like any resolver.
contract RunwayUsers {
    bytes4 internal constant TEXT = 0x59d1d43c; // text(bytes32,string)
    bytes4 internal constant ADDR = 0x3b3b57de; // addr(bytes32)
    bytes4 internal constant ADDR_COIN = 0xf1cb7e06; // addr(bytes32,uint256)
    bytes4 internal constant EXTENDED_RESOLVER = 0x9061b923;
    bytes4 internal constant ERC165 = 0x01ffc9a7;

    address public immutable board;
    IUsersRegistry public immutable registry;
    /// namehash(users.<root>)
    bytes32 public immutable parentNode;
    uint64 public immutable expiry;
    address public agent;

    mapping(bytes32 => address) public ownerOf;
    mapping(bytes32 => string) public labelOf;
    mapping(address => bytes32) public nodeOf;
    mapping(bytes32 => mapping(string => string)) internal _texts;

    event Claimed(address indexed owner, bytes32 indexed node, string label);
    event TextChanged(bytes32 indexed node, string indexed indexedKey, string key, string value, address by);
    event AgentChanged(address agent);

    error NotBoard();
    error BadLabel();
    error Taken(string label);
    error AlreadyHasName(bytes32 node);
    error NotAllowed(address caller, string key);

    constructor(address board_, IUsersRegistry registry_, bytes32 parentNode_, uint64 expiry_, address agent_) {
        board = board_;
        registry = registry_;
        parentNode = parentNode_;
        expiry = expiry_;
        agent = agent_;
    }

    function setAgent(address next) external {
        if (msg.sender != board) revert NotBoard();
        agent = next;
        emit AgentChanged(next);
    }

    /// 3..32 chars of a-z, 0-9 and inner hyphens.
    function validLabel(string memory label) public pure returns (bool) {
        bytes memory b = bytes(label);
        if (b.length < 3 || b.length > 32) return false;
        for (uint256 i = 0; i < b.length; i++) {
            bytes1 c = b[i];
            bool ok = (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || (c == 0x2d && i != 0 && i != b.length - 1);
            if (!ok) return false;
        }
        return true;
    }

    function nodeFor(string memory label) public view returns (bytes32) {
        return keccak256(abi.encodePacked(parentNode, keccak256(bytes(label))));
    }

    function claim(string calldata label) external returns (bytes32 node) {
        if (!validLabel(label)) revert BadLabel();
        if (nodeOf[msg.sender] != bytes32(0)) revert AlreadyHasName(nodeOf[msg.sender]);
        node = nodeFor(label);
        if (ownerOf[node] != address(0)) revert Taken(label);
        ownerOf[node] = msg.sender;
        labelOf[node] = label;
        nodeOf[msg.sender] = node;
        // owner gets the name token; no registry roles (records live here, guarded by ownerOf)
        registry.register(label, msg.sender, address(0), address(this), 0, expiry);
        emit Claimed(msg.sender, node, label);
    }

    function isAgentKey(string memory key) public pure returns (bool) {
        bytes32 k = keccak256(bytes(key));
        return k == keccak256("runway.status") || k == keccak256("runway.updated");
    }

    function setText(bytes32 node, string calldata key, string calldata value) external {
        address o = ownerOf[node];
        bool allowed = (o != address(0) && msg.sender == o) || (o != address(0) && msg.sender == agent && isAgentKey(key));
        if (!allowed) revert NotAllowed(msg.sender, key);
        _texts[node][key] = value;
        emit TextChanged(node, key, key, value, msg.sender);
    }

    function text(bytes32 node, string calldata key) external view returns (string memory) {
        return _texts[node][key];
    }

    function addr(bytes32 node) external view returns (address) {
        return ownerOf[node];
    }

    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == ERC165 || id == EXTENDED_RESOLVER;
    }

    /// ENSIP-10: text and addr for <label>.users.<root>; the name's owner is its ETH address.
    function resolve(bytes calldata name, bytes calldata data) external view returns (bytes memory) {
        bytes32 node = dnsNamehash(name);
        bytes4 sel = bytes4(data[:4]);
        if (sel == TEXT) {
            (, string memory key) = abi.decode(data[4:], (bytes32, string));
            return abi.encode(_texts[node][key]);
        }
        if (sel == ADDR) return abi.encode(ownerOf[node]);
        if (sel == ADDR_COIN) {
            (, uint256 coinType) = abi.decode(data[4:], (bytes32, uint256));
            address o = ownerOf[node];
            if (coinType == 60 && o != address(0)) return abi.encode(abi.encodePacked(o));
            return abi.encode(bytes(""));
        }
        return abi.encode(bytes(""));
    }

    /// namehash of a DNS-encoded name (length-prefixed labels, 0-terminated).
    function dnsNamehash(bytes calldata name) public pure returns (bytes32 node) {
        uint256[] memory starts = new uint256[](32);
        uint256 n = 0;
        uint256 i = 0;
        while (i < name.length && uint8(name[i]) != 0) {
            if (n == 32) revert BadLabel();
            starts[n++] = i;
            i += uint8(name[i]) + 1;
        }
        node = bytes32(0);
        while (n > 0) {
            n--;
            uint256 s = starts[n];
            uint256 len = uint8(name[s]);
            node = keccak256(abi.encodePacked(node, keccak256(name[s + 1:s + 1 + len])));
        }
    }
}
