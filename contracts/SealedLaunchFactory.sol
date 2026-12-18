// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {SealedLaunchFlap, SealedLaunchConfig} from "./SealedLaunchFlap.sol";
import {
    IFlapLauncherFactory,
    FlapLauncherDataSchema,
    FlapFieldDescriptor
} from "./flap/IFlapPortal.sol";

/// @title SealedLaunchFactory — Flap Pool Launch Launcher factory (lf-v1).
/// @notice Portal-only `newLauncher`: decodes `SealedLaunchConfig`, clones
///         the SealedLaunchFlap implementation (EIP-1167) and initializes
///         the clone atomically, forwarding the salt-lock fee so the
///         Launcher locks its own salt. Clones are immutable (fixed
///         implementation, no beacon), so the Guardian upgrade path
///         reverts — permitted by the official LauncherFactoryBase for
///         immutable factories.
/// @dev The auction base records this factory as `creator`, so triggering
///      `launch()` is routed through `launchAuction`, gated to the human
///      creator recorded at creation.
contract SealedLaunchFactory is IFlapLauncherFactory {
    address public immutable hub;
    address public immutable guardian;
    address public immutable implementation;
    mapping(address => address) public creatorOf;

    event SealedLauncherCreated(
        address indexed factory,
        address indexed launcher,
        address indexed creator,
        bytes32 launchSalt
    );

    error NotHub(address caller);
    error NotGuardian(address caller);
    error NotCreator();
    error ImmutableLaunchers();
    error ZeroAddress();

    modifier onlyHub() {
        if (msg.sender != hub) revert NotHub(msg.sender);
        _;
    }

    modifier onlyGuardian() {
        if (msg.sender != guardian) revert NotGuardian(msg.sender);
        _;
    }

    /// @param hub_ Pool Launch Portal (BSC testnet 97 / BNB Chain 56:
    ///        0x000042108465206185A077Edc3F3fd2b49060000).
    /// @param guardian_ Flap Guardian for the chain (testnet:
    ///        0x00004d58290854c5E9880F4b5B1993c6Ad8b0000 per official
    ///        LaunchVaultAddresses).
    /// @param implementation_ Deployed SealedLaunchFlap implementation
    ///        (locked against direct initialization); each Launcher is
    ///        an EIP-1167 clone of it.
    constructor(address hub_, address guardian_, address implementation_) {
        if (
            hub_ == address(0) || guardian_ == address(0) ||
            implementation_ == address(0)
        ) {
            revert ZeroAddress();
        }
        hub = hub_;
        guardian = guardian_;
        implementation = implementation_;
    }

    function factorySpecVersion() external pure override returns (string memory) {
        return "lf-v1";
    }

    /// @notice Called by the Portal only; `data` is abi.encode(SealedLaunchConfig)
    ///         and `msg.value` is the salt-lock fee forwarded to the Launcher.
    function newLauncher(address creator, bytes calldata data)
        external
        payable
        override
        onlyHub
        returns (address launcher)
    {
        SealedLaunchConfig memory config = abi.decode(data, (SealedLaunchConfig));
        launcher = _clone(implementation);
        SealedLaunchFlap(launcher).initialize{value: msg.value}(
            hub, creator, config
        );
        creatorOf[launcher] = creator;
        emit SealedLauncherCreated(address(this), launcher, creator, config.salt);
    }

    /// @dev Minimal EIP-1167 clone deployment.
    function _clone(address impl) internal returns (address instance) {
        bytes memory bytecode = abi.encodePacked(
            hex"3d602d80600a3d3981f3363d3d373d3d3d363d73",
            impl,
            hex"5af43d82803e903d91602b57fd5bf3"
        );
        assembly {
            instance := create(0, add(bytecode, 0x20), mload(bytecode))
        }
        if (instance == address(0)) revert ZeroAddress();
    }

    /// @notice Human creator triggers the Portal launch of their auction.
    function launchAuction(address launcher) external {
        if (creatorOf[launcher] != msg.sender) revert NotCreator();
        SealedLaunchFlap(launcher).launch();
    }

    /// @notice Immutable Launchers: no upgrade path.
    function upgradeVaultImplementation(address)
        external
        view
        override
        onlyGuardian
    {
        revert ImmutableLaunchers();
    }

    function launcherDataSchema()
        external
        pure
        override
        returns (FlapLauncherDataSchema memory schema)
    {
        schema.description =
            "Sealed-bid fair launch: commit-reveal uniform-price auction. "
            "Bid size and max price are private during commit; participant "
            "addresses are visible and bids open at reveal (not anonymous). "
            "Quote is native BNB or an 18-decimal ERC20 enabled on the Portal. "
            "Proceeds seed the Flap pool; winners claim their allocation.";
        schema.isArray = false;
        FlapFieldDescriptor[] memory f = new FlapFieldDescriptor[](16);
        f[0] = _field("name", "string", "Token name", 0);
        f[1] = _field("symbol", "string", "Token symbol", 0);
        f[2] = _field("meta", "string", "Metadata URI", 0);
        f[3] = _field("quoteToken", "address", "Quote asset: zero address = native BNB; otherwise an 18-decimal ERC20 enabled on the Portal (amounts below are in quote base units)", 0);
        f[4] = _field("salt", "bytes32", "CREATE2 salt; token address must end in 0x7777", 0);
        f[5] = _field("auctionSupply", "uint256", "Token supply sold in the auction; pool side is derived from the clearing price at launch", 18);
        f[6] = _field("minimumRaise", "uint256", "Minimum proceeds to launch (quote units); below it the auction cancels with full refunds", 18);
        f[7] = _field("ticketDeposit", "uint256", "Fixed commit ticket (quote units); revealed bids capped at 100x ticket", 18);
        f[8] = _field("reservePrice", "uint256", "Reserve price, quote base units per token", 18);
        f[9] = _field("capPerAddress", "uint256", "Max allocation per address", 18);
        f[10] = _field("commitDuration", "uint256", "Commit window, seconds", 0);
        f[11] = _field("revealDuration", "uint256", "Reveal window, seconds", 0);
        f[12] = _field("buyTaxRate", "uint256", "Buy tax, bps, max 1000 (10%)", 0);
        f[13] = _field("sellTaxRate", "uint256", "Sell tax, bps, max 1000 (10%)", 0);
        f[14] = _field("antiFarmerDuration", "uint256", "Anti-farmer window, seconds, max 7 days", 0);
        f[15] = _field("taxDuration", "uint256", "Tax duration, seconds, max 90 days; non-zero while any tax is set", 0);
        schema.fields = f;
    }

    function _field(
        string memory name,
        string memory fieldType,
        string memory description,
        uint8 decimals
    ) internal pure returns (FlapFieldDescriptor memory) {
        return FlapFieldDescriptor({
            name: name,
            fieldType: fieldType,
            description: description,
            decimals: decimals
        });
    }
}
