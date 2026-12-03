// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IHederaScheduleService, HederaResponse} from "../interfaces/IHederaScheduleService.sol";
import {ISaucerSwapV1Router} from "../interfaces/ISaucerSwapV1Router.sol";

/// @title HssSwapSpike (Phase 4 proof, NOT production)
/// @notice Proves the riskiest assumption behind RunwayPlan: a contract can re-schedule itself through
/// HIP-1215 and perform a SaucerSwap swap inside the scheduled call. Mirrors RunwayPlan.check() order:
/// (1) schedule the next tick first, with capacity probing and response-code checks;
/// (2) swap inside try/catch so a failed swap never breaks the schedule chain.
/// Records msg.sender and timing of each scheduled execution for Phase 7 design.
contract HssSwapSpike {
    IHederaScheduleService internal constant HSS = IHederaScheduleService(HederaResponse.SCHEDULE_SERVICE);
    /// block.timestamp on Hedera is the ~2 s block's timestamp, so a call scheduled for second T can
    /// observe T-2 (testnet: TooEarly(1796331310, 1796331312)). 5 s of slack; still cannot run early.
    uint256 public constant TICK_TOLERANCE = 5;

    address public immutable owner;
    ISaucerSwapV1Router public immutable router;
    address public immutable whbar;
    address public immutable tokenOut;
    address public immutable recipient;
    uint256 public immutable gasLimit;

    uint256 public interval;
    uint256 public ticksLeft;
    uint256 public swapOnTick;
    uint256 public swapTinybar;
    uint256 public slippageBps;
    uint256 public tickCount;
    uint256 public nextTickAt;
    address public pendingSchedule;

    event Scheduled(uint256 indexed tick, uint256 desiredSecond, uint256 expirySecond, address scheduleAddress, uint256 scheduleGasUsed);
    event ScheduleFailed(uint256 indexed tick, int64 responseCode, string why, bytes reason, uint256 scheduleGasUsed);
    event TickExecuted(uint256 indexed tick, address sender, uint256 timestamp, uint256 expectedAt);
    event SwapAttempt(uint256 indexed tick, bool ok, uint256 amountIn, uint256 amountOut, uint256 minOut, bytes reason);

    error NotOwner();
    error AlreadyRunning();
    error NotRunning();
    error TooEarly(uint256 nowTs, uint256 notBefore);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(address router_, address whbar_, address tokenOut_, address recipient_, uint256 gasLimit_) payable {
        owner = msg.sender;
        router = ISaucerSwapV1Router(router_);
        whbar = whbar_;
        tokenOut = tokenOut_;
        recipient = recipient_;
        gasLimit = gasLimit_;
    }

    receive() external payable {}

    /// @notice Start a chain of `ticks` scheduled executions, `interval_` seconds apart.
    /// The swap of `swapTinybar_` happens inside tick number `swapOnTick_` (1-based).
    function start(uint256 interval_, uint256 ticks_, uint256 swapOnTick_, uint256 swapTinybar_, uint256 slippageBps_)
        external
        onlyOwner
    {
        if (ticksLeft != 0) revert AlreadyRunning();
        require(ticks_ > 0 && interval_ > 0 && slippageBps_ <= 10_000, "bad params");
        interval = interval_;
        ticksLeft = ticks_;
        swapOnTick = swapOnTick_;
        swapTinybar = swapTinybar_;
        slippageBps = slippageBps_;
        tickCount = 0;
        _scheduleNext();
    }

    /// @notice Called by the network at the scheduled second. Public: anyone may call it, but never
    /// more than TICK_TOLERANCE seconds before `nextTickAt`, so it cannot run early or twice.
    function tick() external {
        if (ticksLeft == 0) revert NotRunning();
        if (block.timestamp + TICK_TOLERANCE < nextTickAt) revert TooEarly(block.timestamp, nextTickAt);
        uint256 expectedAt = nextTickAt;
        tickCount += 1;
        ticksLeft -= 1;
        emit TickExecuted(tickCount, msg.sender, block.timestamp, expectedAt);

        // (1) schedule the next tick FIRST
        if (ticksLeft > 0) {
            _scheduleNext();
        } else {
            pendingSchedule = address(0);
            nextTickAt = 0;
        }
        // (2) then act, isolated by try/catch
        if (tickCount == swapOnTick) _swap();
    }

    /// @notice Owner can stop the chain (deletes the pending schedule) and recover HBAR.
    function stop() external onlyOwner {
        if (pendingSchedule != address(0)) {
            try HSS.deleteSchedule(pendingSchedule) {} catch {}
        }
        ticksLeft = 0;
        pendingSchedule = address(0);
        nextTickAt = 0;
    }

    function withdraw(address payable to, uint256 amountTinybar) external onlyOwner {
        (bool ok,) = to.call{value: amountTinybar}("");
        require(ok, "withdraw failed");
    }

    // ---------------------------------------------------------------------------------------------

    function _scheduleNext() internal {
        uint256 nextTick = tickCount + 1;
        uint256 desired = block.timestamp + interval;
        (bool found, uint256 expiry) = _findCapacity(desired);
        if (!found) {
            ticksLeft = 0;
            emit ScheduleFailed(nextTick, 0, "no capacity", "", 0);
            return;
        }
        bytes memory callData = abi.encodeWithSelector(this.tick.selector);
        uint256 g0 = gasleft();
        try HSS.scheduleCall(address(this), expiry, gasLimit, 0, callData) returns (int64 rc, address sched) {
            uint256 used = g0 - gasleft();
            if (rc != HederaResponse.SUCCESS || sched == address(0)) {
                ticksLeft = 0;
                emit ScheduleFailed(nextTick, rc, "scheduleCall rejected", "", used);
                return;
            }
            pendingSchedule = sched;
            nextTickAt = expiry;
            emit Scheduled(nextTick, desired, expiry, sched, used);
        } catch (bytes memory reason) {
            ticksLeft = 0;
            // e.g. "INSUFFICIENT_GAS" as ASCII bytes: scheduling is paid in gas
            emit ScheduleFailed(nextTick, 0, "scheduleCall reverted", reason, g0 - gasleft());
        }
    }

    /// Probe desired, +1, +2, +4 ... +64 seconds.
    function _findCapacity(uint256 desired) internal view returns (bool, uint256) {
        if (_hasCapacity(desired)) return (true, desired);
        for (uint256 i = 0; i < 7; i++) {
            uint256 candidate = desired + (uint256(1) << i);
            if (_hasCapacity(candidate)) return (true, candidate);
        }
        return (false, 0);
    }

    function _hasCapacity(uint256 second) internal view returns (bool) {
        try HSS.hasScheduleCapacity(second, gasLimit) returns (bool ok) {
            return ok;
        } catch {
            return false;
        }
    }

    function _swap() internal {
        uint256 amountIn = swapTinybar;
        if (address(this).balance < amountIn) {
            emit SwapAttempt(tickCount, false, amountIn, 0, 0, bytes("insufficient HBAR"));
            return;
        }
        address[] memory path = new address[](2);
        path[0] = whbar;
        path[1] = tokenOut;

        uint256 minOut;
        try router.getAmountsOut(amountIn, path) returns (uint256[] memory q) {
            minOut = (q[q.length - 1] * (10_000 - slippageBps)) / 10_000;
        } catch (bytes memory reason) {
            emit SwapAttempt(tickCount, false, amountIn, 0, 0, reason);
            return;
        }
        try router.swapExactETHForTokens{value: amountIn}(minOut, path, recipient, block.timestamp + 300) returns (
            uint256[] memory amounts
        ) {
            emit SwapAttempt(tickCount, true, amounts[0], amounts[amounts.length - 1], minOut, "");
        } catch (bytes memory reason) {
            emit SwapAttempt(tickCount, false, amountIn, 0, minOut, reason);
        }
    }
}
