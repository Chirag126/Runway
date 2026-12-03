// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IHederaTokenService} from "../interfaces/IHederaTokenService.sol";
import {ISaucerSwapV1Router} from "../interfaces/ISaucerSwapV1Router.sol";
import {OracleGuard} from "./OracleGuard.sol";
import {OracleGuardLib} from "./OracleGuardLib.sol";

/// @title SwapGuard
/// @notice The only way the agent can turn treasury HBAR into USDC on the allowance path.
///  - spends the treasury's HBAR allowance DIRECTLY (HTS cryptoTransfer with isApproval), so the agent
///    never holds the funds; fallback `swapAttached` takes HBAR the agent pulled itself (disclosed);
///  - only allowlisted router and tokens; the recipient MUST be the treasury;
///  - minOut = guarded oracle price minus max slippage; refuses if the pool quote is below it;
///  - per-swap cap; caller must be the configured operator (the agent).
/// The agent's damage is bounded by the treasury's allowance to this contract and the per-swap cap.
contract SwapGuard {
    address internal constant HTS = address(0x167);
    int64 internal constant SUCCESS = 22;
    uint256 internal constant BPS = 10_000;

    address public immutable treasury;
    address public immutable operator;
    ISaucerSwapV1Router public immutable router;
    address public immutable whbar;
    address public immutable usdc;
    OracleGuard public immutable oracle;
    uint16 public immutable maxSlippageBps;
    uint256 public immutable maxPerSwapTinybar;

    event Swapped(uint256 amountInTinybar, uint256 amountOutUsdc6, uint256 minOutUsdc6, uint256 priceE8, bool fromAllowance);
    event AllowanceProbe(int64 pullResponse, int64 returnResponse, uint256 amountTinybar);

    error NotOperator();
    error BadConfig();
    error RouterNotAllowed(address router);
    error TokenNotAllowed(address token);
    error RecipientNotTreasury(address recipient);
    error AmountTooLarge(uint256 amount, uint256 max);
    error OracleRejected(OracleGuardLib.Reason reason);
    error PoolBelowOracleBand(uint256 quote, uint256 minOut);
    error AllowancePullFailed(int64 responseCode);

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    constructor(
        address treasury_,
        address operator_,
        ISaucerSwapV1Router router_,
        address whbar_,
        address usdc_,
        OracleGuard oracle_,
        uint16 maxSlippageBps_,
        uint256 maxPerSwapTinybar_
    ) {
        if (
            treasury_ == address(0) || operator_ == address(0) || address(router_) == address(0) || whbar_ == address(0)
                || usdc_ == address(0) || address(oracle_) == address(0) || maxSlippageBps_ >= BPS || maxPerSwapTinybar_ == 0
                || maxPerSwapTinybar_ > uint256(uint64(type(int64).max))
        ) revert BadConfig();
        treasury = treasury_;
        operator = operator_;
        router = router_;
        whbar = whbar_;
        usdc = usdc_;
        oracle = oracle_;
        maxSlippageBps = maxSlippageBps_;
        maxPerSwapTinybar = maxPerSwapTinybar_;
    }

    /// Hedera does not run receive() on plain HBAR transfers; kept for EVM-style sends.
    receive() external payable {}

    /// Allowance path: pull `amount` tinybar from the treasury's allowance to this contract, then swap.
    /// `routerArg`, `token` and `recipient` must equal the allowlist; they are explicit so callers
    /// (and tests) cannot silently target anything else.
    function swapFromAllowance(uint256 amount, address routerArg, address token, address recipient)
        external
        onlyOperator
        returns (uint256 out)
    {
        _checkTargets(amount, routerArg, token, recipient);
        int64 rc = _hbarTransfer(treasury, address(this), amount, true);
        if (rc != SUCCESS) revert AllowancePullFailed(rc);
        out = _swap(amount, true);
    }

    /// Disclosed fallback: the agent pulled HBAR (within its allowance) and attaches it here.
    function swapAttached(address routerArg, address token, address recipient)
        external
        payable
        onlyOperator
        returns (uint256 out)
    {
        _checkTargets(msg.value, routerArg, token, recipient);
        out = _swap(msg.value, false);
    }

    /// Proves the allowance mechanism without a pool: pull `amount` via the allowance, send it straight
    /// back to the treasury. Net effect zero (minus fees); emits both response codes.
    function probeAllowance(uint256 amount) external onlyOperator {
        if (amount == 0 || amount > maxPerSwapTinybar) revert AmountTooLarge(amount, maxPerSwapTinybar);
        int64 pull = _hbarTransfer(treasury, address(this), amount, true);
        int64 back = pull == SUCCESS ? _hbarTransfer(address(this), treasury, amount, false) : int64(0);
        emit AllowanceProbe(pull, back, amount);
    }

    // ---------------------------------------------------------------------------------------------

    function _checkTargets(uint256 amount, address routerArg, address token, address recipient) internal view {
        if (routerArg != address(router)) revert RouterNotAllowed(routerArg);
        if (token != usdc) revert TokenNotAllowed(token);
        if (recipient != treasury) revert RecipientNotTreasury(recipient);
        if (amount == 0 || amount > maxPerSwapTinybar) revert AmountTooLarge(amount, maxPerSwapTinybar);
    }

    function _swap(uint256 amount, bool fromAllowance) internal returns (uint256 out) {
        (bool valid, OracleGuardLib.Reason reason, uint256 priceE8) = oracle.check();
        if (!valid) revert OracleRejected(reason);

        // tinybar * e8 / 1e10 = usdc6, minus slippage, floored once (same as packages/core minOutUsd6)
        uint256 minOut = (amount * priceE8 * (BPS - maxSlippageBps)) / (1e10 * BPS);

        address[] memory path = new address[](2);
        path[0] = whbar;
        path[1] = usdc;
        uint256[] memory q = router.getAmountsOut(amount, path);
        uint256 quote = q[q.length - 1];
        if (quote < minOut) revert PoolBelowOracleBand(quote, minOut);

        uint256[] memory amounts =
            router.swapExactETHForTokens{value: amount}(minOut, path, treasury, block.timestamp + 300);
        out = amounts[amounts.length - 1];
        emit Swapped(amount, out, minOut, priceE8, fromAllowance);
    }

    /// HBAR transfer through the HTS system contract; isApproval=true spends the caller's allowance.
    function _hbarTransfer(address from, address to, uint256 amount, bool approval) internal returns (int64) {
        IHederaTokenService.AccountAmount[] memory t = new IHederaTokenService.AccountAmount[](2);
        t[0] = IHederaTokenService.AccountAmount({accountID: from, amount: -int64(uint64(amount)), isApproval: approval});
        t[1] = IHederaTokenService.AccountAmount({accountID: to, amount: int64(uint64(amount)), isApproval: false});
        IHederaTokenService.TransferList memory list = IHederaTokenService.TransferList({transfers: t});
        IHederaTokenService.TokenTransferList[] memory none = new IHederaTokenService.TokenTransferList[](0);
        (bool ok, bytes memory res) =
            HTS.call(abi.encodeWithSelector(IHederaTokenService.cryptoTransfer.selector, list, none));
        if (!ok || res.length < 32) return int64(21); // UNKNOWN
        return abi.decode(res, (int64));
    }
}
