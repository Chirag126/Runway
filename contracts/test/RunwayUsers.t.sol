// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./utils/Vm.sol";
import {RunwayUsers, IUsersRegistry} from "../src/ens/RunwayUsers.sol";

contract MockUsersRegistry {
    uint256 public calls;
    string public lastLabel;
    address public lastOwner;
    address public lastResolver;
    uint256 public lastRoles;

    function register(string calldata label, address owner, address, address resolver, uint256 roleBitmap, uint64) external returns (uint256) {
        calls += 1;
        lastLabel = label;
        lastOwner = owner;
        lastResolver = resolver;
        lastRoles = roleBitmap;
        return calls;
    }
}

/// First-come user names: taken labels rejected, one name per wallet, the owner writes records, the agent only its
/// status keys, the board nothing but the agent address; ENSIP-10 resolve answers text and addr.
contract RunwayUsersTest is TestBase {
    address constant SAFE = address(0x5afe);
    address constant AGENT = address(0xA9E47);
    address constant ALICE = address(0xa11ce);
    address constant BOB = address(0xb0b);
    MockUsersRegistry reg;
    RunwayUsers u;
    // namehash("users.runwayagent.eth")
    bytes32 parent;

    function setUp() public {
        reg = new MockUsersRegistry();
        bytes32 eth = keccak256(abi.encodePacked(bytes32(0), keccak256("eth")));
        bytes32 root = keccak256(abi.encodePacked(eth, keccak256("runwayagent")));
        parent = keccak256(abi.encodePacked(root, keccak256("users")));
        u = new RunwayUsers(SAFE, IUsersRegistry(address(reg)), parent, 2_000_000_000, AGENT);
    }

    function _claim(address who, string memory label) internal returns (bool ok, bytes memory ret) {
        vm.prank(who);
        (ok, ret) = address(u).call(abi.encodeWithSelector(RunwayUsers.claim.selector, label));
    }

    function _set(address who, bytes32 node, string memory key, string memory value) internal returns (bool ok) {
        vm.prank(who);
        (ok,) = address(u).call(abi.encodeWithSelector(RunwayUsers.setText.selector, node, key, value));
    }

    function test_claim_registers_owner_with_this_resolver_and_no_roles() public {
        (bool ok,) = _claim(ALICE, "alice");
        assertTrue(ok, "claim");
        assertTrue(reg.lastOwner() == ALICE && reg.lastResolver() == address(u) && reg.lastRoles() == 0, "registry call");
        assertTrue(u.ownerOf(u.nodeFor("alice")) == ALICE, "owner recorded");
    }

    function test_taken_label_bad_label_and_second_name_rejected() public {
        _claim(ALICE, "alice");
        (bool ok, bytes memory ret) = _claim(BOB, "alice");
        assertTrue(!ok && bytes4(ret) == RunwayUsers.Taken.selector, "taken");
        (ok, ret) = _claim(BOB, "Bob!");
        assertTrue(!ok && bytes4(ret) == RunwayUsers.BadLabel.selector, "bad label");
        (ok, ret) = _claim(BOB, "-bob");
        assertTrue(!ok && bytes4(ret) == RunwayUsers.BadLabel.selector, "leading hyphen");
        (ok, ret) = _claim(ALICE, "alice2");
        assertTrue(!ok && bytes4(ret) == RunwayUsers.AlreadyHasName.selector, "one name per wallet");
    }

    function test_owner_writes_records_agent_only_status_board_nothing() public {
        _claim(ALICE, "alice");
        bytes32 n = u.nodeFor("alice");
        assertTrue(_set(ALICE, n, "runway.plan-hash", "0x1234"), "owner writes plan hash");
        assertTrue(_set(AGENT, n, "runway.status", "protected"), "agent writes status");
        assertTrue(!_set(AGENT, n, "runway.plan-hash", "0xbad"), "agent cannot write the plan hash");
        assertTrue(!_set(SAFE, n, "runway.plan-hash", "0xbad"), "the board cannot edit a user's records");
        assertTrue(!_set(BOB, n, "runway.status", "x"), "strangers cannot write");
        assertEqStr(u.text(n, "runway.plan-hash"), "0x1234", "value kept");
    }

    function test_resolve_text_and_addr_from_dns_name() public {
        _claim(ALICE, "alice");
        bytes32 n = u.nodeFor("alice");
        _set(ALICE, n, "runway.plan", "0.0.123");
        bytes memory dns = abi.encodePacked(uint8(5), "alice", uint8(5), "users", uint8(11), "runwayagent", uint8(3), "eth", uint8(0));
        assertTrue(u.dnsNamehash(dns) == n, "dns namehash");
        bytes memory t = u.resolve(dns, abi.encodeWithSelector(bytes4(0x59d1d43c), n, "runway.plan"));
        assertEqStr(abi.decode(t, (string)), "0.0.123", "text via resolve");
        bytes memory a = u.resolve(dns, abi.encodeWithSelector(bytes4(0x3b3b57de), n));
        assertTrue(abi.decode(a, (address)) == ALICE, "addr via resolve");
        assertTrue(u.supportsInterface(0x9061b923), "ENSIP-10");
    }
}
