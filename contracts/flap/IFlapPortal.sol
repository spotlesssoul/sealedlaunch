// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice Flap Pool Launch Portal interface subset used by SealedLaunch.
/// @dev Struct layouts and function signatures transcribed from the official
///      Flap example repository `flap-sh/FlapPoolLaunchVaultExample`
///      (`src/flap/IPortal.sol`, `src/flap/Distribution.sol`,
///      `src/flap/IStrategy.sol`, `src/flap/ILauncher.sol`,
///      `src/flap/IVaultSchemas.sol`), read 2026-12-18. The Portal proxy is
///      0x000042108465206185A077Edc3F3fd2b49060000 on BNB Chain (56) and
///      BNB Chain Testnet (97). Do not reorder struct fields: ABI encoding
///      must match the deployed Portal.
interface IFlapPortalTypes {
    enum LaunchKind {
        DIRECT_V2_POOL_TAX
    }

    enum FeeSlotType {
        NONE,
        DEFLATION,
        LP_BPS,
        MARKETING,
        VAULT,
        DIVIDEND
    }

    struct FeeConfig {
        FeeSlotType feeType;
        uint16 bps;
        bytes configData;
    }

    struct FeeConfigDividend {
        address dividendToken;
        uint256 minimumShareBalance;
    }

    struct CreateTaxTokenParams {
        string name;
        string symbol;
        string meta;
        uint256 totalSupply;
        bytes32 salt;
        address quoteToken; // address(0) = native BNB
        uint8 dexId;
        uint256 poolQuote;
        uint256 poolToken;
        uint16 buyTaxRate;
        uint16 sellTaxRate;
        uint32 taxDuration;
        uint32 antiFarmerDuration;
        FeeConfig[] feeConfigs; // non-NONE bps must sum to 10000
        uint8 antiSniperMode;
        uint32 exemptWindow;
        address[] exemptAddrs;
        uint256 creatorBuyQuote; // SealedLaunch always sets 0
        bytes32 extensionID;
        bytes extensionData;
        address commissionReceiver;
    }

    struct CreatorBuyParams {
        uint256 minOutputAmount;
        bytes permitData;
    }
}

enum FlapDistributionTarget {
    NONE,
    EXPLICIT,
    VAULT
}

struct FlapDistribution {
    FlapDistributionTarget target;
    address strategy;
    uint128 amount;
    bytes configData;
}

struct FlapLauncherRecord {
    address launcherFactory;
}

struct FlapFieldDescriptor {
    string name;
    string fieldType;
    string description;
    uint8 decimals;
}

struct FlapLauncherDataSchema {
    string description;
    FlapFieldDescriptor[] fields;
    bool isArray;
}

interface IFlapPortal {
    function SALT_LOCK_FEE() external view returns (uint256);
    function lockSalt(bytes32 salt, uint8 kind) external payable;
    function launchTaxTokenV2(
        IFlapPortalTypes.CreateTaxTokenParams calldata p,
        FlapDistribution calldata distribution,
        IFlapPortalTypes.CreatorBuyParams calldata creatorBuy
    ) external payable returns (address token, address pool);
    function newLauncher(address launcherFactory, bytes calldata data)
        external
        payable
        returns (address launcher);
    function getLauncher(address launcher)
        external
        view
        returns (FlapLauncherRecord memory record);
    function launcherFactoryMultiplier(address factory)
        external
        view
        returns (bool enabled, uint16 multiplierBps);
    /// @notice Whether the (kind, quoteToken) pair is enabled for Pool
    ///         Launch, and the quote token's USD price (1e18 fixed
    ///         point) the Portal uses for the creation/graduation
    ///         floors. kind 0 = DIRECT_V2_POOL_TAX.
    function launchQuoteConfig(uint8 kind, address quoteToken)
        external
        view
        returns (bool enabled, uint256 quotePriceUsd);
    /// @notice True when creation with this quote token is switched off
    ///         even if the pair is enabled.
    function quoteTokenCreationDisabled(address quoteToken)
        external
        view
        returns (bool);
}

/// @notice Portal distribution callback: Portal approves `amount` of
///         `token` to the strategy, which must pull all of it.
interface IFlapStrategy {
    event FlapDistributionInitialized(address token, uint256 amount);
    function initializeDistribution(
        address token,
        uint256 amount,
        bytes calldata configData,
        bytes32 salt
    ) external;
}

/// @notice Factory surface the Portal calls (spec "lf-v1").
interface IFlapLauncherFactory {
    function newLauncher(address creator, bytes calldata data)
        external
        payable
        returns (address launcher);
    function factorySpecVersion() external pure returns (string memory);
    function launcherDataSchema()
        external
        pure
        returns (FlapLauncherDataSchema memory);
    function upgradeVaultImplementation(address newImplementation) external;
}

interface IFlapLauncherDescription {
    function description() external view returns (string memory);
}

interface IERC20Minimal {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount)
        external
        returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function allowance(address owner, address spender)
        external
        view
        returns (uint256);
    function balanceOf(address account) external view returns (uint256);
    function decimals() external view returns (uint8);
}
