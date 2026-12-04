// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./utils/Vm.sol";
import {PlanEvaluator} from "../src/plan/PlanEvaluator.sol";

/// Runs packages/core/test-vectors/evaluator.json through the Solidity evaluator. The same file is the
/// TypeScript evaluator's test, so TS (stress tester, agent) and Solidity (RunwayPlan) cannot diverge.
contract PlanEvaluatorVectorsTest is TestBase {
    string internal json;

    function setUp() public {
        json = vm.readFile("../packages/core/test-vectors/evaluator.json");
    }

    function _codeName(uint8 c) internal pure returns (string memory) {
        if (c == PlanEvaluator.ORACLE_INVALID) return "ORACLE_INVALID";
        if (c == PlanEvaluator.PAUSED) return "PAUSED";
        if (c == PlanEvaluator.DONE) return "DONE";
        if (c == PlanEvaluator.HEARTBEAT_FRESH) return "HEARTBEAT_FRESH";
        if (c == PlanEvaluator.NOT_TRIGGERED) return "NOT_TRIGGERED";
        if (c == PlanEvaluator.STOPPED_ABOVE) return "STOPPED_ABOVE";
        if (c == PlanEvaluator.INTERVAL) return "INTERVAL";
        if (c == PlanEvaluator.BUDGET_EMPTY) return "BUDGET_EMPTY";
        if (c == PlanEvaluator.CAP_REACHED) return "CAP_REACHED";
        if (c == PlanEvaluator.NO_BALANCE) return "NO_BALANCE";
        if (c == PlanEvaluator.SKIPPED_ONE_PER_CHECK) return "SKIPPED_ONE_PER_CHECK";
        if (c == PlanEvaluator.EXECUTE) return "EXECUTE";
        revert("unset reason code");
    }

    function _toBytes32(string memory s) internal pure returns (bytes32 out) {
        bytes memory b = bytes(s);
        require(b.length <= 32, "id too long");
        assembly {
            out := mload(add(b, 32))
        }
        // clear bytes past the string length
        if (b.length < 32) out &= bytes32(type(uint256).max << (8 * (32 - b.length)));
    }

    function _plan(string memory name)
        internal
        view
        returns (PlanEvaluator.Rule[] memory rules, PlanEvaluator.Limits memory limits, uint32 hb, string[] memory ids)
    {
        string memory p = string.concat(".plans.", name);
        hb = uint32(vm.parseJsonUint(json, string.concat(p, ".heartbeatTimeoutSec")));
        limits.maxPerExecutionTinybar = vm.parseJsonUint(json, string.concat(p, ".limits.maxPerExecutionTinybar"));
        limits.dailyCapTinybar = vm.parseJsonUint(json, string.concat(p, ".limits.dailyCapTinybar"));
        limits.maxSlippageBps = uint16(vm.parseJsonUint(json, string.concat(p, ".limits.maxSlippageBps")));
        uint256 n;
        while (vm.keyExistsJson(json, string.concat(p, ".rules[", str(n), "].id"))) n++;
        rules = new PlanEvaluator.Rule[](n);
        ids = new string[](n);
        for (uint256 k = 0; k < n; k++) {
            string memory r = string.concat(p, ".rules[", str(k), "]");
            ids[k] = vm.parseJsonString(json, string.concat(r, ".id"));
            rules[k].id = _toBytes32(ids[k]);
            string memory mode = vm.parseJsonString(json, string.concat(r, ".mode"));
            rules[k].mode = keccak256(bytes(mode)) == keccak256("FALLBACK") ? PlanEvaluator.MODE_FALLBACK : PlanEvaluator.MODE_ALWAYS;
            rules[k].triggerBelowE8 = vm.parseJsonUint(json, string.concat(r, ".triggerBelowE8"));
            rules[k].stopAboveE8 = vm.parseJsonUint(json, string.concat(r, ".stopAboveE8"));
            rules[k].trancheBps = uint16(vm.parseJsonUint(json, string.concat(r, ".trancheBps")));
            rules[k].tranches = uint16(vm.parseJsonUint(json, string.concat(r, ".tranches")));
            rules[k].intervalSec = uint32(vm.parseJsonUint(json, string.concat(r, ".intervalSec")));
        }
    }

    function _state(string memory s, uint256 n) internal view returns (PlanEvaluator.State memory st) {
        st.paused = vm.parseJsonBool(json, string.concat(s, ".paused"));
        st.budgetRemainingTinybar = vm.parseJsonUint(json, string.concat(s, ".budgetRemainingTinybar"));
        st.dailySpentTinybar = vm.parseJsonUint(json, string.concat(s, ".dailySpentTinybar"));
        st.spentDay = vm.parseJsonUint(json, string.concat(s, ".spentDay"));
        st.rules = new PlanEvaluator.RuleState[](n);
        for (uint256 k = 0; k < n; k++) {
            string memory r = string.concat(s, ".rules[", str(k), "]");
            st.rules[k].executed = uint16(vm.parseJsonUint(json, string.concat(r, ".executed")));
            st.rules[k].lastExecAt = vm.parseJsonUint(json, string.concat(r, ".lastExecAt"));
            st.rules[k].active = vm.parseJsonBool(json, string.concat(r, ".active"));
            st.rules[k].trancheTinybar = vm.parseJsonUint(json, string.concat(r, ".trancheTinybar"));
        }
    }

    function _input(string memory c) internal view returns (PlanEvaluator.Input memory inp) {
        inp.now_ = vm.parseJsonUint(json, string.concat(c, ".input.now"));
        inp.priceValid = vm.parseJsonBool(json, string.concat(c, ".input.price.valid"));
        inp.priceE8 = vm.parseJsonUint(json, string.concat(c, ".input.price.e8"));
        inp.lastHeartbeat = vm.parseJsonUint(json, string.concat(c, ".input.lastHeartbeat"));
        inp.balanceTinybar = vm.parseJsonUint(json, string.concat(c, ".input.balanceTinybar"));
    }

    function _runCase(uint256 i) internal view {
        string memory c = string.concat(".cases[", str(i), "]");
        string memory name = vm.parseJsonString(json, string.concat(c, ".name"));
        (PlanEvaluator.Rule[] memory rules, PlanEvaluator.Limits memory limits, uint32 hb, string[] memory ids) =
            _plan(vm.parseJsonString(json, string.concat(c, ".plan")));
        PlanEvaluator.State memory st = _state(string.concat(c, ".state"), rules.length);
        PlanEvaluator.Result memory res = PlanEvaluator.evaluate(rules, limits, hb, st, _input(c));
        _checkAction(c, name, ids, res);
        _checkReasons(c, name, ids, res.codes);
        _checkState(c, name, st);
    }

    function _checkAction(string memory c, string memory name, string[] memory ids, PlanEvaluator.Result memory res)
        internal
        view
    {
        if (!vm.keyExistsJson(json, string.concat(c, ".expect.action.rule"))) {
            assertTrue(!res.hasAction, string.concat(name, ": expected no action"));
            return;
        }
        assertTrue(res.hasAction, string.concat(name, ": expected an action"));
        string memory a = string.concat(c, ".expect.action");
        assertEqStr(ids[res.ruleIndex], vm.parseJsonString(json, string.concat(a, ".rule")), string.concat(name, ": rule"));
        assertEq(res.tranche, vm.parseJsonUint(json, string.concat(a, ".tranche")), string.concat(name, ": tranche"));
        assertEq(res.amountTinybar, vm.parseJsonUint(json, string.concat(a, ".amountTinybar")), string.concat(name, ": amount"));
        assertEq(res.minOutUsd6, vm.parseJsonUint(json, string.concat(a, ".minOutUsd6")), string.concat(name, ": minOut"));
    }

    /// Reason codes, in plan order.
    function _checkReasons(string memory c, string memory name, string[] memory ids, uint8[] memory codes) internal view {
        for (uint256 k = 0; k < ids.length; k++) {
            string memory e = string.concat(c, ".expect.reasons[", str(k), "]");
            assertEqStr(ids[k], vm.parseJsonString(json, string.concat(e, ".rule")), string.concat(name, ": reason rule"));
            assertEqStr(_codeName(codes[k]), vm.parseJsonString(json, string.concat(e, ".code")), string.concat(name, ": code"));
        }
    }

    function _checkState(string memory c, string memory name, PlanEvaluator.State memory st) internal view {
        PlanEvaluator.State memory want = _state(string.concat(c, ".expect.state"), st.rules.length);
        assertTrue(st.paused == want.paused, string.concat(name, ": paused"));
        assertEq(st.budgetRemainingTinybar, want.budgetRemainingTinybar, string.concat(name, ": budget"));
        assertEq(st.dailySpentTinybar, want.dailySpentTinybar, string.concat(name, ": dailySpent"));
        assertEq(st.spentDay, want.spentDay, string.concat(name, ": spentDay"));
        for (uint256 k = 0; k < st.rules.length; k++) {
            assertEq(st.rules[k].executed, want.rules[k].executed, string.concat(name, ": executed"));
            assertEq(st.rules[k].lastExecAt, want.rules[k].lastExecAt, string.concat(name, ": lastExecAt"));
            assertTrue(st.rules[k].active == want.rules[k].active, string.concat(name, ": active"));
            assertEq(st.rules[k].trancheTinybar, want.rules[k].trancheTinybar, string.concat(name, ": tranche snapshot"));
        }
    }

    function test_all_shared_vectors_match_typescript() public view {
        uint256 i;
        while (vm.keyExistsJson(json, string.concat(".cases[", str(i), "].name"))) {
            _runCase(i);
            i++;
        }
        assertTrue(i >= 20, "expected at least 20 shared vectors");
    }
}
