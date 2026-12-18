// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "../contracts/SealedLaunch.sol";

/// @notice Test-only concrete subclass. The production subclass must wire
///         {_launchHook} to the real Flap Portal call (launchTaxTokenV2)
///         against the official Flap ABI; here the hook simply records the
///         amount and forwards it to the creator so tests can assert the
///         exact proceeds handed off.
contract SealedLaunchMock is SealedLaunch {
    uint256 public hookAmount;
    uint256 public hookCalls;

    constructor(
        uint256 ticketDeposit_,
        uint256 tokenSupply_,
        uint256 reservePrice_,
        uint256 capPerAddress_,
        uint256 minimumRaise_,
        uint64 commitDuration,
        uint64 revealDuration
    )
        SealedLaunch(
            ticketDeposit_,
            tokenSupply_,
            reservePrice_,
            capPerAddress_,
            minimumRaise_,
            commitDuration,
            revealDuration
        )
    {}

    function _launchHook(uint256 amount) internal override {
        hookAmount = amount;
        hookCalls++;
        (bool ok, ) = creator.call{value: amount}("");
        require(ok, "hook transfer failed");
    }
}

/// @notice Test-only participant contract for refund-receiver paths:
///         can reject ETH, and can attempt reentrancy on receipt.
contract RefundReceiver {
    bool public accept;
    bool public reenter;
    uint256 public received;
    uint256 public reentryAttempts;
    bool public reentrySucceeded;

    constructor(bool accept_, bool reenter_) payable {
        accept = accept_;
        reenter = reenter_;
    }

    function setAccept(bool accept_) external {
        accept = accept_;
    }

    function commitTo(address auction, bytes32 commitment, uint256 ticket)
        external
    {
        SealedLaunch(auction).commit{value: ticket}(commitment);
    }

    function revealOn(
        address auction,
        uint256 bid,
        uint256 maxPrice,
        bytes32 salt
    ) external {
        SealedLaunch(auction).reveal{value: bid}(bid, maxPrice, salt);
    }

    function claim(address auction) external {
        SealedLaunch(auction).claimRefund();
    }

    function claimTo(address auction, address recipient) external {
        SealedLaunch(auction).claimRefundTo(payable(recipient));
    }

    receive() external payable {
        if (!accept) revert("rejecting ETH");
        received += msg.value;
        if (reenter && reentryAttempts == 0) {
            reentryAttempts++;
            try SealedLaunch(msg.sender).claimRefund() {
                reentrySucceeded = true;
            } catch {}
            try SealedLaunch(msg.sender).claimRefundTo(payable(address(this))) {
                reentrySucceeded = true;
            } catch {}
        }
    }
}
