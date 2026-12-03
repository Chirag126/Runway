// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./utils/Vm.sol";
import {HssSwapSpike} from "../src/spike/HssSwapSpike.sol";
import {IHederaScheduleService, HederaResponse} from "../src/interfaces/IHederaScheduleService.sol";

/// Mock of the 0x16b Schedule Service. Its code is etched at 0x16b, so its storage lives there.
contract MockHSS {
    uint256 public calls;
    int64 public rc = 22;
    bool public capacity = true;
    uint256 public capacityFrom; // seconds >= this have capacity (0 = all)
    address public lastTo;
    uint256 public lastExpiry;
    uint256 public lastGas;
    uint64 public lastValue;
    bytes public lastData;
    address public deleted;

    function setRc(int64 v) external { rc = v; }
    function setCapacity(bool v, uint256 from) external { capacity = v; capacityFrom = from; }

    function scheduleCall(address to, uint256 expirySecond, uint256 gasLimit, uint64 value, bytes memory callData)
        external
        returns (int64, address)
    {
        calls += 1;
        lastTo = to;
        lastExpiry = expirySecond;
        lastGas = gasLimit;
        lastValue = value;
        lastData = callData;
        return (rc, address(uint160(0x5000 + calls)));
    }

    function hasScheduleCapacity(uint256 expirySecond, uint256) external view returns (bool) {
        return capacity && expirySecond >= capacityFrom;
    }

    function deleteSchedule(address s) external returns (int64) {
        deleted = s;
        return 22;
    }
}

contract MockRouter {
    bool public fail;
    uint256 public swaps;
    uint256 public hssCallsAtSwap;
    uint256 public lastValue;
    uint256 public lastMinOut;
    address public lastTo;

    function setFail(bool v) external { fail = v; }

    function getAmountsOut(uint256 amountIn, address[] calldata) external pure returns (uint256[] memory a) {
        a = new uint256[](2);
        a[0] = amountIn;
        a[1] = amountIn * 2;
    }

    function swapExactETHForTokens(uint256 amountOutMin, address[] calldata, address to, uint256)
        external
        payable
        returns (uint256[] memory a)
    {
        require(!fail, "pool says no");
        swaps += 1;
        hssCallsAtSwap = MockHSS(address(0x16b)).calls();
        lastValue = msg.value;
        lastMinOut = amountOutMin;
        lastTo = to;
        a = new uint256[](2);
        a[0] = msg.value;
        a[1] = msg.value * 2;
    }
}

contract HssSwapSpikeTest is TestBase {
    MockHSS hss = MockHSS(address(0x16b));
    MockRouter router;
    HssSwapSpike spike;
    address constant WHBAR = address(0x3ad2);
    address constant TOKEN = address(0x7777);
    address constant RECIPIENT = address(0xBEEF);
    uint256 constant T0 = 1_800_000_000;

    function setUp() public {
        vm.etch(address(0x16b), address(new MockHSS()).code);
        hss.setRc(22);
        hss.setCapacity(true, 0);
        router = new MockRouter();
        vm.warp(T0);
        spike = new HssSwapSpike(address(router), WHBAR, TOKEN, RECIPIENT, 3_000_000);
        vm.deal(address(spike), 10e8); // 10 HBAR in tinybar units
    }

    function test_selectors_match_hedera_docs() public pure {
        assertTrue(IHederaScheduleService.scheduleCall.selector == bytes4(0x6f5bfde8), "scheduleCall");
        assertTrue(IHederaScheduleService.hasScheduleCapacity.selector == bytes4(0xdfb4a999), "hasScheduleCapacity");
        assertTrue(IHederaScheduleService.deleteSchedule.selector == bytes4(0x72d42394), "deleteSchedule(address)");
        assertTrue(HederaResponse.SUCCESS == 22, "SUCCESS");
    }

    function test_start_schedules_tick_on_itself() public {
        spike.start(20, 2, 2, 1e8, 500);
        assertEq(hss.calls(), 1, "one schedule");
        assertTrue(hss.lastTo() == address(spike), "target is self");
        assertEq(hss.lastExpiry(), T0 + 20, "expiry");
        assertEq(hss.lastGas(), 3_000_000, "gas");
        assertEq(hss.lastValue(), 0, "no value");
        assertTrue(keccak256(hss.lastData()) == keccak256(abi.encodeWithSelector(HssSwapSpike.tick.selector)), "calldata = tick()");
        assertEq(spike.nextTickAt(), T0 + 20, "nextTickAt");
        assertTrue(spike.pendingSchedule() == address(0x5001), "schedule address stored");
    }

    function test_tick_cannot_run_early() public {
        spike.start(20, 2, 2, 1e8, 500);
        vm.warp(T0 + 14);
        (bool ok,) = address(spike).call(abi.encodeWithSelector(HssSwapSpike.tick.selector));
        assertTrue(!ok, "early tick must revert");
        vm.warp(T0 + 18); // Hedera block timestamp observed 2 s before the scheduled second
        (ok,) = address(spike).call(abi.encodeWithSelector(HssSwapSpike.tick.selector));
        assertTrue(ok, "tick within the 5 s tolerance");
    }

    function test_chain_schedules_before_swapping_and_swaps_on_tick_two() public {
        spike.start(20, 2, 2, 1e8, 500);
        vm.warp(T0 + 20);
        spike.tick(); // tick 1: schedules tick 2, no swap
        assertEq(hss.calls(), 2, "tick 1 scheduled tick 2");
        assertEq(router.swaps(), 0, "no swap on tick 1");
        assertEq(spike.nextTickAt(), T0 + 40, "next");

        vm.warp(T0 + 40);
        spike.tick(); // tick 2: last tick, swaps
        assertEq(hss.calls(), 2, "nothing scheduled after the last tick");
        assertEq(router.swaps(), 1, "swapped");
        assertEq(router.lastValue(), 1e8, "1 HBAR in");
        assertEq(router.lastMinOut(), (2e8 * 9500) / 10_000, "minOut = quote - 5%");
        assertTrue(router.lastTo() == RECIPIENT, "output to recipient");
        assertEq(spike.ticksLeft(), 0, "done");

        (bool ok,) = address(spike).call(abi.encodeWithSelector(HssSwapSpike.tick.selector));
        assertTrue(!ok, "no tick after the chain ends");
    }

    function test_next_tick_is_scheduled_before_the_swap_runs() public {
        spike.start(20, 3, 1, 1e8, 500);
        vm.warp(T0 + 20);
        spike.tick(); // swaps on tick 1 while 2 remain
        assertEq(router.hssCallsAtSwap(), 2, "schedule call happened before the router was called");
    }

    function test_failed_swap_does_not_break_the_chain() public {
        router.setFail(true);
        spike.start(20, 3, 1, 1e8, 500);
        vm.warp(T0 + 20);
        spike.tick();
        assertEq(router.swaps(), 0, "swap failed");
        assertEq(spike.ticksLeft(), 2, "chain continues");
        assertEq(spike.nextTickAt(), T0 + 40, "next scheduled");
    }

    function test_rejected_schedule_stops_chain_but_swap_still_runs() public {
        spike.start(20, 3, 1, 1e8, 500);
        hss.setRc(7); // not SUCCESS
        vm.warp(T0 + 20);
        spike.tick();
        assertEq(spike.ticksLeft(), 0, "chain stopped on bad response code");
        assertEq(router.swaps(), 1, "swap still attempted");
    }

    function test_capacity_probing_moves_to_a_later_second() public {
        hss.setCapacity(true, T0 + 20 + 4); // only +4 s and later has capacity
        spike.start(20, 2, 2, 1e8, 500);
        assertEq(hss.lastExpiry(), T0 + 24, "probed desired, +1, +2, +4");
    }

    function test_no_capacity_fails_gracefully() public {
        hss.setCapacity(false, 0);
        spike.start(20, 2, 2, 1e8, 500);
        assertEq(hss.calls(), 0, "nothing scheduled");
        assertEq(spike.ticksLeft(), 0, "chain not started");
    }

    function test_only_owner_controls_and_stop_deletes_schedule() public {
        vm.prank(address(0xBAD));
        (bool ok,) = address(spike).call(abi.encodeWithSelector(HssSwapSpike.start.selector, 20, 2, 2, 1e8, 500));
        assertTrue(!ok, "non-owner start");
        spike.start(20, 2, 2, 1e8, 500);
        spike.stop();
        assertTrue(hss.deleted() == address(0x5001), "pending schedule deleted");
        assertEq(spike.ticksLeft(), 0, "stopped");
    }
}
