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
        address quoteToken_,
        uint256 ticketDeposit_,
        uint256 tokenSupply_,
        uint256 reservePrice_,
        uint256 capPerAddress_,
        uint256 minimumRaise_,
        uint64 commitDuration,
        uint64 revealDuration
    ) {
        _initAuction(
            quoteToken_,
            ticketDeposit_,
            tokenSupply_,
            reservePrice_,
            capPerAddress_,
            minimumRaise_,
            commitDuration,
            revealDuration
        );
    }

    function _launchHook(uint256 amount) internal override {
        hookAmount = amount;
        hookCalls++;
        if (quoteToken == address(0)) {
            (bool ok, ) = creator.call{value: amount}("");
            require(ok, "hook transfer failed");
        } else {
            require(
                IQuoteToken(quoteToken).transfer(creator, amount),
                "hook transfer failed"
            );
        }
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

    // ERC20-quote participant helpers: approve + commit/reveal with no
    // native value, exactly as an ERC20 bidder contract would.
    function commitERC20(
        address auction,
        address quote,
        bytes32 commitment,
        uint256 ticket
    ) external {
        require(IQuoteToken(quote).approve(auction, ticket), "approve");
        SealedLaunch(auction).commit(commitment);
    }

    function revealERC20(
        address auction,
        address quote,
        uint256 bid,
        uint256 maxPrice,
        bytes32 salt
    ) external {
        require(IQuoteToken(quote).approve(auction, bid), "approve");
        SealedLaunch(auction).reveal(bid, maxPrice, salt);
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

/// @notice Test-only ERC20 quote token with configurable decimals,
///         fee-on-transfer, false-return mode, and a reentry attempt
///         hook, for dual-quote negative tests.
contract MockQuoteToken {
    uint8 public decimals;
    uint256 public feeBps;
    bool public falseReturn;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    address public reenterAuction;
    uint256 public reentryAttempts;
    bool public reentrySucceeded;

    constructor(uint8 decimals_, uint256 feeBps_) {
        decimals = decimals_;
        feeBps = feeBps_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setFalseReturn(bool v) external {
        falseReturn = v;
    }

    function setReenterAuction(address auction) external {
        reenterAuction = auction;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        if (falseReturn) return false;
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        if (falseReturn) return false;
        _move(msg.sender, to, amount);
        _maybeReenter(msg.sender);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount)
        external
        returns (bool)
    {
        if (falseReturn) return false;
        require(allowance[from][msg.sender] >= amount, "allow");
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) internal {
        require(balanceOf[from] >= amount, "bal");
        uint256 fee = (amount * feeBps) / 10000;
        balanceOf[from] -= amount;
        balanceOf[to] += amount - fee;
    }

    function _maybeReenter(address from) internal {
        if (reenterAuction != address(0) && from == reenterAuction &&
            reentryAttempts == 0) {
            reentryAttempts++;
            try SealedLaunch(reenterAuction).claimRefund() {
                reentrySucceeded = true;
            } catch {}
        }
    }
}
