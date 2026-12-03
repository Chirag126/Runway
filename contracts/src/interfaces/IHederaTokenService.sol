// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Hedera Token Service system contract (0x167) subset: cryptoTransfer with approval flags, which
/// lets a contract spend an HBAR allowance granted to it (HIP-336 allowances).
/// Selector of cryptoTransfer: 0x0e71804f (checked in tests).
interface IHederaTokenService {
    struct AccountAmount {
        address accountID;
        int64 amount;
        bool isApproval;
    }

    struct NftTransfer {
        address senderAccountID;
        address receiverAccountID;
        int64 serialNumber;
        bool isApproval;
    }

    struct TokenTransferList {
        address token;
        AccountAmount[] transfers;
        NftTransfer[] nftTransfers;
    }

    struct TransferList {
        AccountAmount[] transfers;
    }

    function cryptoTransfer(TransferList memory transferList, TokenTransferList[] memory tokenTransfers)
        external
        returns (int64 responseCode);
}
