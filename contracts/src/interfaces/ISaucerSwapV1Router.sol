// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice SaucerSwapV1RouterV3 (Uniswap V2 naming; "ETH" means HBAR, amounts in tinybar).
/// docs.saucerswap.finance/developers/v1/swap/swap-hbar-for-tokens
interface ISaucerSwapV1Router {
    function swapExactETHForTokens(uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external
        payable
        returns (uint256[] memory amounts);

    /// docs.saucerswap.finance/developers/v1/swap/swap-tokens-for-hbar
    function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline)
        external
        returns (uint256[] memory amounts);

    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory amounts);
}
