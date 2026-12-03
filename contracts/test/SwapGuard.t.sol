// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./utils/Vm.sol";
import {MockFeed, MockPair, MockGuardRouter, MockHTS} from "./mocks/GuardMocks.sol";
import {OracleGuard} from "../src/guards/OracleGuard.sol";
import {SwapGuard} from "../src/guards/SwapGuard.sol";
import {IChainlinkFeed} from "../src/interfaces/IChainlinkFeed.sol";
import {IUniswapV2Pair} from "../src/interfaces/IUniswapV2Pair.sol";
import {IHederaTokenService} from "../src/interfaces/IHederaTokenService.sol";
import {ISaucerSwapV1Router} from "../src/interfaces/ISaucerSwapV1Router.sol";

contract SwapGuardTest is TestBase {
    address constant WHBAR = address(0x3ad2);
    address constant USDC = address(0x68cda);
    address constant TREASURY = address(0xb2cd85);
    address constant AGENT = address(0xA9E47);
    uint256 constant T0 = 1_800_000_000;
    uint256 constant ONE_HBAR = 1e8;

    MockFeed feed;
    MockPair pair;
    MockGuardRouter router;
    MockHTS hts = MockHTS(address(0x167));
    OracleGuard oracle;
    SwapGuard guard;

    function setUp() public {
        vm.warp(T0);
        vm.etch(address(0x167), address(new MockHTS()).code);
        hts.setRc(22);
        feed = new MockFeed();
        pair = new MockPair(WHBAR);
        router = new MockGuardRouter();
        oracle = new OracleGuard(IChainlinkFeed(address(feed)), 3600, 2000, 3, 300, WHBAR);
        guard = new SwapGuard(TREASURY, AGENT, ISaucerSwapV1Router(address(router)), WHBAR, USDC, oracle, 100, 50 * ONE_HBAR);
        oracle.setConsumer(address(guard));
        oracle.setPair(IUniswapV2Pair(address(pair)));
        // oracle $0.05, pool $0.05, router pays 0.0498 USDC per HBAR (0.4% worse: inside 1% slippage)
        feed.set(1, 5_000_000, block.timestamp - 30);
        pair.setReserves(uint112(1e14), uint112(5e10));
        router.setRate(49_800);
    }

    function _call(bytes memory data) internal returns (bool ok, bytes memory ret) {
        vm.prank(AGENT);
        (ok, ret) = address(guard).call(data);
    }

    function _swap(uint256 amount, address r, address token, address recipient) internal returns (bool ok, bytes memory ret) {
        vm.deal(address(guard), amount); // stands in for the HBAR the HTS allowance pull delivers
        return _call(abi.encodeWithSelector(SwapGuard.swapFromAllowance.selector, amount, r, token, recipient));
    }

    function _err(bytes memory ret) internal pure returns (bytes4 sel) {
        if (ret.length >= 4) sel = bytes4(ret);
    }

    function test_cryptoTransfer_selector_matches_hts() public pure {
        assertTrue(IHederaTokenService.cryptoTransfer.selector == bytes4(0x0e71804f), "cryptoTransfer selector");
    }

    function test_swap_from_allowance_pays_treasury_with_oracle_min_out() public {
        (bool ok,) = _swap(10 * ONE_HBAR, address(router), USDC, TREASURY);
        assertTrue(ok, "swap");
        // allowance pull: treasury -10 HBAR (approval), guard +10 HBAR
        assertTrue(hts.fromAcct() == TREASURY && hts.fromApproval() && hts.toAcct() == address(guard), "pull via allowance");
        assertEq(uint256(uint64(-hts.fromAmount())), 10 * ONE_HBAR, "pulled amount");
        assertTrue(router.lastTo() == TREASURY, "output to treasury");
        assertTrue(router.lastPath0() == WHBAR && router.lastPath1() == USDC, "path");
        // minOut = 10 HBAR * $0.05 * 0.99 = 0.495 USDC
        assertEq(router.lastMinOut(), 495_000, "oracle minOut");
        assertEq(router.lastValue(), 10 * ONE_HBAR, "value");
    }

    function test_wrong_router_token_or_recipient_is_refused() public {
        (bool ok, bytes memory ret) = _swap(ONE_HBAR, address(0xBAD), USDC, TREASURY);
        assertTrue(!ok && _err(ret) == SwapGuard.RouterNotAllowed.selector, "router");
        (ok, ret) = _swap(ONE_HBAR, address(router), address(0xBAD), TREASURY);
        assertTrue(!ok && _err(ret) == SwapGuard.TokenNotAllowed.selector, "token");
        (ok, ret) = _swap(ONE_HBAR, address(router), USDC, AGENT);
        assertTrue(!ok && _err(ret) == SwapGuard.RecipientNotTreasury.selector, "recipient");
        assertEq(router.swaps(), 0, "nothing swapped");
        assertEq(hts.calls(), 0, "nothing pulled");
    }

    function test_cap_zero_and_operator_only() public {
        (bool ok, bytes memory ret) = _swap(51 * ONE_HBAR, address(router), USDC, TREASURY);
        assertTrue(!ok && _err(ret) == SwapGuard.AmountTooLarge.selector, "cap");
        (ok, ret) = _swap(0, address(router), USDC, TREASURY);
        assertTrue(!ok && _err(ret) == SwapGuard.AmountTooLarge.selector, "zero");
        vm.prank(address(0xBAD));
        (ok,) = address(guard).call(abi.encodeWithSelector(SwapGuard.swapFromAllowance.selector, ONE_HBAR, address(router), USDC, TREASURY));
        assertTrue(!ok, "only the agent");
    }

    function test_stale_oracle_blocks_the_swap() public {
        feed.set(2, 5_000_000, block.timestamp - 3601);
        (bool ok, bytes memory ret) = _swap(ONE_HBAR, address(router), USDC, TREASURY);
        assertTrue(!ok && _err(ret) == SwapGuard.OracleRejected.selector, "stale oracle");
    }

    function test_oracle_dex_band_breach_blocks_the_swap() public {
        pair.setReserves(uint112(1e14), uint112(5.2e10)); // pool 4% above oracle
        (bool ok, bytes memory ret) = _swap(ONE_HBAR, address(router), USDC, TREASURY);
        assertTrue(!ok && _err(ret) == SwapGuard.OracleRejected.selector, "band");
    }

    function test_pool_quote_below_oracle_min_out_is_refused() public {
        router.setRate(49_000); // 2% worse than oracle, slippage is 1%
        (bool ok, bytes memory ret) = _swap(ONE_HBAR, address(router), USDC, TREASURY);
        assertTrue(!ok && _err(ret) == SwapGuard.PoolBelowOracleBand.selector, "quote below minOut");
    }

    function test_failed_allowance_pull_reverts() public {
        hts.setRc(287); // e.g. AMOUNT_EXCEEDS_ALLOWANCE
        (bool ok, bytes memory ret) = _swap(ONE_HBAR, address(router), USDC, TREASURY);
        assertTrue(!ok && _err(ret) == SwapGuard.AllowancePullFailed.selector, "pull failed");
        assertEq(router.swaps(), 0, "no swap");
    }

    function test_attached_fallback_path() public {
        vm.deal(AGENT, ONE_HBAR);
        vm.prank(AGENT);
        (bool ok,) = address(guard).call{value: ONE_HBAR}(
            abi.encodeWithSelector(SwapGuard.swapAttached.selector, address(router), USDC, TREASURY)
        );
        assertTrue(ok, "fallback swap");
        assertTrue(router.lastTo() == TREASURY, "output to treasury");
        assertEq(hts.calls(), 0, "no allowance pull on the fallback path");
    }

    function test_probe_pulls_via_allowance_and_returns_to_treasury() public {
        (bool ok,) = _call(abi.encodeWithSelector(SwapGuard.probeAllowance.selector, ONE_HBAR));
        assertTrue(ok, "probe");
        assertEq(hts.calls(), 2, "pull + return");
        // last transfer: guard -> treasury, no approval needed
        assertTrue(hts.fromAcct() == address(guard) && !hts.fromApproval() && hts.toAcct() == TREASURY, "returned to treasury");
    }

    function test_constructor_rejects_bad_config() public {
        (bool ok,) = address(this).call(abi.encodeWithSelector(this.deployBad.selector));
        assertTrue(!ok, "zero treasury rejected");
    }

    function deployBad() external {
        new SwapGuard(address(0), AGENT, ISaucerSwapV1Router(address(router)), WHBAR, USDC, oracle, 100, ONE_HBAR);
    }
}
