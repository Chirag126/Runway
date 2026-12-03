// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Hedera Schedule Service system contract at 0x16b (HIP-755 / HIP-1215, services v0.68+).
/// Signatures and selectors from docs.hedera.com/evm/hedera-services/system-contracts/schedule-service;
/// the selectors are asserted in test/HssSwapSpike.t.sol.
interface IHederaScheduleService {
    /// 0x6f5bfde8. Schedules `to.call{value}(callData)` to execute at `expirySecond`; the caller pays.
    function scheduleCall(address to, uint256 expirySecond, uint256 gasLimit, uint64 value, bytes memory callData)
        external
        returns (int64 responseCode, address scheduleAddress);

    /// 0xdfb4a999. Whether `expirySecond` can still accept a scheduled call with `gasLimit`.
    function hasScheduleCapacity(uint256 expirySecond, uint256 gasLimit) external view returns (bool hasCapacity);

    /// 0x72d42394. Deletes a schedule this contract created.
    function deleteSchedule(address scheduleAddress) external returns (int64 responseCode);
}

library HederaResponse {
    int64 internal constant SUCCESS = 22;
    address internal constant SCHEDULE_SERVICE = address(0x16b);
}
