// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IChainlinkFeed} from "../interfaces/IChainlinkFeed.sol";
import {IUniswapV2Pair} from "../interfaces/IUniswapV2Pair.sol";
import {OracleGuardLib} from "./OracleGuardLib.sol";

/// @title OracleGuard
/// @notice Standalone deployment of OracleGuardLib. Exactly one consumer (e.g. SwapGuard) may run the
/// stateful check; anyone may `preview` (read-only). The DEX pair can be set once, after the pool exists;
/// until then every check returns NO_DEX (nothing is usable). RunwayPlan embeds the library directly.
contract OracleGuard {

    OracleGuardLib.Config internal cfg;
    OracleGuardLib.State internal st;
    address public immutable owner;
    address public consumer;

    event Checked(bool valid, OracleGuardLib.Reason reason, uint256 priceE8, uint256 dexPriceE8, uint80 roundId);
    event ConsumerSet(address consumer);
    event PairSet(address pair);

    error NotOwner();
    error NotConsumer();
    error AlreadySet();
    error BadConfig();

    constructor(
        IChainlinkFeed feed,
        uint32 maxAgeSec,
        uint16 maxMoveBps,
        uint8 recoveryReads,
        uint16 dexBandBps,
        address whbar
    ) {
        if (address(feed) == address(0) || whbar == address(0) || maxAgeSec == 0 || recoveryReads == 0) revert BadConfig();
        if (maxMoveBps == 0 || maxMoveBps >= 10_000 || dexBandBps == 0 || dexBandBps >= 10_000) revert BadConfig();
        owner = msg.sender;
        cfg.feed = feed;
        cfg.feedDecimals = feed.decimals();
        cfg.maxAgeSec = maxAgeSec;
        cfg.maxMoveBps = maxMoveBps;
        cfg.recoveryReads = recoveryReads;
        cfg.dexBandBps = dexBandBps;
        cfg.whbar = whbar;
    }

    function setConsumer(address c) external {
        if (msg.sender != owner) revert NotOwner();
        if (consumer != address(0)) revert AlreadySet();
        if (c == address(0)) revert BadConfig();
        consumer = c;
        emit ConsumerSet(c);
    }

    function setPair(IUniswapV2Pair p) external {
        if (msg.sender != owner) revert NotOwner();
        if (address(cfg.pair) != address(0)) revert AlreadySet();
        if (address(p) == address(0)) revert BadConfig();
        cfg.pair = p;
        emit PairSet(address(p));
    }

    /// Stateful check; consumer only. Returns valid=false with a reason on any failure.
    function check() external returns (bool valid, OracleGuardLib.Reason reason, uint256 priceE8) {
        if (msg.sender != consumer) revert NotConsumer();
        OracleGuardLib.Reading memory r = OracleGuardLib.read(cfg);
        (valid, reason) = OracleGuardLib.accept(cfg, st, r);
        priceE8 = valid ? r.priceE8 : 0;
        emit Checked(valid, reason, r.priceE8, r.dexPriceE8, r.roundId);
    }

    /// Read-only view of the stateless checks plus whether the jump rule would block it.
    function preview()
        external
        view
        returns (bool feedAndBandOk, OracleGuardLib.Reason reason, uint256 priceE8, uint256 dexPriceE8, bool largeMove)
    {
        OracleGuardLib.Reading memory r = OracleGuardLib.read(cfg);
        largeMove = r.ok && st.lastPriceE8 != 0 && OracleGuardLib.diffBps(r.priceE8, st.lastPriceE8) > cfg.maxMoveBps;
        return (r.ok, r.reason, r.priceE8, r.dexPriceE8, largeMove);
    }

    function config() external view returns (OracleGuardLib.Config memory) {
        return cfg;
    }

    function state() external view returns (OracleGuardLib.State memory) {
        return st;
    }
}
