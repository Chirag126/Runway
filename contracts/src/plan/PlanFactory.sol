// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RunwayPlan} from "./RunwayPlan.sol";

/// @title PlanFactory (registry)
/// @notice Public index of every RunwayPlan a treasury has had (address, hash, version), so the web app,
/// the agent and judges can find them without trusting Runway's servers.
/// RunwayPlan is deployed on its own and then registered here. A factory that runs `new RunwayPlan`
/// would embed RunwayPlan's whole creation code in its own bytecode and risk Hedera's 24 KB contract
/// size limit (EIP-170). Registration reads every field from the plan itself; only the plan's deployer
/// can register it, once. The trust anchor stays the board-approved hash in ENS plus treasury-only
/// activation; this registry is an index, not an authority.
contract PlanFactory {
    struct Entry {
        address plan;
        bytes32 planHash;
        uint32 version;
        uint256 registeredAt;
        address deployer;
    }

    mapping(address => Entry[]) internal _plans;
    mapping(address => bool) public registered;

    event PlanCreated(address indexed treasury, address indexed plan, bytes32 planHash, uint32 version, address deployer);

    error NotDeployer();
    error AlreadyRegistered();
    error NotAPlan();

    function register(RunwayPlan plan) external {
        if (registered[address(plan)]) revert AlreadyRegistered();
        if (address(plan).code.length == 0) revert NotAPlan();
        address d = plan.deployer();
        if (msg.sender != d) revert NotDeployer();
        address treasury = plan.treasury();
        bytes32 h = plan.planHash();
        uint32 v = plan.version();
        if (treasury == address(0) || h == bytes32(0)) revert NotAPlan();
        registered[address(plan)] = true;
        _plans[treasury].push(Entry({plan: address(plan), planHash: h, version: v, registeredAt: block.timestamp, deployer: d}));
        emit PlanCreated(treasury, address(plan), h, v, d);
    }

    function plansOf(address treasury) external view returns (Entry[] memory) {
        return _plans[treasury];
    }

    function planCount(address treasury) external view returns (uint256) {
        return _plans[treasury].length;
    }

    function latestPlan(address treasury) external view returns (Entry memory e) {
        Entry[] storage list = _plans[treasury];
        if (list.length > 0) e = list[list.length - 1];
    }
}
