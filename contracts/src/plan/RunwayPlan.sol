// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IChainlinkFeed} from "../interfaces/IChainlinkFeed.sol";
import {IUniswapV2Pair} from "../interfaces/IUniswapV2Pair.sol";
import {IHederaScheduleService, HederaResponse} from "../interfaces/IHederaScheduleService.sol";
import {IHederaTokenService} from "../interfaces/IHederaTokenService.sol";
import {ISaucerSwapV1Router} from "../interfaces/ISaucerSwapV1Router.sol";
import {OracleGuardLib} from "../guards/OracleGuardLib.sol";
import {PlanEvaluator} from "./PlanEvaluator.sol";

/// @title RunwayPlan
/// @notice A board-approved crisis plan that runs on Hedera without Runway. It schedules its own checks
/// through HIP-1215; each check reads a guarded HBAR/USD price, evaluates the plan's rules (identical to
/// packages/core's evaluator), and sells HBAR for USDC on SaucerSwap with the output paid to the treasury.
///  - Only the treasury (2-of-3 board key) can activate it, with the exact plan hash approved in ENS.
///  - ALWAYS rules run in every crash; FALLBACK rules only once the agent's heartbeat is older than the
///    policy's heartbeat-timeout.
///  - check() is public: anyone can restart a broken schedule chain, but a check never runs early or twice.
///  - Funding: ALLOWANCE (spend the treasury's HBAR allowance directly; proven on testnet) or ESCROW
///    (board deposits the crisis budget here). The contract's own remaining HBAR pays for its checks.
/// UNAUDITED.
contract RunwayPlan {
    IHederaScheduleService internal constant HSS = IHederaScheduleService(HederaResponse.SCHEDULE_SERVICE);
    address internal constant HTS = address(0x167);
    int64 internal constant SUCCESS = 22;
    /// block.timestamp in a scheduled execution was observed 1-2 s before the scheduled second.
    uint256 public constant TIMING_TOLERANCE = 5;
    uint8 public constant FUNDING_ALLOWANCE = 0;
    uint8 public constant FUNDING_ESCROW = 1;

    struct OracleParams {
        IChainlinkFeed feed;
        uint32 maxAgeSec;
        uint16 maxMoveBps;
        uint8 recoveryReads;
        uint16 dexBandBps;
    }

    struct Params {
        bytes32 planHash;
        uint32 version;
        address treasury;
        address agent;
        uint8 fundingMode;
        uint256 budgetTinybar;
        uint32 heartbeatTimeoutSec;
        PlanEvaluator.Limits limits;
        OracleParams oracle;
        ISaucerSwapV1Router router;
        address whbar;
        address usdc;
        IUniswapV2Pair pair; // may be zero until the pool exists; checks then return NO_DEX (no action)
        uint32[4] intervalsSec; // [calm, near (<=10% above a trigger), close (<=2%), armed]
        uint32 checkGasLimit;
        uint256 estCheckCostTinybar;
        uint32 lowBalanceChecks;
    }

    // ---- immutable configuration ----
    address public immutable deployer;
    bytes32 public immutable planHash;
    uint32 public immutable version;
    address public immutable treasury;
    address public immutable agent;
    uint8 public immutable fundingMode;
    uint256 public immutable budgetTinybar;
    uint32 public immutable heartbeatTimeoutSec;
    ISaucerSwapV1Router public immutable router;
    address public immutable whbar;
    address public immutable usdc;
    uint32 public immutable checkGasLimit;
    uint256 public immutable estCheckCostTinybar;
    uint32 public immutable lowBalanceChecks;

    PlanEvaluator.Limits internal _limits;
    uint32[4] internal _intervals;
    PlanEvaluator.Rule[] internal _rules;

    // ---- state ----
    PlanEvaluator.RuleState[] internal _ruleStates;
    uint256 public budgetRemainingTinybar;
    uint256 public dailySpentTinybar;
    uint256 public spentDay;
    bool public activated;
    bool public active;
    bool public paused;
    uint256 public lastHeartbeat;
    uint256 public nextCheckAt;
    address public pendingSchedule;
    uint256 public checks;
    uint256 public escrowTinybar;
    OracleGuardLib.Config internal _oracle;
    OracleGuardLib.State internal _oracleState;

    // ---- events ----
    event Deployed(
        bytes32 indexed planHash,
        uint32 version,
        address indexed treasury,
        address agent,
        uint8 fundingMode,
        uint256 budgetTinybar,
        uint32 heartbeatTimeoutSec,
        uint256 ruleCount
    );
    event PlanActivated(bytes32 planHash, uint256 timestamp);
    event Heartbeat(uint256 timestamp);
    event CheckScheduled(uint256 indexed checkNo, uint256 expirySecond, uint256 intervalSec, address scheduleAddress);
    event ScheduleFailed(uint256 indexed checkNo, int64 responseCode, string why);
    event LowBalance(uint256 gasBalanceTinybar, uint256 checksFunded);
    event CheckRan(
        uint256 indexed checkNo,
        bool priceValid,
        OracleGuardLib.Reason oracleReason,
        uint256 priceE8,
        uint256 dexPriceE8,
        uint8[] ruleCodes
    );
    event Executed(uint256 indexed checkNo, bytes32 indexed ruleId, uint16 tranche, uint256 amountInTinybar, uint256 amountOutUsd6, uint256 minOutUsd6);
    event SwapFailed(uint256 indexed checkNo, bytes32 indexed ruleId, string stage, int64 responseCode, bytes reason);
    event PausedSet(bool paused);
    event Retired(uint256 timestamp);
    event PairSet(address pair);
    event EscrowFunded(uint256 amountTinybar, uint256 escrowTinybar);
    event Withdrawn(uint256 amountTinybar);

    // ---- errors ----
    error NotTreasury();
    error NotAgent();
    error WrongPlanHash(bytes32 expected, bytes32 actual);
    error AlreadyActivated();
    error BadConfig(string what);
    error PairAlreadySet();

    modifier onlyTreasury() {
        if (msg.sender != treasury) revert NotTreasury();
        _;
    }

    constructor(Params memory p, PlanEvaluator.Rule[] memory rules_) {
        if (p.planHash == bytes32(0)) revert BadConfig("planHash");
        if (p.treasury == address(0) || p.agent == address(0)) revert BadConfig("roles");
        if (address(p.router) == address(0) || p.whbar == address(0) || p.usdc == address(0)) revert BadConfig("dex");
        if (p.fundingMode > FUNDING_ESCROW) revert BadConfig("fundingMode");
        if (p.budgetTinybar == 0 || p.heartbeatTimeoutSec == 0) revert BadConfig("budget/heartbeat");
        if (p.limits.maxPerExecutionTinybar == 0 || p.limits.dailyCapTinybar == 0 || p.limits.maxSlippageBps >= 10_000) {
            revert BadConfig("limits");
        }
        if (
            p.intervalsSec[3] < 30 || p.intervalsSec[2] < p.intervalsSec[3] || p.intervalsSec[1] < p.intervalsSec[2]
                || p.intervalsSec[0] < p.intervalsSec[1]
        ) revert BadConfig("intervals");
        if (p.checkGasLimit < 2_000_000 || p.checkGasLimit > 15_000_000 || p.estCheckCostTinybar == 0) revert BadConfig("gas");
        if (address(p.oracle.feed) == address(0) || p.oracle.maxAgeSec == 0 || p.oracle.recoveryReads == 0) revert BadConfig("oracle");
        if (p.oracle.maxMoveBps == 0 || p.oracle.maxMoveBps >= 10_000 || p.oracle.dexBandBps == 0 || p.oracle.dexBandBps >= 10_000) {
            revert BadConfig("oracle bps");
        }
        if (rules_.length == 0 || rules_.length > 16) revert BadConfig("rules");

        deployer = msg.sender;
        planHash = p.planHash;
        version = p.version;
        treasury = p.treasury;
        agent = p.agent;
        fundingMode = p.fundingMode;
        budgetTinybar = p.budgetTinybar;
        heartbeatTimeoutSec = p.heartbeatTimeoutSec;
        router = p.router;
        whbar = p.whbar;
        usdc = p.usdc;
        checkGasLimit = p.checkGasLimit;
        estCheckCostTinybar = p.estCheckCostTinybar;
        lowBalanceChecks = p.lowBalanceChecks;
        _limits = p.limits;
        _intervals = p.intervalsSec;
        budgetRemainingTinybar = p.budgetTinybar;

        for (uint256 i = 0; i < rules_.length; i++) {
            PlanEvaluator.Rule memory r = rules_[i];
            if (r.mode > PlanEvaluator.MODE_FALLBACK || r.stopAboveE8 <= r.triggerBelowE8 || r.triggerBelowE8 == 0) {
                revert BadConfig("rule");
            }
            if (r.trancheBps == 0 || r.trancheBps > 10_000 || r.tranches == 0) revert BadConfig("rule size");
            for (uint256 j = 0; j < i; j++) {
                if (rules_[j].id == r.id) revert BadConfig("duplicate rule id");
            }
            _rules.push(r);
            _ruleStates.push();
        }

        _oracle.feed = p.oracle.feed;
        _oracle.feedDecimals = p.oracle.feed.decimals();
        _oracle.maxAgeSec = p.oracle.maxAgeSec;
        _oracle.maxMoveBps = p.oracle.maxMoveBps;
        _oracle.recoveryReads = p.oracle.recoveryReads;
        _oracle.dexBandBps = p.oracle.dexBandBps;
        _oracle.pair = p.pair;
        _oracle.whbar = p.whbar;
        emit Deployed(p.planHash, p.version, p.treasury, p.agent, p.fundingMode, p.budgetTinybar, p.heartbeatTimeoutSec, rules_.length);
    }

    /// Gas top-ups (EVM-style sends). Native HBAR transfers also land here without running code.
    receive() external payable {}

    // =============================================================================================
    // Board (treasury) actions
    // =============================================================================================

    /// Arms the plan. Only the treasury account (2-of-3 board key, via a board-signed transaction) can do
    /// this, and only with the exact hash approved in ENS. The first check() can then be sent by anyone.
    function activatePlan(bytes32 expectedHash) external onlyTreasury {
        if (activated) revert AlreadyActivated();
        if (expectedHash != planHash) revert WrongPlanHash(expectedHash, planHash);
        activated = true;
        active = true;
        lastHeartbeat = block.timestamp;
        nextCheckAt = block.timestamp;
        emit PlanActivated(planHash, block.timestamp);
    }

    function setPaused(bool p) external onlyTreasury {
        paused = p;
        if (!p) nextCheckAt = block.timestamp; // anyone may restart the chain immediately
        emit PausedSet(p);
    }

    /// Permanently stops this plan (e.g. replaced by a new version) and deletes the pending schedule.
    function retire() external onlyTreasury {
        active = false;
        if (pendingSchedule != address(0)) {
            try HSS.deleteSchedule(pendingSchedule) {} catch {}
            pendingSchedule = address(0);
        }
        emit Retired(block.timestamp);
    }

    /// Returns HBAR (gas money or escrow) to the treasury.
    function withdraw(uint256 amountTinybar) external onlyTreasury {
        if (fundingMode == FUNDING_ESCROW) {
            uint256 gasBal = gasBalance();
            if (amountTinybar > gasBal) escrowTinybar -= (amountTinybar - gasBal);
        }
        (bool ok,) = payable(treasury).call{value: amountTinybar}("");
        require(ok, "withdraw failed");
        emit Withdrawn(amountTinybar);
    }

    /// ESCROW mode: deposit crisis budget (anyone may fund; only the treasury can withdraw).
    function fundEscrow() external payable {
        if (fundingMode != FUNDING_ESCROW) revert BadConfig("not escrow mode");
        escrowTinybar += msg.value;
        emit EscrowFunded(msg.value, escrowTinybar);
    }

    /// The SaucerSwap pair can be set once: by the deployer or agent before activation, or by the treasury.
    function setPair(IUniswapV2Pair p) external {
        bool allowed = msg.sender == treasury || ((msg.sender == agent || msg.sender == deployer) && !activated);
        if (!allowed) revert NotTreasury();
        if (address(_oracle.pair) != address(0)) revert PairAlreadySet();
        if (address(p) == address(0)) revert BadConfig("pair");
        _oracle.pair = p;
        emit PairSet(address(p));
    }

    // =============================================================================================
    // Agent
    // =============================================================================================

    /// "Runway is alive and acting within policy." While fresh, FALLBACK rules stay off.
    function heartbeat() external {
        if (msg.sender != agent) revert NotAgent();
        lastHeartbeat = block.timestamp;
        emit Heartbeat(block.timestamp);
    }

    // =============================================================================================
    // The check (scheduled by itself through HIP-1215; callable by anyone, never early or twice)
    // =============================================================================================

    function check() external {
        if (!active || paused) return; // no-op
        if (block.timestamp + TIMING_TOLERANCE < nextCheckAt) return; // early or double: no-op
        uint256 checkNo = ++checks;

        // (1) schedule the next check FIRST
        _scheduleNext(checkNo);

        // (2)-(5) price, rules, action, events
        _runCheck(checkNo);
    }

    // =============================================================================================
    // Views
    // =============================================================================================

    /// HBAR the plan may sell now: the treasury's HBAR balance (ALLOWANCE) or the escrow (ESCROW).
    function spendableTinybar() public view returns (uint256) {
        if (fundingMode == FUNDING_ALLOWANCE) return treasury.balance;
        uint256 bal = address(this).balance;
        return escrowTinybar < bal ? escrowTinybar : bal;
    }

    /// HBAR available to pay for scheduled checks.
    function gasBalance() public view returns (uint256) {
        uint256 bal = address(this).balance;
        if (fundingMode == FUNDING_ALLOWANCE) return bal;
        return bal > escrowTinybar ? bal - escrowTinybar : 0;
    }

    function checksFunded() external view returns (uint256) {
        return gasBalance() / estCheckCostTinybar;
    }

    function rules() external view returns (PlanEvaluator.Rule[] memory) {
        return _rules;
    }

    function ruleStates() external view returns (PlanEvaluator.RuleState[] memory) {
        return _ruleStates;
    }

    function limits() external view returns (PlanEvaluator.Limits memory) {
        return _limits;
    }

    function intervals() external view returns (uint32[4] memory) {
        return _intervals;
    }

    function oracleConfig() external view returns (OracleGuardLib.Config memory) {
        return _oracle;
    }

    function oracleState() external view returns (OracleGuardLib.State memory) {
        return _oracleState;
    }

    /// Interval the next check would use, from the last accepted price and the rules.
    function currentIntervalSec() public view returns (uint256) {
        uint256 p = _oracleState.lastPriceE8;
        if (p == 0) return _intervals[2];
        uint256 minGapBps = type(uint256).max;
        for (uint256 i = 0; i < _rules.length; i++) {
            PlanEvaluator.Rule storage r = _rules[i];
            if (_ruleStates[i].executed >= r.tranches) continue;
            if (_ruleStates[i].active) return _intervals[3];
            uint256 gap = p > r.triggerBelowE8 ? ((p - r.triggerBelowE8) * 10_000) / p : 0;
            if (gap < minGapBps) minGapBps = gap;
        }
        if (minGapBps == 0) return _intervals[3];
        if (minGapBps <= 200) return _intervals[2];
        if (minGapBps <= 1000) return _intervals[1];
        return _intervals[0];
    }

    // =============================================================================================
    // Internals
    // =============================================================================================

    function _runCheck(uint256 checkNo) internal {
        // (2) guarded price
        OracleGuardLib.Reading memory reading = OracleGuardLib.read(_oracle);
        (bool valid, OracleGuardLib.Reason reason) = OracleGuardLib.accept(_oracle, _oracleState, reading);

        // (3) evaluate the rules (same algorithm and shared vectors as packages/core)
        PlanEvaluator.State memory s = _loadState();
        PlanEvaluator.Result memory res =
            PlanEvaluator.evaluate(_rulesMemory(), _limits, heartbeatTimeoutSec, s, _input(valid, reading.priceE8));

        // (4) act, isolated by try/catch; a failed swap rolls back the tranche/budget accounting
        if (res.hasAction) _act(checkNo, res, s);
        _storeState(s);

        // (5) emit
        emit CheckRan(checkNo, valid, reason, reading.priceE8, reading.dexPriceE8, res.codes);
    }

    function _input(bool valid, uint256 priceE8) internal view returns (PlanEvaluator.Input memory inp) {
        inp.now_ = block.timestamp;
        inp.priceValid = valid;
        inp.priceE8 = valid ? priceE8 : 0;
        inp.lastHeartbeat = lastHeartbeat;
        inp.balanceTinybar = spendableTinybar();
    }

    function _scheduleNext(uint256 checkNo) internal {
        uint256 interval = currentIntervalSec();
        uint256 desired = block.timestamp + interval;
        nextCheckAt = desired;
        pendingSchedule = address(0);

        uint256 gasBal = gasBalance();
        uint256 funded = gasBal / estCheckCostTinybar;
        if (funded < lowBalanceChecks) emit LowBalance(gasBal, funded);
        if (funded == 0) {
            emit ScheduleFailed(checkNo, 0, "gas balance below one check");
            return;
        }
        (bool found, uint256 expiry) = _findCapacity(desired);
        if (!found) {
            emit ScheduleFailed(checkNo, 0, "no schedule capacity");
            return;
        }
        try HSS.scheduleCall(address(this), expiry, checkGasLimit, 0, abi.encodeWithSelector(this.check.selector)) returns (
            int64 rc, address sched
        ) {
            if (rc != SUCCESS || sched == address(0)) {
                emit ScheduleFailed(checkNo, rc, "scheduleCall rejected");
                return;
            }
            nextCheckAt = expiry;
            pendingSchedule = sched;
            emit CheckScheduled(checkNo, expiry, interval, sched);
        } catch {
            emit ScheduleFailed(checkNo, 0, "scheduleCall reverted");
        }
    }

    function _findCapacity(uint256 desired) internal view returns (bool, uint256) {
        if (_hasCapacity(desired)) return (true, desired);
        for (uint256 i = 0; i < 7; i++) {
            uint256 candidate = desired + (uint256(1) << i);
            if (_hasCapacity(candidate)) return (true, candidate);
        }
        return (false, 0);
    }

    function _hasCapacity(uint256 second) internal view returns (bool) {
        try HSS.hasScheduleCapacity(second, checkGasLimit) returns (bool ok) {
            return ok;
        } catch {
            return false;
        }
    }

    function _act(uint256 checkNo, PlanEvaluator.Result memory res, PlanEvaluator.State memory s) internal {
        bytes32 ruleId = _rules[res.ruleIndex].id;
        (bool ok, uint256 out) = _swap(checkNo, ruleId, res.amountTinybar, res.minOutUsd6);
        if (ok) {
            emit Executed(checkNo, ruleId, res.tranche, res.amountTinybar, out, res.minOutUsd6);
            return;
        }
        // roll back the execution accounting (latch and snapshot stay as evaluated)
        PlanEvaluator.RuleState memory rs = s.rules[res.ruleIndex];
        rs.executed -= 1;
        rs.lastExecAt = _ruleStates[res.ruleIndex].lastExecAt;
        s.dailySpentTinybar -= res.amountTinybar;
        s.budgetRemainingTinybar += res.amountTinybar;
    }

    function _swap(uint256 checkNo, bytes32 ruleId, uint256 amount, uint256 minOut) internal returns (bool, uint256) {
        if (fundingMode == FUNDING_ALLOWANCE) {
            int64 rc = _hbarTransfer(treasury, address(this), amount, true);
            if (rc != SUCCESS) {
                emit SwapFailed(checkNo, ruleId, "allowance pull", rc, "");
                return (false, 0);
            }
        }
        address[] memory path = new address[](2);
        path[0] = whbar;
        path[1] = usdc;
        try router.swapExactETHForTokens{value: amount}(minOut, path, treasury, block.timestamp + 300) returns (
            uint256[] memory amounts
        ) {
            if (fundingMode == FUNDING_ESCROW) escrowTinybar -= amount;
            return (true, amounts[amounts.length - 1]);
        } catch (bytes memory reason) {
            if (fundingMode == FUNDING_ALLOWANCE) _hbarTransfer(address(this), treasury, amount, false); // give it back
            emit SwapFailed(checkNo, ruleId, "swap", 0, reason);
            return (false, 0);
        }
    }

    function _hbarTransfer(address from, address to, uint256 amount, bool approval) internal returns (int64) {
        IHederaTokenService.AccountAmount[] memory t = new IHederaTokenService.AccountAmount[](2);
        t[0] = IHederaTokenService.AccountAmount({accountID: from, amount: -int64(uint64(amount)), isApproval: approval});
        t[1] = IHederaTokenService.AccountAmount({accountID: to, amount: int64(uint64(amount)), isApproval: false});
        IHederaTokenService.TransferList memory list = IHederaTokenService.TransferList({transfers: t});
        IHederaTokenService.TokenTransferList[] memory none = new IHederaTokenService.TokenTransferList[](0);
        (bool ok, bytes memory ret) = HTS.call(abi.encodeWithSelector(IHederaTokenService.cryptoTransfer.selector, list, none));
        if (!ok || ret.length < 32) return int64(21);
        return abi.decode(ret, (int64));
    }

    function _rulesMemory() internal view returns (PlanEvaluator.Rule[] memory out) {
        out = _rules;
    }

    function _loadState() internal view returns (PlanEvaluator.State memory s) {
        s.paused = paused;
        s.budgetRemainingTinybar = budgetRemainingTinybar;
        s.dailySpentTinybar = dailySpentTinybar;
        s.spentDay = spentDay;
        s.rules = _ruleStates;
    }

    function _storeState(PlanEvaluator.State memory s) internal {
        budgetRemainingTinybar = s.budgetRemainingTinybar;
        dailySpentTinybar = s.dailySpentTinybar;
        spentDay = s.spentDay;
        for (uint256 i = 0; i < s.rules.length; i++) {
            _ruleStates[i] = s.rules[i];
        }
    }
}
