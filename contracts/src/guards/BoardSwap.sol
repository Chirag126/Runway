// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IChainlinkFeed} from "../interfaces/IChainlinkFeed.sol";
import {ISaucerSwapV1Router} from "../interfaces/ISaucerSwapV1Router.sol";
import {IUniswapV2Pair} from "../interfaces/IUniswapV2Pair.sol";
import {OracleGuardLib} from "./OracleGuardLib.sol";

/// @title BoardSwap
/// @notice Scheduled (board-approved) path for swaps above the agent's auto-approve limit.
///  The agent creates a native Hedera schedule (HIP-423) of a ContractExecute of `swapHbarForUsdc` with the
///  treasury as scheduled payer and the HBAR attached as payable amount; the board adds signatures with
///  ScheduleSign. The call runs only when the treasury's threshold key has signed, so here msg.sender is the
///  treasury itself; nobody else can call it.
///  - minOut is taken from the guarded oracle AT EXECUTION TIME (minus max slippage), never from the moment the
///    agent proposed: board approvals can take hours and the price may have moved;
///  - `minOutFloor` lets the board (via the proposal) demand at least a fixed amount on top;
///  - `notAfter`: an approval that arrives too late is refused;
///  - only the allowlisted router and tokens; output always to the treasury; per-swap cap.
///  The oracle guard (OracleGuardLib) is embedded with its own state, as in RunwayPlan.
contract BoardSwap {
    uint256 internal constant BPS = 10_000;

    address public immutable treasury;
    ISaucerSwapV1Router public immutable router;
    address public immutable whbar;
    address public immutable usdc;
    uint16 public immutable maxSlippageBps;
    uint256 public immutable maxPerSwapTinybar;
    address public immutable owner;

    OracleGuardLib.Config internal cfg;
    OracleGuardLib.State internal st;

    event BoardSwapped(bytes32 indexed ref, uint256 amountInTinybar, uint256 amountOutUsdc6, uint256 minOutUsdc6, uint256 priceE8);
    event PairSet(address pair);

    error NotTreasury();
    error NotOwner();
    error AlreadySet();
    error BadConfig();
    error Expired(uint256 notAfter, uint256 nowTs);
    error AmountTooLarge(uint256 amount, uint256 max);
    error OracleRejected(OracleGuardLib.Reason reason);
    error PoolBelowOracleBand(uint256 quote, uint256 minOut);

    constructor(
        address treasury_,
        ISaucerSwapV1Router router_,
        address whbar_,
        address usdc_,
        IChainlinkFeed feed,
        uint32 maxAgeSec,
        uint16 maxMoveBps,
        uint8 recoveryReads,
        uint16 dexBandBps,
        uint16 maxSlippageBps_,
        uint256 maxPerSwapTinybar_
    ) {
        if (
            treasury_ == address(0) || address(router_) == address(0) || whbar_ == address(0) || usdc_ == address(0)
                || address(feed) == address(0) || maxAgeSec == 0 || recoveryReads == 0 || maxMoveBps == 0
                || maxMoveBps >= BPS || dexBandBps == 0 || dexBandBps >= BPS || maxSlippageBps_ >= BPS
                || maxPerSwapTinybar_ == 0
        ) revert BadConfig();
        treasury = treasury_;
        router = router_;
        whbar = whbar_;
        usdc = usdc_;
        maxSlippageBps = maxSlippageBps_;
        maxPerSwapTinybar = maxPerSwapTinybar_;
        owner = msg.sender;
        cfg.feed = feed;
        cfg.feedDecimals = feed.decimals();
        cfg.maxAgeSec = maxAgeSec;
        cfg.maxMoveBps = maxMoveBps;
        cfg.recoveryReads = recoveryReads;
        cfg.dexBandBps = dexBandBps;
        cfg.whbar = whbar_;
    }

    /// The pool is set once, after it exists (until then every swap is refused with NO_DEX).
    function setPair(IUniswapV2Pair p) external {
        if (msg.sender != owner) revert NotOwner();
        if (address(cfg.pair) != address(0)) revert AlreadySet();
        if (address(p) == address(0)) revert BadConfig();
        cfg.pair = p;
        emit PairSet(address(p));
    }

    /// Sell the attached HBAR for USDC, paid to the treasury. Callable only by the treasury (board schedule).
    /// @param ref         the agent's decision key hash (links the swap to its HCS decision)
    /// @param minOutFloor board-approved minimum output in USDC (6 dec); the oracle minimum applies on top
    /// @param notAfter    unix seconds after which the approval is stale and the swap is refused
    function swapHbarForUsdc(bytes32 ref, uint256 minOutFloor, uint256 notAfter) external payable returns (uint256 out) {
        if (msg.sender != treasury) revert NotTreasury();
        if (block.timestamp > notAfter) revert Expired(notAfter, block.timestamp);
        uint256 amount = msg.value;
        if (amount == 0 || amount > maxPerSwapTinybar) revert AmountTooLarge(amount, maxPerSwapTinybar);

        OracleGuardLib.Reading memory r = OracleGuardLib.read(cfg);
        (bool valid, OracleGuardLib.Reason reason) = OracleGuardLib.accept(cfg, st, r);
        if (!valid) revert OracleRejected(reason);

        // tinybar * e8 / 1e10 = usdc6, minus slippage, floored once (same as packages/core minOutUsd6)
        uint256 minOut = (amount * r.priceE8 * (BPS - maxSlippageBps)) / (1e10 * BPS);
        if (minOutFloor > minOut) minOut = minOutFloor;

        address[] memory path = new address[](2);
        path[0] = whbar;
        path[1] = usdc;
        uint256[] memory q = router.getAmountsOut(amount, path);
        uint256 quote = q[q.length - 1];
        if (quote < minOut) revert PoolBelowOracleBand(quote, minOut);

        uint256[] memory amounts = router.swapExactETHForTokens{value: amount}(minOut, path, treasury, block.timestamp + 300);
        out = amounts[amounts.length - 1];
        emit BoardSwapped(ref, amount, out, minOut, r.priceE8);
    }

    function config() external view returns (OracleGuardLib.Config memory) {
        return cfg;
    }

    function state() external view returns (OracleGuardLib.State memory) {
        return st;
    }
}
