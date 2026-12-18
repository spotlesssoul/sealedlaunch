// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {
    IFlapPortal,
    IFlapPortalTypes,
    IFlapStrategy,
    FlapDistribution,
    FlapLauncherRecord
} from "../contracts/flap/IFlapPortal.sol";

/// @notice Minimal ERC20 for local Portal simulation.
contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;

    constructor(uint256 supply) {
        totalSupply = supply;
        balanceOf[msg.sender] = supply;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "bal");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount)
        external
        returns (bool)
    {
        require(balanceOf[from] >= amount, "bal");
        require(allowance[from][msg.sender] >= amount, "allow");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @notice Local stand-in implementing the official Portal interface subset,
///         enforcing the documented rules SealedLaunch relies on:
///         salt locker must be the Launcher, msg.value == poolQuote +
///         creatorBuyQuote, distribution allowance must be fully pulled.
/// @dev This is NOT the real Portal: no DEX pool, no LP burn, no creation
///      floor, no factory enable check. Fork/live testnet proof is separate.
contract MockFlapPortal is IFlapPortal {
    uint256 public constant SALT_LOCK_FEE = 0.001 ether;
    mapping(bytes32 => address) public saltLocker;
    mapping(address => FlapLauncherRecord) internal records;
    address public lastToken;
    uint256 public lastPoolQuote;
    uint256 public lastCreatorBuyQuote;
    uint256 public lastBuyTaxRate;
    uint256 public lastSellTaxRate;
    uint256 public lastAntiFarmerDuration;
    uint256 public lastTaxDuration;

    function lockSalt(bytes32 salt, uint8) external payable {
        require(msg.value == SALT_LOCK_FEE, "fee");
        require(saltLocker[salt] == address(0), "locked");
        saltLocker[salt] = msg.sender;
    }

    function newLauncher(address launcherFactory, bytes calldata data)
        external
        payable
        returns (address launcher)
    {
        (bool ok, bytes memory ret) = launcherFactory.call{value: msg.value}(
            abi.encodeWithSignature("newLauncher(address,bytes)", msg.sender, data)
        );
        require(ok, "factory call failed");
        launcher = abi.decode(ret, (address));
        records[launcher] = FlapLauncherRecord({launcherFactory: launcherFactory});
    }

    function getLauncher(address launcher)
        external
        view
        returns (FlapLauncherRecord memory)
    {
        return records[launcher];
    }

    function launcherFactoryMultiplier(address)
        external
        pure
        returns (bool, uint16)
    {
        return (false, 10000);
    }

    function launchTaxTokenV2(
        IFlapPortalTypes.CreateTaxTokenParams calldata p,
        FlapDistribution calldata distribution,
        IFlapPortalTypes.CreatorBuyParams calldata
    ) external payable returns (address token, address pool) {
        require(saltLocker[p.salt] == msg.sender, "locker != launcher");
        require(msg.value == p.poolQuote + p.creatorBuyQuote, "value mismatch");
        require(p.poolToken + distribution.amount == p.totalSupply, "supply split");
        lastPoolQuote = p.poolQuote;
        lastCreatorBuyQuote = p.creatorBuyQuote;
        lastBuyTaxRate = p.buyTaxRate;
        lastSellTaxRate = p.sellTaxRate;
        lastAntiFarmerDuration = p.antiFarmerDuration;
        lastTaxDuration = p.taxDuration;
        MockToken t = new MockToken(p.totalSupply);
        token = address(t);
        pool = address(0x9001);
        lastToken = token;
        // Pool side stays here (simulated LP), distribution side is pulled
        // by the strategy exactly as the real Portal requires.
        t.approve(distribution.strategy, distribution.amount);
        IFlapStrategy(distribution.strategy).initializeDistribution(
            token, distribution.amount, distribution.configData, p.salt
        );
        require(
            t.allowance(address(this), distribution.strategy) == 0,
            "allowance not fully pulled"
        );
    }
}
