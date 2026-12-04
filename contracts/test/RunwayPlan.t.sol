// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./utils/Vm.sol";
import {MockFeed, MockPair, MockGuardRouter, MockHTS} from "./mocks/GuardMocks.sol";
import {PlanMockHSS} from "./mocks/PlanMocks.sol";
import {RunwayPlan} from "../src/plan/RunwayPlan.sol";
import {PlanFactory} from "../src/plan/PlanFactory.sol";
import {PlanEvaluator} from "../src/plan/PlanEvaluator.sol";
import {IChainlinkFeed} from "../src/interfaces/IChainlinkFeed.sol";
import {IUniswapV2Pair} from "../src/interfaces/IUniswapV2Pair.sol";
import {ISaucerSwapV1Router} from "../src/interfaces/ISaucerSwapV1Router.sol";

contract RunwayPlanTest is TestBase {
    address constant WHBAR = address(0x3ad2);
    address constant USDC = address(0x68cda);
    address constant TREASURY = address(0xb2cd85);
    address constant AGENT = address(0xA9E47);
    uint256 constant T0 = 1_800_000_000;
    uint256 constant HBAR = 1e8;
    bytes32 constant HASH = keccak256("runway plan v1");

    PlanMockHSS hss = PlanMockHSS(address(0x16b));
    MockHTS hts = MockHTS(address(0x167));
    MockFeed feed;
    MockPair pair;
    MockGuardRouter router;
    RunwayPlan plan;
    uint80 round;

    function setUp() public {
        vm.warp(T0);
        vm.etch(address(0x16b), address(new PlanMockHSS()).code);
        vm.etch(address(0x167), address(new MockHTS()).code);
        hss.setRc(22);
        hts.setRc(22);
        feed = new MockFeed();
        pair = new MockPair(WHBAR);
        router = new MockGuardRouter();
        router.setRate(49_800); // 0.0498 USDC per HBAR
        _price(5_000_000);
        plan = new RunwayPlan(_params(0), _rules());
        vm.deal(TREASURY, 3000 * HBAR);
        // Gas money. The mock HTS cannot move balances, so the allowance pull is simulated by this balance
        // (the router receives msg.value from the plan).
        vm.deal(address(plan), 1000 * HBAR);
    }

    // ------------------------------------------------------------------ helpers

    function _params(uint8 fundingMode) internal view returns (RunwayPlan.Params memory p) {
        p.planHash = HASH;
        p.version = 1;
        p.treasury = TREASURY;
        p.agent = AGENT;
        p.fundingMode = fundingMode;
        p.budgetTinybar = 1000 * HBAR;
        p.heartbeatTimeoutSec = 3600;
        p.limits = PlanEvaluator.Limits({maxPerExecutionTinybar: 500 * HBAR, dailyCapTinybar: 1000 * HBAR, maxSlippageBps: 100});
        p.oracle = RunwayPlan.OracleParams({feed: IChainlinkFeed(address(feed)), maxAgeSec: 172_800, maxMoveBps: 2000, recoveryReads: 3, dexBandBps: 300});
        p.router = ISaucerSwapV1Router(address(router));
        p.whbar = WHBAR;
        p.usdc = USDC;
        p.pair = IUniswapV2Pair(address(pair));
        p.intervalsSec = [uint32(21_600), 3600, 900, 300];
        p.checkGasLimit = 5_000_000;
        p.estCheckCostTinybar = 26e7; // 2.6 HBAR per check (spike measurement)
        p.lowBalanceChecks = 10;
    }

    function _rules() internal pure returns (PlanEvaluator.Rule[] memory r) {
        r = new PlanEvaluator.Rule[](2);
        r[0] = PlanEvaluator.Rule({id: "floor-040", mode: 0, triggerBelowE8: 4_000_000, stopAboveE8: 4_600_000, trancheBps: 1000, tranches: 3, intervalSec: 3600});
        r[1] = PlanEvaluator.Rule({id: "fallback-045", mode: 1, triggerBelowE8: 4_500_000, stopAboveE8: 5_000_000, trancheBps: 500, tranches: 2, intervalSec: 1800});
    }

    /// Fresh feed round and an in-band pool at `e8`.
    function _price(uint256 e8) internal {
        round += 1;
        feed.set(round, int256(e8), block.timestamp);
        pair.setReserves(uint112(1e14), uint112(e8 * 1e4));
    }

    function _activate() internal {
        vm.prank(TREASURY);
        plan.activatePlan(HASH);
    }

    /// Jump to the scheduled second, set the price, run the check.
    function _checkAt(uint256 e8) internal {
        vm.warp(plan.nextCheckAt());
        _price(e8);
        plan.check();
    }

    function _heartbeat() internal {
        vm.prank(AGENT);
        plan.heartbeat();
    }

    // ------------------------------------------------------------------ activation

    function test_only_treasury_can_activate_and_only_with_the_approved_hash() public {
        vm.prank(AGENT);
        (bool ok, bytes memory ret) = address(plan).call(abi.encodeWithSelector(RunwayPlan.activatePlan.selector, HASH));
        assertTrue(!ok && bytes4(ret) == RunwayPlan.NotTreasury.selector, "agent cannot activate");
        vm.prank(TREASURY);
        (ok, ret) = address(plan).call(abi.encodeWithSelector(RunwayPlan.activatePlan.selector, keccak256("other")));
        assertTrue(!ok && bytes4(ret) == RunwayPlan.WrongPlanHash.selector, "wrong hash");
        _activate();
        assertTrue(plan.active() && plan.activated(), "active");
        vm.prank(TREASURY);
        (ok, ret) = address(plan).call(abi.encodeWithSelector(RunwayPlan.activatePlan.selector, HASH));
        assertTrue(!ok && bytes4(ret) == RunwayPlan.AlreadyActivated.selector, "once");
    }

    function test_check_before_activation_is_a_noop() public {
        plan.check();
        assertEq(plan.checks(), 0, "no check");
        assertEq(hss.calls(), 0, "nothing scheduled");
    }

    // ------------------------------------------------------------------ the check

    function test_first_check_schedules_the_next_one_on_itself() public {
        _activate();
        plan.check();
        assertEq(plan.checks(), 1, "ran");
        assertEq(hss.calls(), 1, "scheduled");
        assertTrue(hss.lastTo() == address(plan), "target self");
        assertEq(hss.lastGas(), 5_000_000, "gas");
        assertTrue(keccak256(hss.lastData()) == keccak256(abi.encodeWithSelector(RunwayPlan.check.selector)), "calls check()");
        assertEq(plan.nextCheckAt(), T0 + 900, "first interval: unknown price -> close interval");
        assertEq(router.swaps(), 0, "calm: no swap");
    }

    function test_early_and_double_checks_are_noops() public {
        _activate();
        plan.check();
        plan.check(); // same second
        assertEq(plan.checks(), 1, "double is a no-op");
        vm.warp(plan.nextCheckAt() - 6);
        plan.check();
        assertEq(plan.checks(), 1, "6 s early is a no-op");
        assertEq(hss.calls(), 1, "no extra schedule");
        vm.warp(plan.nextCheckAt() - 5);
        plan.check();
        assertEq(plan.checks(), 2, "within the 5 s tolerance runs");
    }

    function test_crash_runs_the_always_rule_and_pays_the_treasury() public {
        _activate();
        plan.check(); // reference $0.050
        _checkAt(4_200_000); // -16%: accepted
        _checkAt(3_900_000); // -7%: below the $0.040 trigger
        assertEq(router.swaps(), 1, "swapped");
        assertTrue(router.lastTo() == TREASURY, "USDC to the treasury");
        assertTrue(hts.fromAcct() == TREASURY && hts.fromApproval(), "pulled via the treasury allowance");
        // tranche = 10% of the treasury's 3000 HBAR = 300 HBAR (<= maxPer 500, budget 1000)
        assertEq(router.lastValue(), 300 * HBAR, "tranche size from bps snapshot");
        assertEq(router.lastMinOut(), (300 * HBAR * 3_900_000 * 9900) / (1e10 * 10_000), "oracle minOut");
        PlanEvaluator.RuleState[] memory rs = plan.ruleStates();
        assertEq(rs[0].executed, 1, "tranche counter");
        assertEq(plan.budgetRemainingTinybar(), 700 * HBAR, "budget");
        assertEq(plan.nextCheckAt(), block.timestamp + 300, "armed rule -> fastest interval");
    }

    function test_fallback_rule_waits_for_the_heartbeat_timeout() public {
        _activate();
        plan.check(); // $0.050
        _heartbeat();
        _checkAt(4_400_000); // below the fallback trigger, above the floor
        assertEq(router.swaps(), 0, "agent alive: fallback off");
        // agent goes silent for longer than heartbeat-timeout (3600 s)
        vm.warp(block.timestamp + 3601);
        _price(4_400_000);
        plan.check();
        assertEq(router.swaps(), 1, "fallback fired");
        assertEq(router.lastValue(), 150 * HBAR, "5% of 3000 HBAR");
    }

    function test_failed_swap_rolls_back_and_returns_the_hbar() public {
        _activate();
        plan.check();
        _checkAt(4_200_000);
        router.setQuoteOverride(1); // router output far below minOut -> router reverts
        _checkAt(3_900_000);
        assertEq(router.swaps(), 0, "no swap");
        PlanEvaluator.RuleState[] memory rs = plan.ruleStates();
        assertEq(rs[0].executed, 0, "tranche not counted");
        assertTrue(rs[0].active, "still armed: retries next check");
        assertEq(plan.budgetRemainingTinybar(), 1000 * HBAR, "budget restored");
        assertTrue(hts.fromAcct() == address(plan) && hts.toAcct() == TREASURY, "HBAR returned to the treasury");
    }

    function test_stale_oracle_means_no_action() public {
        _activate();
        plan.check();
        vm.warp(plan.nextCheckAt());
        round += 1;
        feed.set(round, int256(3_000_000), block.timestamp - 172_801);
        plan.check();
        assertEq(router.swaps(), 0, "stale price: nothing");
        assertEq(plan.checks(), 2, "the check itself ran and rescheduled");
    }

    function test_pause_is_treasury_only_and_makes_checks_noops() public {
        _activate();
        vm.prank(AGENT);
        (bool ok,) = address(plan).call(abi.encodeWithSelector(RunwayPlan.setPaused.selector, true));
        assertTrue(!ok, "agent cannot pause");
        vm.prank(TREASURY);
        plan.setPaused(true);
        plan.check();
        assertEq(plan.checks(), 0, "paused: no-op");
        vm.prank(TREASURY);
        plan.setPaused(false);
        plan.check();
        assertEq(plan.checks(), 1, "unpaused: runs");
    }

    function test_adaptive_interval_tightens_near_triggers() public {
        _activate();
        plan.check(); // reference $0.050: nearest trigger $0.045 is 10% away
        assertEq(plan.currentIntervalSec(), 3600, "<=10% away: near");
        _checkAt(4_600_000); // 2.2% above $0.045
        assertEq(plan.currentIntervalSec(), 3600, "2.2%: still near");
        _checkAt(4_550_000); // 1.1% above
        assertEq(plan.currentIntervalSec(), 900, "<=2%: close");
        _checkAt(6_000_000); // +31.9% jump is not accepted yet; reference stays
        assertEq(plan.currentIntervalSec(), 900, "unconfirmed jump does not relax the interval");
    }

    function test_low_gas_balance_emits_and_skips_scheduling() public {
        vm.deal(address(plan), 1 * HBAR); // below one 2.6 HBAR check
        _activate();
        plan.check();
        assertEq(plan.checks(), 1, "check ran");
        assertEq(hss.calls(), 0, "could not afford to schedule");
        assertTrue(plan.pendingSchedule() == address(0), "no pending schedule");
        assertEq(plan.checksFunded(), 0, "zero checks funded");
    }

    function test_heartbeat_and_pair_permissions() public {
        vm.prank(address(0xBAD));
        (bool ok,) = address(plan).call(abi.encodeWithSelector(RunwayPlan.heartbeat.selector));
        assertTrue(!ok, "only the agent heartbeats");
        vm.prank(AGENT);
        (ok,) = address(plan).call(abi.encodeWithSelector(RunwayPlan.setPair.selector, address(0x1234)));
        assertTrue(!ok, "pair already set");
    }

    function test_escrow_mode_spends_only_the_escrow() public {
        RunwayPlan e = new RunwayPlan(_params(1), _rules());
        vm.deal(address(this), 200 * HBAR);
        e.fundEscrow{value: 100 * HBAR}();
        vm.deal(address(e), 120 * HBAR); // 100 escrow + 20 gas
        assertEq(e.spendableTinybar(), 100 * HBAR, "escrow");
        assertEq(e.gasBalance(), 20 * HBAR, "gas");
        vm.prank(TREASURY);
        e.activatePlan(HASH);
        e.check();
        vm.warp(e.nextCheckAt());
        _price(4_200_000);
        e.check();
        vm.warp(e.nextCheckAt());
        _price(3_900_000);
        e.check();
        assertEq(router.lastValue(), 10 * HBAR, "10% of the 100 HBAR escrow");
        assertEq(e.escrowTinybar(), 90 * HBAR, "escrow decreased");
        assertEq(hts.calls(), 0, "no allowance pull in escrow mode");
    }

    function test_retire_deletes_the_pending_schedule() public {
        _activate();
        plan.check();
        address pending = plan.pendingSchedule();
        vm.prank(TREASURY);
        plan.retire();
        assertTrue(!plan.active() && hss.deleted() == pending, "retired");
        vm.warp(plan.nextCheckAt());
        plan.check();
        assertEq(plan.checks(), 1, "retired plan does nothing");
    }

    function test_constructor_rejects_bad_rules() public {
        PlanEvaluator.Rule[] memory r = _rules();
        r[1].id = r[0].id;
        (bool ok,) = address(this).call(abi.encodeWithSelector(this.deployWith.selector, r));
        assertTrue(!ok, "duplicate id");
        r = _rules();
        r[0].stopAboveE8 = r[0].triggerBelowE8;
        (ok,) = address(this).call(abi.encodeWithSelector(this.deployWith.selector, r));
        assertTrue(!ok, "stopAbove must exceed trigger");
    }

    function deployWith(PlanEvaluator.Rule[] memory r) external {
        new RunwayPlan(_params(0), r);
    }

    function test_factory_registers_plans_per_treasury() public {
        PlanFactory f = new PlanFactory();
        f.register(plan); // this test contract deployed `plan`
        PlanFactory.Entry[] memory list = f.plansOf(TREASURY);
        assertEq(list.length, 1, "registered");
        assertTrue(list[0].plan == address(plan) && list[0].planHash == HASH && list[0].version == 1, "entry");
        assertTrue(!plan.active(), "registering does not arm");
        (bool ok,) = address(f).call(abi.encodeWithSelector(PlanFactory.register.selector, address(plan)));
        assertTrue(!ok, "once");
        vm.prank(AGENT);
        RunwayPlan other = new RunwayPlan(_params(0), _rules());
        (ok,) = address(f).call(abi.encodeWithSelector(PlanFactory.register.selector, address(other)));
        assertTrue(!ok, "only the plan's deployer registers it");
    }
}
