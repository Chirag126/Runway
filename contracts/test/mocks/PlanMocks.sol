// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Schedule Service mock for RunwayPlan tests (etched at 0x16b; storage lives there).
contract PlanMockHSS {
    uint256 public calls;
    int64 public rc;
    bool public noCapacity;
    address public lastTo;
    uint256 public lastExpiry;
    uint256 public lastGas;
    bytes public lastData;
    address public deleted;

    function setRc(int64 v) external { rc = v; }
    function setNoCapacity(bool v) external { noCapacity = v; }

    function scheduleCall(address to, uint256 expirySecond, uint256 gasLimit, uint64, bytes memory callData)
        external
        returns (int64, address)
    {
        calls += 1;
        lastTo = to;
        lastExpiry = expirySecond;
        lastGas = gasLimit;
        lastData = callData;
        return (rc, address(uint160(0x7000 + calls)));
    }

    function hasScheduleCapacity(uint256, uint256) external view returns (bool) {
        return !noCapacity;
    }

    function deleteSchedule(address s) external returns (int64) {
        deleted = s;
        return 22;
    }
}
