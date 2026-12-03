// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IChainlinkFeed} from "../interfaces/IChainlinkFeed.sol";
import {IUniswapV2Pair} from "../interfaces/IUniswapV2Pair.sol";

/// @title OracleGuardLib
/// @notice Crash-safe price reading for Runway. A price is usable only if ALL hold:
///   1. the Chainlink push feed answers (no revert), the answer is > 0, it is not from the future,
///      and it is at most `maxAgeSec` old (looser on testnet via config, disclosed);
///   2. the SaucerSwap V1 WHBAR/USDC pool price is within `dexBandBps` of it (oracle and DEX agree);
///   3. it moved at most `maxMoveBps` from the last accepted price, OR the large move was confirmed by
///      `recoveryReads` consecutive fresh, in-band readings from distinct feed rounds that agree with
///      each other within `maxMoveBps`.
/// The reference price is updated on every accepted reading. Any failed reading resets the pending
/// confirmation count ("consecutive"). On any failure the caller must do nothing.
/// Prices are USD per HBAR scaled by 1e8 (e8).
library OracleGuardLib {
    enum Reason {
        OK,
        FEED_ERROR,
        NON_POSITIVE,
        STALE,
        FUTURE,
        NO_DEX,
        DEX_ERROR,
        BAND,
        JUMP_UNCONFIRMED
    }

    struct Config {
        IChainlinkFeed feed;
        uint8 feedDecimals;
        uint32 maxAgeSec;
        uint16 maxMoveBps;
        uint8 recoveryReads;
        uint16 dexBandBps;
        IUniswapV2Pair pair; // zero = not configured yet -> NO_DEX (nothing is usable)
        address whbar;
    }

    struct State {
        uint256 lastPriceE8;
        uint80 lastRound;
        uint256 pendingPriceE8;
        uint80 pendingRound;
        uint8 pendingCount;
    }

    struct Reading {
        bool ok; // feed + DEX checks passed (jump check is applied separately, it needs state)
        Reason reason;
        uint256 priceE8;
        uint256 dexPriceE8;
        uint80 roundId;
        uint256 updatedAt;
    }

    uint256 internal constant BPS = 10_000;
    uint256 internal constant FUTURE_SLACK = 60;

    /// Stateless part: feed sanity, freshness and the DEX band.
    function read(Config storage c) internal view returns (Reading memory r) {
        try c.feed.latestRoundData() returns (uint80 roundId, int256 answer, uint256, uint256 updatedAt, uint80) {
            r.roundId = roundId;
            r.updatedAt = updatedAt;
            if (answer <= 0) {
                r.reason = Reason.NON_POSITIVE;
                return r;
            }
            if (updatedAt > block.timestamp + FUTURE_SLACK) {
                r.reason = Reason.FUTURE;
                return r;
            }
            if (block.timestamp > updatedAt && block.timestamp - updatedAt > c.maxAgeSec) {
                r.reason = Reason.STALE;
                return r;
            }
            r.priceE8 = toE8(uint256(answer), c.feedDecimals);
            if (r.priceE8 == 0) {
                r.reason = Reason.NON_POSITIVE;
                return r;
            }
        } catch {
            r.reason = Reason.FEED_ERROR;
            return r;
        }

        if (address(c.pair) == address(0)) {
            r.reason = Reason.NO_DEX;
            return r;
        }
        (bool okDex, uint256 dexPrice) = dexPriceE8(c);
        if (!okDex) {
            r.reason = Reason.DEX_ERROR;
            return r;
        }
        r.dexPriceE8 = dexPrice;
        if (diffBps(r.priceE8, dexPrice) > c.dexBandBps) {
            r.reason = Reason.BAND;
            return r;
        }
        r.ok = true;
        r.reason = Reason.OK;
    }

    /// Stateful part: max-move with N-read recovery. Call exactly once per check.
    function accept(Config storage c, State storage s, Reading memory r) internal returns (bool valid, Reason reason) {
        if (!r.ok) {
            _resetPending(s);
            return (false, r.reason);
        }
        if (s.lastPriceE8 == 0 || diffBps(r.priceE8, s.lastPriceE8) <= c.maxMoveBps) {
            s.lastPriceE8 = r.priceE8;
            s.lastRound = r.roundId;
            _resetPending(s);
            return (true, Reason.OK);
        }
        // Large move vs the reference: needs confirmation from distinct, agreeing rounds.
        if (s.pendingCount == 0) {
            s.pendingCount = 1;
        } else if (r.roundId == s.pendingRound) {
            // same feed round read again: no new evidence, count unchanged
        } else if (diffBps(r.priceE8, s.pendingPriceE8) <= c.maxMoveBps) {
            s.pendingCount += 1;
        } else {
            s.pendingCount = 1; // disagrees with the pending move: start over
        }
        s.pendingPriceE8 = r.priceE8;
        s.pendingRound = r.roundId;
        if (s.pendingCount >= c.recoveryReads) {
            s.lastPriceE8 = r.priceE8;
            s.lastRound = r.roundId;
            _resetPending(s);
            return (true, Reason.OK);
        }
        return (false, Reason.JUMP_UNCONFIRMED);
    }

    /// Pool mid price, USD per HBAR e8: usdc6 * 1e10 / whbarTinybar (WHBAR 8 dec, USDC 6 dec).
    function dexPriceE8(Config storage c) internal view returns (bool, uint256) {
        address t0;
        try c.pair.token0() returns (address a) {
            t0 = a;
        } catch {
            return (false, 0);
        }
        try c.pair.getReserves() returns (uint112 r0, uint112 r1, uint32) {
            (uint256 rw, uint256 ru) = t0 == c.whbar ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
            if (rw == 0 || ru == 0) return (false, 0);
            return (true, (ru * 1e10) / rw);
        } catch {
            return (false, 0);
        }
    }

    function toE8(uint256 v, uint8 decimals) internal pure returns (uint256) {
        if (decimals == 8) return v;
        if (decimals > 8) return v / (uint256(10) ** (decimals - 8));
        return v * (uint256(10) ** (8 - decimals));
    }

    /// |a - b| / b in bps, rounded up (conservative).
    function diffBps(uint256 a, uint256 b) internal pure returns (uint256) {
        uint256 d = a > b ? a - b : b - a;
        return (d * BPS + b - 1) / b;
    }

    function _resetPending(State storage s) private {
        s.pendingCount = 0;
        s.pendingPriceE8 = 0;
        s.pendingRound = 0;
    }
}
