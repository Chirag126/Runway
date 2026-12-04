// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./utils/Vm.sol";
import {RunwayOffchainResolver} from "../src/ens/RunwayOffchainResolver.sol";

/// CCIP-Read resolver: the TypeScript-signed vector (packages/ens/test-vectors/ccip.json) must verify on-chain;
/// wrong signer and expired answers must revert; only the Safe (owner) can rotate the signer or the URLs.
contract RunwayOffchainResolverTest is TestBase {
    address constant SAFE = address(0x5afe);
    string json;
    RunwayOffchainResolver r;
    address target;

    function setUp() public {
        json = vm.readFile("../packages/ens/test-vectors/ccip.json");
        target = vm.parseJsonAddress(json, ".target");
        string[] memory urls = new string[](1);
        urls[0] = "https://runway-web.example/api/ccip/{sender}/{data}.json";
        RunwayOffchainResolver tmp = new RunwayOffchainResolver(SAFE, vm.parseJsonAddress(json, ".signer"), urls);
        // the vector is signed for a fixed resolver address: place the code there and set its storage via the owner
        vm.etch(target, address(tmp).code);
        r = RunwayOffchainResolver(target);
        vm.prank(SAFE);
        r.setSigner(vm.parseJsonAddress(json, ".signer"));
        vm.prank(SAFE);
        r.setUrls(urls);
        vm.warp(vm.parseJsonUint(json, ".now"));
    }

    function _call(bytes memory response) internal view returns (bool ok, bytes memory ret) {
        bytes memory request = vm.parseJsonBytes(json, ".request");
        (ok, ret) = address(r).staticcall(abi.encodeWithSelector(RunwayOffchainResolver.resolveWithProof.selector, response, request));
    }

    function _sel(bytes memory ret) internal pure returns (bytes4 s) {
        if (ret.length >= 4) s = bytes4(ret);
    }

    function test_typescript_signed_answer_verifies_on_chain() public view {
        bytes memory request = vm.parseJsonBytes(json, ".request");
        bytes memory result = vm.parseJsonBytes(json, ".result");
        uint64 expires = uint64(vm.parseJsonUint(json, ".expires"));
        assertTrue(r.makeSignatureHash(target, expires, request, result) == vm.parseJsonBytes32(json, ".hash"), "same signature hash as TS");
        (bool ok, bytes memory ret) = _call(vm.parseJsonBytes(json, ".response"));
        assertTrue(ok, "resolveWithProof accepts the gateway answer");
        assertTrue(keccak256(abi.decode(ret, (bytes))) == keccak256(result), "returns the signed result");
    }

    function test_wrong_signer_is_refused() public view {
        (bool ok, bytes memory ret) = _call(vm.parseJsonBytes(json, ".wrongSignerResponse"));
        assertTrue(!ok && _sel(ret) == RunwayOffchainResolver.WrongSigner.selector, "wrong signer");
    }

    function test_expired_response_is_refused() public view {
        (bool ok, bytes memory ret) = _call(vm.parseJsonBytes(json, ".expiredResponse"));
        assertTrue(!ok && _sel(ret) == RunwayOffchainResolver.ResponseExpired.selector, "expired");
    }

    function test_forge_signed_answer_and_tampering() public {
        uint256 key = 0xA11CE;
        vm.prank(SAFE);
        r.setSigner(vm.addr(key));
        bytes memory request = vm.parseJsonBytes(json, ".request");
        bytes memory result = abi.encode("1.5 months");
        uint64 expires = uint64(block.timestamp + 300);
        (uint8 v, bytes32 rr, bytes32 s) = vm.sign(key, r.makeSignatureHash(target, expires, request, result));
        bytes memory sig = abi.encodePacked(rr, s, v);
        (bool ok,) = _call(abi.encode(result, expires, sig));
        assertTrue(ok, "forge-signed answer accepted");
        (bool ok2, bytes memory ret2) = _call(abi.encode(abi.encode("99 months"), expires, sig));
        assertTrue(!ok2 && _sel(ret2) == RunwayOffchainResolver.WrongSigner.selector, "tampered result");
        (bool ok3, bytes memory ret3) = _call(abi.encode(result, expires, abi.encodePacked(rr, s)));
        assertTrue(!ok3 && _sel(ret3) == RunwayOffchainResolver.BadSignature.selector, "64-byte signature");
        // rotation: the old signer's answers stop verifying
        vm.prank(SAFE);
        r.setSigner(vm.addr(0xB0B));
        (bool ok4, bytes memory ret4) = _call(abi.encode(result, expires, sig));
        assertTrue(!ok4 && _sel(ret4) == RunwayOffchainResolver.WrongSigner.selector, "rotated signer");
    }

    function test_only_the_safe_rotates_signer_and_urls() public {
        (bool ok, bytes memory ret) = address(r).call(abi.encodeWithSelector(RunwayOffchainResolver.setSigner.selector, address(0xBAD)));
        assertTrue(!ok && _sel(ret) == RunwayOffchainResolver.NotOwner.selector, "non-owner setSigner");
        string[] memory urls = new string[](1);
        urls[0] = "https://evil.example/{sender}/{data}.json";
        (ok, ret) = address(r).call(abi.encodeWithSelector(RunwayOffchainResolver.setUrls.selector, urls));
        assertTrue(!ok && _sel(ret) == RunwayOffchainResolver.NotOwner.selector, "non-owner setUrls");
        assertTrue(r.owner() == SAFE, "owner is the Safe");
    }

    function test_resolve_reverts_with_offchain_lookup_to_the_gateway() public view {
        bytes memory request = vm.parseJsonBytes(json, ".request");
        (bool ok, bytes memory ret) = address(r).staticcall(request);
        assertTrue(!ok && _sel(ret) == RunwayOffchainResolver.OffchainLookup.selector, "OffchainLookup");
        assertTrue(r.supportsInterface(0x9061b923) && r.supportsInterface(0x01ffc9a7), "ENSIP-10 + ERC-165");
    }
}
