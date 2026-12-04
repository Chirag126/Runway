// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title PlanEvaluator
/// @notice Solidity twin of packages/core/src/evaluator.ts. Both MUST produce identical results for
/// packages/core/test-vectors/evaluator.json (test/PlanEvaluatorVectors.t.sol). Pure, memory-only.
///
/// Per rule, in plan order (latch state updated for all rules):
///   DONE -> HEARTBEAT_FRESH (FALLBACK and now-lastHeartbeat <= timeout) -> latch (arm at <= trigger,
///   disarm + clear snapshot at >= stopAbove) -> snapshot trancheTinybar = balance*bps/1e4 while 0 ->
///   INTERVAL -> BUDGET_EMPTY -> CAP_REACHED -> amount = min(snapshot, maxPer, leftToday, budget, balance),
///   NO_BALANCE if 0 -> candidate.
/// Then the candidate with the deepest trigger executes (ties: plan order); others SKIPPED_ONE_PER_CHECK.
/// ORACLE_INVALID and PAUSED return before any rule with the state untouched.
library PlanEvaluator {
    uint8 internal constant MODE_ALWAYS = 0;
    uint8 internal constant MODE_FALLBACK = 1;

    // Reason codes, same order as the TS ReasonCode union is documented in the vectors test.
    uint8 internal constant ORACLE_INVALID = 0;
    uint8 internal constant PAUSED = 1;
    uint8 internal constant DONE = 2;
    uint8 internal constant HEARTBEAT_FRESH = 3;
    uint8 internal constant NOT_TRIGGERED = 4;
    uint8 internal constant STOPPED_ABOVE = 5;
    uint8 internal constant INTERVAL = 6;
    uint8 internal constant BUDGET_EMPTY = 7;
    uint8 internal constant CAP_REACHED = 8;
    uint8 internal constant NO_BALANCE = 9;
    uint8 internal constant SKIPPED_ONE_PER_CHECK = 10;
    uint8 internal constant EXECUTE = 11;
    uint8 internal constant UNSET = 255;

    uint256 internal constant BPS = 10_000;
    uint256 internal constant DAY = 86_400;

    struct Rule {
        bytes32 id;
        uint8 mode;
        uint256 triggerBelowE8;
        uint256 stopAboveE8;
        uint16 trancheBps;
        uint16 tranches;
        uint32 intervalSec;
    }

    struct Limits {
        uint256 maxPerExecutionTinybar;
        uint256 dailyCapTinybar;
        uint16 maxSlippageBps;
    }

    struct RuleState {
        uint16 executed;
        uint256 lastExecAt;
        bool active;
        uint256 trancheTinybar;
    }

    struct State {
        bool paused;
        uint256 budgetRemainingTinybar;
        uint256 dailySpentTinybar;
        uint256 spentDay;
        RuleState[] rules;
    }

    struct Input {
        uint256 now_;
        bool priceValid;
        uint256 priceE8;
        uint256 lastHeartbeat;
        uint256 balanceTinybar;
    }

    struct Result {
        bool hasAction;
        uint256 ruleIndex;
        uint16 tranche;
        uint256 amountTinybar;
        uint256 minOutUsd6;
        uint8[] codes;
    }

    function minOutUsd6(uint256 amountTinybar, uint256 priceE8, uint16 maxSlippageBps) internal pure returns (uint256) {
        return (amountTinybar * priceE8 * (BPS - maxSlippageBps)) / (1e10 * BPS);
    }

    function _min(uint256 a, uint256 b) private pure returns (uint256) {
        return a < b ? a : b;
    }

    /// Per-check values shared by the rule loop (kept in memory to stay clear of stack-too-deep).
    struct Ctx {
        bool stale;
        uint256 day;
        uint256 spent;
        uint256 budget;
        uint256 leftToday;
        bool any;
        uint256 best;
        uint256 bestAmount;
    }

    /// Evaluates one check. Mutates `s` in place (it is a memory copy owned by the caller).
    function evaluate(Rule[] memory rules, Limits memory limits, uint32 heartbeatTimeoutSec, State memory s, Input memory inp)
        internal
        pure
        returns (Result memory res)
    {
        require(s.rules.length == rules.length, "state/rules length");
        res.codes = new uint8[](rules.length);

        if (!inp.priceValid) {
            for (uint256 i = 0; i < rules.length; i++) res.codes[i] = ORACLE_INVALID;
            return res;
        }
        if (s.paused) {
            for (uint256 i = 0; i < rules.length; i++) res.codes[i] = PAUSED;
            return res;
        }

        Ctx memory c;
        c.stale = inp.now_ > inp.lastHeartbeat && inp.now_ - inp.lastHeartbeat > heartbeatTimeoutSec;
        c.day = inp.now_ / DAY;
        c.spent = s.spentDay == c.day ? s.dailySpentTinybar : 0;
        c.budget = s.budgetRemainingTinybar;
        c.leftToday = limits.dailyCapTinybar > c.spent ? limits.dailyCapTinybar - c.spent : 0;

        for (uint256 i = 0; i < rules.length; i++) {
            (uint8 code, uint256 amount) = _evalRule(rules[i], s.rules[i], limits, inp, c);
            res.codes[i] = code;
            if (code != SKIPPED_ONE_PER_CHECK) continue;
            // deepest trigger wins; ties keep plan order
            if (!c.any || rules[i].triggerBelowE8 < rules[c.best].triggerBelowE8) {
                c.best = i;
                c.bestAmount = amount;
            }
            c.any = true;
        }

        if (c.any) {
            res.codes[c.best] = EXECUTE;
            RuleState memory rs = s.rules[c.best];
            rs.executed += 1;
            rs.lastExecAt = inp.now_;
            c.spent += c.bestAmount;
            c.budget -= c.bestAmount;
            res.hasAction = true;
            res.ruleIndex = c.best;
            res.tranche = rs.executed;
            res.amountTinybar = c.bestAmount;
            res.minOutUsd6 = minOutUsd6(c.bestAmount, inp.priceE8, limits.maxSlippageBps);
        }

        s.spentDay = c.day;
        s.dailySpentTinybar = c.spent;
        s.budgetRemainingTinybar = c.budget;
    }

    /// One rule, in the agreed order. Mutates `rs` (latch + tranche snapshot). Returns
    /// SKIPPED_ONE_PER_CHECK with the amount for a candidate; the caller picks the deepest.
    function _evalRule(Rule memory r, RuleState memory rs, Limits memory limits, Input memory inp, Ctx memory c)
        private
        pure
        returns (uint8, uint256)
    {
        if (rs.executed >= r.tranches) return (DONE, 0);
        if (r.mode == MODE_FALLBACK && !c.stale) return (HEARTBEAT_FRESH, 0);
        if (rs.active) {
            if (inp.priceE8 >= r.stopAboveE8) {
                rs.active = false;
                rs.trancheTinybar = 0;
                return (STOPPED_ABOVE, 0);
            }
        } else if (inp.priceE8 <= r.triggerBelowE8) {
            rs.active = true;
        } else {
            return (NOT_TRIGGERED, 0);
        }
        if (rs.trancheTinybar == 0) rs.trancheTinybar = (inp.balanceTinybar * r.trancheBps) / BPS;

        if (rs.executed > 0 && inp.now_ - rs.lastExecAt < r.intervalSec) return (INTERVAL, 0);
        if (c.budget == 0) return (BUDGET_EMPTY, 0);
        if (c.leftToday == 0) return (CAP_REACHED, 0);
        uint256 amount = _min(_min(rs.trancheTinybar, limits.maxPerExecutionTinybar), _min(c.leftToday, c.budget));
        amount = _min(amount, inp.balanceTinybar);
        if (amount == 0) return (NO_BALANCE, 0);
        return (SKIPPED_ONE_PER_CHECK, amount);
    }
}
