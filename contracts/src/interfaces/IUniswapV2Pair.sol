// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// SaucerSwap V1 pair subset (Uniswap V2 style).
interface IUniswapV2Pair {
    function token0() external view returns (address);
    function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast);
}
