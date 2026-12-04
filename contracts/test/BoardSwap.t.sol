// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./utils/Vm.sol";
import {MockFeed, MockPair, MockGuardRouter} from "./mocks/GuardMocks.sol";
import {BoardSwap} from "../src/guards/BoardSwap.sol";
import {OracleGuardLib} from "../src/guards/OracleGuardLib.sol";
import {IChainlinkFeed} from "../src/interfaces/IChainlinkFeed.sol";
import {IUniswapV2Pair} from "../src/interfaces/IUniswapV2Pair.sol";
import {ISaucerSwapV1Router} from "../src/interfaces/ISaucerSwapV1Router.sol";

contract BoardSwapTest is TestBase {
    address constant WHBAR = address(0x3ad2);
    address constant USDC = address(0x68cda);
    address constant TREASURY = address(0xb2cd85);
    address constant AGENT = address(0xA9E47);
    uint256 constant T0 = 1_800_000_000;
    uint256 constant ONE_HBAR = 1e8;
    bytes32 constant REF = keccak256("dec-t11718021-498996");

    MockFeed feed;
    MockPair pair;
    MockGuardRouter router;
    BoardSwap bs;

    function setUp() public {
        vm.warp(T0);
        feed = new MockFeed();
        pair = new MockPair(WHBAR);
        router = new MockGuardRouter();
        bs = new BoardSwap(TREASURY, ISaucerSwapV1Router(address(router)), WHBAR, USDC, IChainlinkFeed(address(feed)), 3600, 2000, 3, 300, 100, 1000 * ONE_HBAR);
        bs.setPair(IUniswapV2Pair(address(pair)));
        // oracle $0.05, pool $0.05, router pays 0.0498 USDC per HBAR (inside 1% slippage)
        feed.set(1, 5_000_000, block.timestamp - 30);
        pair.setReserves(uint112(1e14), uint112(5e10));
        router.setRate(49_800);
        vm.deal(TREASURY, 10_000 * ONE_HBAR);
        vm.deal(AGENT, 10_000 * ONE_HBAR);
    }

    function _swap(address from, uint256 amount, uint256 floor_, uint256 notAfter) internal returns (bool ok, bytes memory ret) {
        vm.prank(from);
        (ok, ret) = address(bs).call{value: amount}(abi.encodeWithSelector(BoardSwap.swapHbarForUsdc.selector, REF, floor_, notAfter));
    }

    function _err(bytes memory ret) internal pure returns (bytes4 sel) {
        if (ret.length >= 4) sel = bytes4(ret);
    }

    function test_treasury_schedule_swaps_with_oracle_min_out_at_execution() public {
        (bool ok,) = _swap(TREASURY, 100 * ONE_HBAR, 0, T0 + 3600);
        assertTrue(ok, "swap");
        assertTrue(router.lastTo() == TREASURY, "output to treasury");
        assertTrue(router.lastPath0() == WHBAR && router.lastPath1() == USDC, "path");
        assertEq(router.lastMinOut(), 4_950_000, "100 HBAR * $0.05 * 0.99");
        assertEq(router.lastValue(), 100 * ONE_HBAR, "value");
    }

    function test_min_out_uses_the_price_when_the_board_finally_signs() public {
        // proposed at $0.05; price falls to $0.045 (-10%, inside max move) before the last signature
        vm.warp(T0 + 1800);
        feed.set(2, 4_500_000, block.timestamp - 10);
        pair.setReserves(uint112(1e14), uint112(4.5e10));
        router.setRate(44_800);
        (bool ok,) = _swap(TREASURY, 100 * ONE_HBAR, 0, T0 + 3600);
        assertTrue(ok, "swap");
        assertEq(router.lastMinOut(), 4_455_000, "minOut from the execution-time price");
    }

    function test_board_floor_applies_on_top_of_the_oracle() public {
        (bool ok, bytes memory ret) = _swap(TREASURY, 100 * ONE_HBAR, 5_000_000, T0 + 3600);
        assertTrue(!ok && _err(ret) == BoardSwap.PoolBelowOracleBand.selector, "router pays 4.98 < floor 5.00");
    }

    function test_only_the_treasury_can_call() public {
        (bool ok, bytes memory ret) = _swap(AGENT, ONE_HBAR, 0, T0 + 3600);
        assertTrue(!ok && _err(ret) == BoardSwap.NotTreasury.selector, "agent refused");
    }

    function test_stale_approval_cap_bad_oracle_and_thin_pool_are_refused() public {
        (bool ok, bytes memory ret) = _swap(TREASURY, ONE_HBAR, 0, T0 - 1);
        assertTrue(!ok && _err(ret) == BoardSwap.Expired.selector, "expired");
        (ok, ret) = _swap(TREASURY, 1001 * ONE_HBAR, 0, T0 + 3600);
        assertTrue(!ok && _err(ret) == BoardSwap.AmountTooLarge.selector, "cap");
        (ok, ret) = _swap(TREASURY, 0, 0, T0 + 3600);
        assertTrue(!ok && _err(ret) == BoardSwap.AmountTooLarge.selector, "zero");
        router.setRate(49_000); // 2% worse than oracle: outside 1% slippage
        (ok, ret) = _swap(TREASURY, ONE_HBAR, 0, T0 + 3600);
        assertTrue(!ok && _err(ret) == BoardSwap.PoolBelowOracleBand.selector, "slippage");
        router.setRate(49_800);
        feed.set(3, 5_000_000, block.timestamp - 7200);
        (ok, ret) = _swap(TREASURY, ONE_HBAR, 0, T0 + 3600);
        assertTrue(!ok && _err(ret) == BoardSwap.OracleRejected.selector, "stale feed");
        assertEq(router.swaps(), 0, "nothing swapped");
    }

    function test_no_pool_means_no_swap_and_pair_is_set_once_by_owner() public {
        BoardSwap fresh = new BoardSwap(TREASURY, ISaucerSwapV1Router(address(router)), WHBAR, USDC, IChainlinkFeed(address(feed)), 3600, 2000, 3, 300, 100, 1000 * ONE_HBAR);
        vm.prank(TREASURY);
        (bool ok, bytes memory ret) = address(fresh).call{value: ONE_HBAR}(abi.encodeWithSelector(BoardSwap.swapHbarForUsdc.selector, REF, 0, T0 + 3600));
        assertTrue(!ok && _err(ret) == BoardSwap.OracleRejected.selector, "NO_DEX");
        vm.prank(AGENT);
        (ok, ret) = address(fresh).call(abi.encodeWithSelector(BoardSwap.setPair.selector, address(pair)));
        assertTrue(!ok && _err(ret) == BoardSwap.NotOwner.selector, "owner only");
        (ok, ret) = address(bs).call(abi.encodeWithSelector(BoardSwap.setPair.selector, address(pair)));
        assertTrue(!ok && _err(ret) == BoardSwap.AlreadySet.selector, "once");
    }
}
