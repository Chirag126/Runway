// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IHederaTokenService} from "../../src/interfaces/IHederaTokenService.sol";

contract MockFeed {
    uint8 public decimals = 8;
    uint80 public round;
    int256 public answer;
    uint256 public updatedAt;
    bool public broken;

    function set(uint80 r, int256 a, uint256 t) external {
        round = r;
        answer = a;
        updatedAt = t;
    }

    function setDecimals(uint8 d) external { decimals = d; }
    function setBroken(bool b) external { broken = b; }

    function description() external pure returns (string memory) { return "HBAR / USD"; }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        require(!broken, "feed down");
        return (round, answer, updatedAt, updatedAt, round);
    }
}

contract MockPair {
    address public token0;
    uint112 public r0;
    uint112 public r1;

    constructor(address t0) { token0 = t0; }

    function setReserves(uint112 a, uint112 b) external { r0 = a; r1 = b; }

    function getReserves() external view returns (uint112, uint112, uint32) { return (r0, r1, 0); }
}

contract MockGuardRouter {
    uint256 public quoteOverride; // 0 = derive from rate
    uint256 public rateUsdc6PerHbar; // usdc6 out per 1 HBAR (1e8 tinybar)
    uint256 public swaps;
    uint256 public lastValue;
    uint256 public lastMinOut;
    address public lastTo;
    address public lastPath0;
    address public lastPath1;

    function setRate(uint256 r) external { rateUsdc6PerHbar = r; }
    function setQuoteOverride(uint256 q) external { quoteOverride = q; }

    function _out(uint256 amountIn) internal view returns (uint256) {
        return quoteOverride != 0 ? quoteOverride : (amountIn * rateUsdc6PerHbar) / 1e8;
    }

    function getAmountsOut(uint256 amountIn, address[] calldata) external view returns (uint256[] memory a) {
        a = new uint256[](2);
        a[0] = amountIn;
        a[1] = _out(amountIn);
    }

    function swapExactETHForTokens(uint256 amountOutMin, address[] calldata path, address to, uint256)
        external
        payable
        returns (uint256[] memory a)
    {
        uint256 out = _out(msg.value);
        require(out >= amountOutMin, "INSUFFICIENT_OUTPUT_AMOUNT");
        swaps += 1;
        lastValue = msg.value;
        lastMinOut = amountOutMin;
        lastTo = to;
        lastPath0 = path[0];
        lastPath1 = path[1];
        a = new uint256[](2);
        a[0] = msg.value;
        a[1] = out;
    }
}

/// Etched at 0x167. Records the last HBAR transfer list; cannot move real balances (tests use vm.deal).
contract MockHTS {
    int64 public rc;
    uint256 public calls;
    address public fromAcct;
    int64 public fromAmount;
    bool public fromApproval;
    address public toAcct;
    int64 public toAmount;

    function setRc(int64 v) external { rc = v; }

    function cryptoTransfer(
        IHederaTokenService.TransferList memory list,
        IHederaTokenService.TokenTransferList[] memory
    ) external returns (int64) {
        calls += 1;
        fromAcct = list.transfers[0].accountID;
        fromAmount = list.transfers[0].amount;
        fromApproval = list.transfers[0].isApproval;
        toAcct = list.transfers[1].accountID;
        toAmount = list.transfers[1].amount;
        return rc;
    }
}
