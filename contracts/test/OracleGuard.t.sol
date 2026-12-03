// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TestBase} from "./utils/Vm.sol";
import {MockFeed, MockPair} from "./mocks/GuardMocks.sol";
import {OracleGuard} from "../src/guards/OracleGuard.sol";
import {OracleGuardLib} from "../src/guards/OracleGuardLib.sol";
import {IChainlinkFeed} from "../src/interfaces/IChainlinkFeed.sol";
import {IUniswapV2Pair} from "../src/interfaces/IUniswapV2Pair.sol";

contract OracleGuardTest is TestBase {
    address constant WHBAR = address(0x3ad2);
    address constant USDC = address(0x68cda);
    uint256 constant T0 = 1_800_000_000;
    // config: 1 h max age, 20% max move, 3 confirming reads, 3% DEX band
    uint32 constant MAX_AGE = 3600;

    MockFeed feed;
    MockPair pair;
    OracleGuard g;

    function setUp() public {
        vm.warp(T0);
        feed = new MockFeed();
        pair = new MockPair(WHBAR);
        g = new OracleGuard(IChainlinkFeed(address(feed)), MAX_AGE, 2000, 3, 300, WHBAR);
        g.setConsumer(address(this));
        g.setPair(IUniswapV2Pair(address(pair)));
    }

    /// Feed at `priceE8` (round r, updated `age` s ago) and the pool at `poolE8`.
    function _set(uint80 r, uint256 priceE8, uint256 age, uint256 poolE8) internal {
        feed.set(r, int256(priceE8), block.timestamp - age);
        // 1,000,000 HBAR side; USDC side = price * 1e14 / 1e10
        pair.setReserves(uint112(1e14), uint112((poolE8 * 1e14) / 1e10));
    }

    function _check() internal returns (bool ok, OracleGuardLib.Reason reason, uint256 p) {
        return g.check();
    }

    function test_fresh_in_band_reading_is_accepted_and_becomes_reference() public {
        _set(1, 5_000_000, 60, 5_000_000);
        (bool ok, OracleGuardLib.Reason reason, uint256 p) = _check();
        assertTrue(ok && reason == OracleGuardLib.Reason.OK, "accepted");
        assertEq(p, 5_000_000, "price");
        assertEq(g.state().lastPriceE8, 5_000_000, "reference");
    }

    function test_stale_price_is_rejected() public {
        _set(1, 5_000_000, MAX_AGE + 1, 5_000_000);
        (bool ok, OracleGuardLib.Reason reason,) = _check();
        assertTrue(!ok && reason == OracleGuardLib.Reason.STALE, "stale");
        _set(1, 5_000_000, MAX_AGE, 5_000_000);
        (ok,,) = _check();
        assertTrue(ok, "exactly maxAge is fresh");
    }

    function test_zero_negative_future_and_broken_feed_are_rejected() public {
        _set(1, 0, 10, 5_000_000);
        (bool ok, OracleGuardLib.Reason reason,) = _check();
        assertTrue(!ok && reason == OracleGuardLib.Reason.NON_POSITIVE, "zero");
        feed.set(1, -1, block.timestamp);
        (ok, reason,) = _check();
        assertTrue(!ok && reason == OracleGuardLib.Reason.NON_POSITIVE, "negative");
        feed.set(1, 5_000_000, block.timestamp + 61);
        (ok, reason,) = _check();
        assertTrue(!ok && reason == OracleGuardLib.Reason.FUTURE, "future");
        feed.setBroken(true);
        (ok, reason,) = _check();
        assertTrue(!ok && reason == OracleGuardLib.Reason.FEED_ERROR, "feed revert");
    }

    function test_dex_band_breach_is_rejected() public {
        _set(1, 5_000_000, 10, 5_160_000); // pool 3.2% above oracle, band 3%
        (bool ok, OracleGuardLib.Reason reason,) = _check();
        assertTrue(!ok && reason == OracleGuardLib.Reason.BAND, "band");
        _set(1, 5_000_000, 10, 5_140_000); // 2.8%
        (ok,,) = _check();
        assertTrue(ok, "inside band");
    }

    function test_no_pair_means_nothing_is_usable() public {
        OracleGuard g2 = new OracleGuard(IChainlinkFeed(address(feed)), MAX_AGE, 2000, 3, 300, WHBAR);
        g2.setConsumer(address(this));
        _set(1, 5_000_000, 10, 5_000_000);
        (bool ok, OracleGuardLib.Reason reason,) = g2.check();
        assertTrue(!ok && reason == OracleGuardLib.Reason.NO_DEX, "no dex");
    }

    function test_jump_needs_three_confirming_reads_from_distinct_rounds() public {
        _set(1, 5_000_000, 10, 5_000_000);
        _check(); // reference 0.05
        // -30% crash, pool follows (in band), but it's a jump vs the reference
        _set(2, 3_500_000, 10, 3_500_000);
        (bool ok, OracleGuardLib.Reason reason,) = _check();
        assertTrue(!ok && reason == OracleGuardLib.Reason.JUMP_UNCONFIRMED, "1st read");
        assertEq(g.state().pendingCount, 1, "pending 1");
        (ok,,) = _check(); // same round again: no new evidence
        assertTrue(!ok, "same round");
        assertEq(g.state().pendingCount, 1, "still 1");
        _set(3, 3_450_000, 10, 3_450_000);
        (ok,,) = _check();
        assertTrue(!ok, "2nd read");
        assertEq(g.state().pendingCount, 2, "pending 2");
        _set(4, 3_480_000, 10, 3_480_000);
        uint256 p;
        (ok, reason, p) = _check();
        assertTrue(ok && reason == OracleGuardLib.Reason.OK, "3rd read accepts the move");
        assertEq(p, 3_480_000, "price");
        assertEq(g.state().lastPriceE8, 3_480_000, "reference updated");
        assertEq(g.state().pendingCount, 0, "pending reset");
    }

    function test_failed_read_breaks_the_confirmation_streak() public {
        _set(1, 5_000_000, 10, 5_000_000);
        _check();
        _set(2, 3_500_000, 10, 3_500_000);
        _check();
        _set(3, 3_500_000, 10, 3_500_000);
        _check();
        assertEq(g.state().pendingCount, 2, "two confirmations");
        _set(4, 3_500_000, MAX_AGE + 5, 3_500_000); // stale
        _check();
        assertEq(g.state().pendingCount, 0, "streak reset by a stale read");
    }

    function test_disagreeing_jump_restarts_the_count() public {
        _set(1, 5_000_000, 10, 5_000_000);
        _check();
        _set(2, 3_500_000, 10, 3_500_000);
        _check();
        _set(3, 7_000_000, 10, 7_000_000); // +100% vs pending: disagrees
        _check();
        assertEq(g.state().pendingCount, 1, "restarted");
    }

    function test_small_moves_update_the_reference_every_read() public {
        _set(1, 5_000_000, 10, 5_000_000);
        _check();
        _set(2, 4_200_000, 10, 4_200_000); // -16%: within 20%
        (bool ok,,) = _check();
        assertTrue(ok, "accepted");
        _set(3, 3_500_000, 10, 3_500_000); // -16.7% vs new reference: accepted without confirmation
        (ok,,) = _check();
        assertTrue(ok, "slow bleed is accepted read by read");
        assertEq(g.state().lastPriceE8, 3_500_000, "reference tracks");
    }

    function test_feed_decimals_are_normalized_to_e8() public {
        MockFeed f18 = new MockFeed();
        f18.setDecimals(18);
        OracleGuard g18 = new OracleGuard(IChainlinkFeed(address(f18)), MAX_AGE, 2000, 3, 300, WHBAR);
        g18.setConsumer(address(this));
        g18.setPair(IUniswapV2Pair(address(pair)));
        f18.set(1, int256(5e16), block.timestamp); // 0.05 with 18 decimals
        pair.setReserves(uint112(1e14), uint112(5e10));
        (bool ok,, uint256 p) = g18.check();
        assertTrue(ok, "ok");
        assertEq(p, 5_000_000, "e8");
    }

    function test_access_control_and_set_once() public {
        vm.prank(address(0xBAD));
        (bool ok,) = address(g).call(abi.encodeWithSelector(OracleGuard.check.selector));
        assertTrue(!ok, "only consumer");
        (ok,) = address(g).call(abi.encodeWithSelector(OracleGuard.setConsumer.selector, address(1)));
        assertTrue(!ok, "consumer set once");
        (ok,) = address(g).call(abi.encodeWithSelector(OracleGuard.setPair.selector, address(1)));
        assertTrue(!ok, "pair set once");
    }
}
