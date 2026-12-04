// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {OracleGuard} from "../guards/OracleGuard.sol";
import {OracleGuardLib} from "../guards/OracleGuardLib.sol";
import {IHederaTokenService} from "../interfaces/IHederaTokenService.sol";
import {ISaucerSwapV1Router} from "../interfaces/ISaucerSwapV1Router.sol";

interface IHtsAssociate {
    function associateToken(address account, address token) external returns (int64 responseCode);
}

interface IERC20Approve {
    function approve(address spender, uint256 amount) external returns (bool);
}

/// @title DcaVault: "Runway for your wallet" smart DCA, one shared contract for every user.
/// @notice A user sets their own direction and caps here (from their own wallet) and grants this vault a capped
/// allowance (HBAR for SELL_HBAR, the stable token for BUY_HBAR). The Runway agent (operator) may then execute buys
/// for that user, sized off-chain from price and volatility, but only:
///   - within the user's max per buy and weekly budget (enforced here, per user, per 7-day week);
///   - at a price the OracleGuard accepts (Chainlink feed, pool band, max move), with min output set from the
///     oracle minus the user's max slippage;
///   - through the allowlisted SaucerSwap V1 router, with the output paid straight to the user.
/// The agent never holds user funds: the vault pulls the exact amount via the user's allowance and swaps in the
/// same transaction. The user can stop at any time (and revoke the allowance in their wallet). UNAUDITED.
contract DcaVault {
    address internal constant HTS = address(0x167);
    int64 internal constant SUCCESS = 22;
    uint256 internal constant BPS = 10_000;
    uint256 internal constant WEEK = 7 days;

    uint8 public constant SELL_HBAR = 0; // move to USDC: sell HBAR for the stable
    uint8 public constant BUY_HBAR = 1; // accumulate HBAR: buy HBAR with the stable

    struct Config {
        uint8 direction;
        bool active;
        uint16 maxSlippageBps;
        /// tinybar (SELL_HBAR) or stable 6-dec units (BUY_HBAR)
        uint64 weeklyBudget;
        uint64 maxPerBuy;
        uint64 week;
        uint64 spentThisWeek;
    }

    address public immutable owner;
    address public immutable operator;
    ISaucerSwapV1Router public immutable router;
    address public immutable whbar;
    address public immutable stable;
    OracleGuard public immutable oracle;

    mapping(address => Config) internal _cfg;
    address[] internal _users;
    mapping(address => bool) public known;

    event Configured(address indexed user, uint8 direction, uint64 weeklyBudget, uint64 maxPerBuy, uint16 maxSlippageBps);
    event Stopped(address indexed user);
    event Executed(address indexed user, uint8 direction, uint256 amountIn, uint256 amountOut, uint256 minOut, uint256 priceE8, uint64 week);
    event Associated(int64 responseCode);

    error NotOperator();
    error NotOwner();
    error BadConfig();
    error NotActive(address user);
    error OverMaxPerBuy(uint256 amount, uint256 max);
    error OverWeeklyBudget(uint256 wouldSpend, uint256 budget);
    error OracleRejected(OracleGuardLib.Reason reason);
    error PoolBelowOracleBand(uint256 quote, uint256 minOut);
    error PullFailed(int64 responseCode);

    constructor(address operator_, ISaucerSwapV1Router router_, address whbar_, address stable_, OracleGuard oracle_) {
        if (operator_ == address(0) || address(router_) == address(0) || whbar_ == address(0) || stable_ == address(0) || address(oracle_) == address(0)) {
            revert BadConfig();
        }
        owner = msg.sender;
        operator = operator_;
        router = router_;
        whbar = whbar_;
        stable = stable_;
        oracle = oracle_;
    }

    receive() external payable {}

    /// Associate the vault with the stable token (needed to hold it for one swap on the BUY_HBAR path). Idempotent.
    function associate() external {
        if (msg.sender != owner) revert NotOwner();
        (bool ok, bytes memory res) = HTS.call(abi.encodeWithSelector(IHtsAssociate.associateToken.selector, address(this), stable));
        int64 rc = ok && res.length >= 32 ? abi.decode(res, (int64)) : int64(21);
        emit Associated(rc);
    }

    // ------------------------------------------------------------------ user side (their own wallet)

    function configure(uint8 direction, uint64 weeklyBudget, uint64 maxPerBuy, uint16 maxSlippageBps) external {
        if (direction > BUY_HBAR || weeklyBudget == 0 || maxPerBuy == 0 || maxPerBuy > weeklyBudget) revert BadConfig();
        if (maxSlippageBps == 0 || maxSlippageBps > 500) revert BadConfig();
        Config storage c = _cfg[msg.sender];
        c.direction = direction;
        c.active = true;
        c.maxSlippageBps = maxSlippageBps;
        c.weeklyBudget = weeklyBudget;
        c.maxPerBuy = maxPerBuy;
        if (!known[msg.sender]) {
            known[msg.sender] = true;
            _users.push(msg.sender);
        }
        emit Configured(msg.sender, direction, weeklyBudget, maxPerBuy, maxSlippageBps);
    }

    function stop() external {
        _cfg[msg.sender].active = false;
        emit Stopped(msg.sender);
    }

    // ------------------------------------------------------------------ views

    function config(address user) external view returns (Config memory) {
        return _cfg[user];
    }

    function users() external view returns (address[] memory) {
        return _users;
    }

    function currentWeek() public view returns (uint64) {
        return uint64(block.timestamp / WEEK);
    }

    /// What the operator may still execute for `user` this week (0 when stopped).
    function remainingThisWeek(address user) public view returns (uint256) {
        Config memory c = _cfg[user];
        if (!c.active) return 0;
        uint256 spent = c.week == currentWeek() ? c.spentThisWeek : 0;
        return spent >= c.weeklyBudget ? 0 : c.weeklyBudget - spent;
    }

    // ------------------------------------------------------------------ operator (the Runway agent)

    function execute(address user, uint256 amount) external returns (uint256 out) {
        if (msg.sender != operator) revert NotOperator();
        uint64 wk = _spend(user, amount);
        uint256 priceE8 = _price();
        uint8 dir = _cfg[user].direction;
        uint256 minOut;
        if (dir == SELL_HBAR) (out, minOut) = _sellHbar(user, amount, priceE8, _cfg[user].maxSlippageBps);
        else (out, minOut) = _buyHbar(user, amount, priceE8, _cfg[user].maxSlippageBps);
        emit Executed(user, dir, amount, out, minOut, priceE8, wk);
    }

    function _price() internal returns (uint256 priceE8) {
        bool valid;
        OracleGuardLib.Reason reason;
        (valid, reason, priceE8) = oracle.check();
        if (!valid) revert OracleRejected(reason);
    }

    /// Caps: active, max per buy, weekly budget (resets each 7-day week). Records the spend.
    function _spend(address user, uint256 amount) internal returns (uint64 wk) {
        Config storage c = _cfg[user];
        if (!c.active) revert NotActive(user);
        if (amount == 0 || amount > c.maxPerBuy) revert OverMaxPerBuy(amount, c.maxPerBuy);
        wk = currentWeek();
        if (c.week != wk) {
            c.week = wk;
            c.spentThisWeek = 0;
        }
        uint256 would = uint256(c.spentThisWeek) + amount;
        if (would > c.weeklyBudget) revert OverWeeklyBudget(would, c.weeklyBudget);
        c.spentThisWeek = uint64(would);
    }

    /// HBAR -> stable, paid to the user. tinybar * e8 / 1e10 = stable6, minus slippage.
    function _sellHbar(address user, uint256 amount, uint256 priceE8, uint16 slip) internal returns (uint256 out, uint256 minOut) {
        minOut = (amount * priceE8 * (BPS - slip)) / (1e10 * BPS);
        int64 rc = _transfer(address(0), user, address(this), amount, true);
        if (rc != SUCCESS) revert PullFailed(rc);
        address[] memory path = new address[](2);
        path[0] = whbar;
        path[1] = stable;
        _checkQuote(amount, path, minOut);
        uint256[] memory a = router.swapExactETHForTokens{value: amount}(minOut, path, user, block.timestamp + 300);
        out = a[a.length - 1];
    }

    /// stable -> HBAR, paid to the user. usd6 * 1e10 / e8 = tinybar, minus slippage.
    function _buyHbar(address user, uint256 amount, uint256 priceE8, uint16 slip) internal returns (uint256 out, uint256 minOut) {
        minOut = (amount * 1e10 * (BPS - slip)) / (priceE8 * BPS);
        int64 rc = _transfer(stable, user, address(this), amount, true);
        if (rc != SUCCESS) revert PullFailed(rc);
        address[] memory path = new address[](2);
        path[0] = stable;
        path[1] = whbar;
        _checkQuote(amount, path, minOut);
        IERC20Approve(stable).approve(address(router), amount);
        uint256[] memory a = router.swapExactTokensForETH(amount, minOut, path, user, block.timestamp + 300);
        out = a[a.length - 1];
    }

    function _checkQuote(uint256 amount, address[] memory path, uint256 minOut) internal view {
        uint256[] memory q = router.getAmountsOut(amount, path);
        uint256 quote = q[q.length - 1];
        if (quote < minOut) revert PoolBelowOracleBand(quote, minOut);
    }

    /// HBAR (token = 0) or HTS fungible-token transfer through the HTS system contract; `approval` spends the
    /// sender's allowance to this contract.
    function _transfer(address token, address from, address to, uint256 amount, bool approval) internal returns (int64) {
        IHederaTokenService.AccountAmount[] memory t = new IHederaTokenService.AccountAmount[](2);
        t[0] = IHederaTokenService.AccountAmount({accountID: from, amount: -int64(uint64(amount)), isApproval: approval});
        t[1] = IHederaTokenService.AccountAmount({accountID: to, amount: int64(uint64(amount)), isApproval: false});
        IHederaTokenService.TransferList memory hbar;
        IHederaTokenService.TokenTransferList[] memory tokens;
        if (token == address(0)) {
            hbar = IHederaTokenService.TransferList({transfers: t});
            tokens = new IHederaTokenService.TokenTransferList[](0);
        } else {
            hbar = IHederaTokenService.TransferList({transfers: new IHederaTokenService.AccountAmount[](0)});
            tokens = new IHederaTokenService.TokenTransferList[](1);
            tokens[0] = IHederaTokenService.TokenTransferList({token: token, transfers: t, nftTransfers: new IHederaTokenService.NftTransfer[](0)});
        }
        (bool ok, bytes memory res) = HTS.call(abi.encodeWithSelector(IHederaTokenService.cryptoTransfer.selector, hbar, tokens));
        if (!ok || res.length < 32) return int64(21); // UNKNOWN
        return abi.decode(res, (int64));
    }
}
