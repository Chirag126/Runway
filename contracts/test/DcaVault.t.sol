// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./utils/Vm.sol";
import {MockFeed, MockPair, MockGuardRouter, MockHTS} from "./mocks/GuardMocks.sol";
import {OracleGuard} from "../src/guards/OracleGuard.sol";
import {DcaVault} from "../src/dca/DcaVault.sol";
import {IChainlinkFeed} from "../src/interfaces/IChainlinkFeed.sol";
import {IUniswapV2Pair} from "../src/interfaces/IUniswapV2Pair.sol";
import {ISaucerSwapV1Router} from "../src/interfaces/ISaucerSwapV1Router.sol";

/// Smart DCA vault: the agent can execute only within the user's own caps, at an oracle-checked price, paying
/// the user; users configure and stop from their own wallet.
contract DcaVaultTest is TestBase {
    address constant WHBAR = address(0x3ad2);
    address constant USDC = address(0x68cda);
    address constant USER = address(0xa11ce);
    address constant OTHER = address(0xb0b);
    address constant AGENT = address(0xA9E47);
    uint256 constant T0 = 1_800_000_000;
    uint256 constant ONE_HBAR = 1e8;

    MockFeed feed;
    MockPair pair;
    MockGuardRouter router;
    MockHTS hts = MockHTS(address(0x167));
    OracleGuard oracle;
    DcaVault vault;

    function setUp() public {
        vm.warp(T0);
        vm.etch(address(0x167), address(new MockHTS()).code);
        hts.setRc(22);
        feed = new MockFeed();
        pair = new MockPair(WHBAR);
        router = new MockGuardRouter();
        oracle = new OracleGuard(IChainlinkFeed(address(feed)), 3600, 2000, 3, 300, WHBAR);
        vault = new DcaVault(AGENT, ISaucerSwapV1Router(address(router)), WHBAR, USDC, oracle);
        oracle.setConsumer(address(vault));
        oracle.setPair(IUniswapV2Pair(address(pair)));
        feed.set(1, 5_000_000, block.timestamp - 30); // $0.05
        pair.setReserves(uint112(1e14), uint112(5e10));
        router.setRate(49_800);
        uint8 sell = vault.SELL_HBAR();
        vm.prank(USER);
        vault.configure(sell, uint64(20 * ONE_HBAR), uint64(5 * ONE_HBAR), 100);
    }

    function _exec(address caller, address user, uint256 amount) internal returns (bool ok, bytes memory ret) {
        vm.deal(address(vault), amount); // stands in for the HBAR the allowance pull delivers
        vm.prank(caller);
        (ok, ret) = address(vault).call(abi.encodeWithSelector(DcaVault.execute.selector, user, amount));
    }

    function _err(bytes memory ret) internal pure returns (bytes4 sel) {
        if (ret.length >= 4) sel = bytes4(ret);
    }

    function test_agent_buy_pulls_user_allowance_pays_user_with_oracle_min_out() public {
        (bool ok,) = _exec(AGENT, USER, 4 * ONE_HBAR);
        assertTrue(ok, "execute");
        assertTrue(hts.fromAcct() == USER && hts.fromApproval() && hts.toAcct() == address(vault), "pull from the user's allowance");
        assertTrue(router.lastTo() == USER, "output goes to the user");
        // 4 HBAR * $0.05 * 0.99 = 0.198 USDC
        assertEq(router.lastMinOut(), 198_000, "oracle min out");
        assertEq(vault.remainingThisWeek(USER), 16 * ONE_HBAR, "weekly budget used");
    }

    function test_caps_max_per_buy_and_weekly_budget() public {
        (bool ok, bytes memory ret) = _exec(AGENT, USER, 6 * ONE_HBAR);
        assertTrue(!ok && _err(ret) == DcaVault.OverMaxPerBuy.selector, "max per buy");
        for (uint256 i = 0; i < 4; i++) {
            (ok,) = _exec(AGENT, USER, 5 * ONE_HBAR);
            assertTrue(ok, "within budget");
        }
        (ok, ret) = _exec(AGENT, USER, ONE_HBAR);
        assertTrue(!ok && _err(ret) == DcaVault.OverWeeklyBudget.selector, "weekly budget");
        vm.warp(T0 + 7 days);
        feed.set(2, 5_000_000, block.timestamp - 30);
        (ok,) = _exec(AGENT, USER, ONE_HBAR);
        assertTrue(ok, "next week resets the budget");
    }

    function test_only_agent_executes_and_only_for_active_users() public {
        (bool ok, bytes memory ret) = _exec(OTHER, USER, ONE_HBAR);
        assertTrue(!ok && _err(ret) == DcaVault.NotOperator.selector, "not operator");
        (ok, ret) = _exec(AGENT, OTHER, ONE_HBAR);
        assertTrue(!ok && _err(ret) == DcaVault.NotActive.selector, "unknown user");
        vm.prank(USER);
        vault.stop();
        (ok, ret) = _exec(AGENT, USER, ONE_HBAR);
        assertTrue(!ok && _err(ret) == DcaVault.NotActive.selector, "stopped user");
        assertEq(vault.remainingThisWeek(USER), 0, "nothing left when stopped");
    }

    function test_stale_oracle_or_bad_pool_refuses() public {
        feed.set(1, 5_000_000, block.timestamp - 7200);
        (bool ok, bytes memory ret) = _exec(AGENT, USER, ONE_HBAR);
        assertTrue(!ok && _err(ret) == DcaVault.OracleRejected.selector, "stale feed");
        feed.set(2, 5_000_000, block.timestamp - 30);
        router.setQuoteOverride(1000);
        (ok, ret) = _exec(AGENT, USER, ONE_HBAR);
        assertTrue(!ok && _err(ret) == DcaVault.PoolBelowOracleBand.selector, "pool below oracle band");
    }

    function test_configure_validates_and_lists_users() public {
        vm.prank(OTHER);
        (bool ok,) = address(vault).call(abi.encodeWithSelector(DcaVault.configure.selector, uint8(0), uint64(10), uint64(20), uint16(100)));
        assertTrue(!ok, "max per buy above weekly budget");
        vm.prank(OTHER);
        (ok,) = address(vault).call(abi.encodeWithSelector(DcaVault.configure.selector, uint8(2), uint64(10), uint64(5), uint16(100)));
        assertTrue(!ok, "unknown direction");
        assertEq(vault.users().length, 1, "one user");
    }
}
