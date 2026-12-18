// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {SealedLaunch} from "./SealedLaunch.sol";
import {
    IFlapPortal,
    IFlapPortalTypes,
    IFlapStrategy,
    IFlapLauncherDescription,
    FlapDistribution,
    FlapDistributionTarget,
    IERC20Minimal
} from "./flap/IFlapPortal.sol";

/// @notice Creator payload passed to `Portal.newLauncher(factory, data)`.
/// @param quoteToken Quote asset: address(0) = native BNB; otherwise an
///        18-decimal ERC20 whose (DIRECT_V2_POOL_TAX, quoteToken) pair
///        is enabled on the Portal and not creation-disabled (checked
///        at creation, before the salt-lock fee is spent). All amounts
///        (ticket, bids, minimumRaise, reservePrice) are denominated in
///        quote base units. Fee-on-transfer tokens are rejected by
///        exact balance-delta checks; rebasing tokens are not
///        supported and a paused/blacklisting quote token can block
///        deposits/refunds.
/// @param salt CREATE2 launch salt; must be vanity-mined so the predicted
///        token address ends in 0x7777 (Portal `lockSalt` rejects others).
/// @param auctionSupply Token supply sold in the auction (18 decimals),
///        returned to the Launcher via Distribution for winner claims.
/// @param minimumRaise Minimum proceeds to launch; set >= the Portal
///        creation floor. Below it the auction cancels at finalize and
///        every participant refunds in full (bid + ticket).
/// @param buyTaxRate/sellTaxRate Pool taxes in bps, each bounded by
///        MAX_TAX_BPS (1000 = 10%). Unbounded creator taxes would make
///        the effective pool price diverge arbitrarily from the auction
///        clearing price, so out-of-bound configs revert at creation.
/// @param antiFarmerDuration/taxDuration Explicit Portal durations,
///        bounded by MAX_ANTI_FARMER_DURATION (7 days) and
///        MAX_TAX_DURATION (90 days); taxDuration must be non-zero while
///        either tax rate is non-zero. While taxes or the anti-farmer
///        window apply, effective pool price != clearing price.
/// @dev There is deliberately NO preset poolToken: at launch
///      `poolToken = proceeds * 1e18 / clearingPrice` is derived, so the
///      pool opening price (poolQuote / poolToken) equals the auction
///      clearing price up to integer rounding (< 1 wei-token unit).
///      Total supply is therefore `auctionSupply + poolToken`, known
///      only at launch. A preset poolToken would open the pool at an
///      unrelated price and hand first-block arbitrage to snipers.
struct SealedLaunchConfig {
    string name;
    string symbol;
    string meta;
    address quoteToken;
    bytes32 salt;
    uint256 auctionSupply;
    uint256 minimumRaise;
    uint256 ticketDeposit;
    uint256 reservePrice;
    uint256 capPerAddress;
    uint64 commitDuration;
    uint64 revealDuration;
    uint16 buyTaxRate;
    uint16 sellTaxRate;
    uint32 antiFarmerDuration;
    uint32 taxDuration;
}

/// @title SealedLaunchFlap — SealedLaunch auction as a Flap Pool Launch
///        Launcher (concrete subclass).
/// @notice Wiring, following the official Flap MintLauncher reference flow:
///         1. Construction locks the launch salt FROM THIS CONTRACT
///            (Portal requires locker == Launcher), paying SALT_LOCK_FEE
///            forwarded through Portal -> Factory -> here.
///         2. Commit/reveal/finalize run exactly as the locked auction
///            design (see SealedLaunch). Privacy claim unchanged: bid
///            size + max price private during commit; addresses visible;
///            bids public at reveal; NOT anonymous, NOT anti-Sybil.
///         3. `launch()` (via factory, creator-gated) calls
///            `Portal.launchTaxTokenV2` with `poolQuote = proceeds`
///            and `creatorBuyQuote = 0` — native mode sends
///            `value: proceeds`, ERC20 mode approves the Portal for
///            exactly `proceeds` and sends `value: 0` — and routes the
///            auction supply back here via Distribution EXPLICIT.
///         4. Portal calls `initializeDistribution`; this contract pulls
///            the full approved amount. Winners then `claimTokens()`
///            for exactly their auction allocation.
/// @dev Each Launcher is an EIP-1167 clone of one implementation,
///      initialized atomically by the factory (the implementation
///      itself is locked). Clones are immutable — no beacon, no
///      upgrade path; `upgradeVaultImplementation` on the factory
///      reverts, which the official factory base permits for immutable
///      Launchers. The auction base records `creator` as the factory;
///      the human creator is `auctionCreator` here and the factory
///      enforces it before triggering `launch()`. Clone deployment
///      also keeps the factory under the EIP-170 code-size limit:
///      embedding the full Launcher creation code in the factory
///      exceeded 24,576 bytes once dual-quote support was added.
contract SealedLaunchFlap is
    SealedLaunch,
    IFlapStrategy,
    IFlapLauncherDescription
{
    address public hub;
    address public auctionCreator;
    bytes32 public launchSalt;
    /// @notice Derived at launch: proceeds * 1e18 / clearingPrice.
    uint256 public poolToken;
    /// @notice auctionSupply + poolToken, set at launch.
    uint256 public totalSupply;
    uint16 public buyTaxRate;
    uint16 public sellTaxRate;
    uint32 public antiFarmerDuration;
    uint32 public taxDuration;
    /// @notice Hard config bounds (Medium 6): taxes and durations are
    ///         declared, bounded parameters, never free creator config.
    uint16 public constant MAX_TAX_BPS = 1000; // 10% each side
    uint32 public constant MAX_ANTI_FARMER_DURATION = 7 days;
    uint32 public constant MAX_TAX_DURATION = 90 days;

    string public tokenName;
    string public tokenSymbol;
    string public tokenMeta;

    address public token;
    address public pool;
    bool internal launching;
    bool internal distributionInitialized;
    mapping(address => uint256) public tokensClaimed;
    bool public leftoverClaimed;
    bool internal _flapInitialized;

    event PortalLaunched(
        address indexed token,
        address indexed pool,
        uint256 poolQuote,
        uint256 poolToken
    );
    event TokensClaimed(address indexed winner, uint256 amount);
    event LeftoverClaimed(address indexed creator, uint256 amount);

    error InvalidConfig();
    error NotHub(address caller);
    error UnauthorizedDistribution();
    error DistributionNotReady();
    error ZeroProceeds();

    modifier onlyHub() {
        if (msg.sender != hub) revert NotHub(msg.sender);
        _;
    }

    /// @dev Locks the implementation itself; clones initialize once.
    constructor() {
        _flapInitialized = true;
        _auctionInitialized = true;
    }

    /// @notice Initialize a fresh EIP-1167 clone. Called by the factory
    ///         atomically in the Portal creation transaction.
    /// @param hub_ Flap Pool Launch Portal (BSC testnet:
    ///        0x000042108465206185A077Edc3F3fd2b49060000).
    /// @dev `msg.value` must be exactly the Portal salt-lock fee, forwarded
    ///      by the factory; the Launcher pays it itself so the lock is
    ///      recorded against this contract. The auction base records
    ///      the factory (msg.sender here) as `creator`, so triggering
    ///      `launch()` routes through the factory's creator gate.
    function initialize(
        address hub_,
        address auctionCreator_,
        SealedLaunchConfig memory c
    ) external payable {
        if (_flapInitialized) revert InvalidConfig();
        _flapInitialized = true;
        _initAuction(
            c.quoteToken,
            c.ticketDeposit,
            c.auctionSupply,
            c.reservePrice,
            c.capPerAddress,
            c.minimumRaise,
            c.commitDuration,
            c.revealDuration
        );
        if (
            hub_ == address(0) || auctionCreator_ == address(0) ||
            c.salt == bytes32(0) || c.auctionSupply == 0 ||
            c.auctionSupply > type(uint128).max || c.minimumRaise == 0 ||
            c.buyTaxRate > MAX_TAX_BPS || c.sellTaxRate > MAX_TAX_BPS ||
            c.antiFarmerDuration > MAX_ANTI_FARMER_DURATION ||
            c.taxDuration > MAX_TAX_DURATION ||
            ((c.buyTaxRate > 0 || c.sellTaxRate > 0) && c.taxDuration == 0) ||
            !_validText(c.name, 64) || !_validText(c.symbol, 16) ||
            !_validText(c.meta, 512)
        ) revert InvalidConfig();
        hub = hub_;
        auctionCreator = auctionCreator_;
        launchSalt = c.salt;
        // poolToken/totalSupply stay 0 until launch derives them.
        buyTaxRate = c.buyTaxRate;
        sellTaxRate = c.sellTaxRate;
        antiFarmerDuration = c.antiFarmerDuration;
        taxDuration = c.taxDuration;
        tokenName = c.name;
        tokenSymbol = c.symbol;
        tokenMeta = c.meta;

        // Quote pair must be enabled (and not creation-disabled) on the
        // Portal before the salt-lock fee is spent. _initAuction already
        // enforced 18 decimals for ERC20 mode.
        (bool quoteEnabled, ) = IFlapPortal(hub_).launchQuoteConfig(
            uint8(IFlapPortalTypes.LaunchKind.DIRECT_V2_POOL_TAX), c.quoteToken
        );
        if (
            !quoteEnabled ||
            IFlapPortal(hub_).quoteTokenCreationDisabled(c.quoteToken)
        ) revert InvalidConfig();

        uint256 fee = IFlapPortal(hub_).SALT_LOCK_FEE();
        if (msg.value != fee) revert InvalidConfig();
        IFlapPortal(hub_).lockSalt{value: fee}(
            c.salt, uint8(IFlapPortalTypes.LaunchKind.DIRECT_V2_POOL_TAX)
        );
    }

    /// @notice v1 JSON display data the Portal reads at creation.
    function description() external view override returns (string memory) {
        return string.concat(
            '{"v":1,"name":"',
            _escapeJson(tokenName),
            '","symbol":"',
            _escapeJson(tokenSymbol),
            '","quoteToken":"',
            _addressHex(quoteToken),
            '","targetRaise":"',
            _toString(minimumRaise),
            '","poolTokenRatio":"',
            _toString(_poolTokenRatio()),
            '",'
            '"titleZh":"Sealed-bid fair launch",'
            '"titleEn":"Sealed-bid fair launch",'
            '"summaryZh":"\u5bc6\u5c01\u6295\u6807\u7edf\u4e00\u4ef7\u683c\u62cd\u5356\uff08commit-reveal\uff09\uff1a\u51fa\u4ef7\u91d1\u989d\u4e0e\u6700\u9ad8\u4ef7\u5728\u63d0\u4ea4\u9636\u6bb5\u4fdd\u5bc6\uff0c\u53c2\u4e0e\u8005\u5730\u5740\u53ef\u89c1\uff0c\u51fa\u4ef7\u5728\u63ed\u793a\u65f6\u516c\u5f00\u3002\u975e\u533f\u540d\u53c2\u4e0e\u3002",',
            '"summaryEn":"Commit-reveal uniform-price auction; bid size and '
            'max price are private during commit, participant addresses are '
            'visible, and bids become public at reveal. Not anonymous '
            'participation."}'
        );
    }

    /// @dev Concrete launch step: proceeds become the pool quote side.
    function _launchHook(uint256 amount) internal override {
        if (amount == 0) revert ZeroProceeds();
        // Derive the pool token side from the clearing price so the pool
        // opens AT the clearing price: opening = amount / poolToken
        // (wei per whole token) == clearingPrice within integer rounding
        // (poolToken is floored, so opening >= clearing by < 1 part in
        // poolToken). No preset, no first-block arbitrage gap.
        uint256 derivedPoolToken = (amount * SCALE) / clearingPrice;
        if (derivedPoolToken == 0) revert ZeroProceeds();
        poolToken = derivedPoolToken;
        totalSupply = tokenSupply + derivedPoolToken;
        IFlapPortalTypes.CreateTaxTokenParams memory p;
        p.name = tokenName;
        p.symbol = tokenSymbol;
        p.meta = tokenMeta;
        p.totalSupply = totalSupply;
        p.salt = launchSalt;
        p.quoteToken = quoteToken; // address(0) = native BNB
        p.dexId = 0;
        p.poolQuote = amount;
        p.poolToken = poolToken;
        p.buyTaxRate = buyTaxRate;
        p.sellTaxRate = sellTaxRate;
        p.taxDuration = taxDuration;
        p.antiFarmerDuration = antiFarmerDuration;
        p.feeConfigs = _feeConfigs();
        p.antiSniperMode = 0;
        p.exemptWindow = 0;
        p.exemptAddrs = new address[](0);
        p.creatorBuyQuote = 0; // no creator first-buy, by design
        p.extensionID = bytes32(0);
        p.extensionData = "";
        p.commissionReceiver = address(0);

        FlapDistribution memory dist = FlapDistribution({
            target: FlapDistributionTarget.EXPLICIT,
            strategy: address(this),
            amount: uint128(tokenSupply), // auction supply returns here
            configData: ""
        });
        IFlapPortalTypes.CreatorBuyParams memory creatorBuy;

        launching = true;
        address token_;
        address pool_;
        if (quoteToken == address(0)) {
            (token_, pool_) =
                IFlapPortal(hub).launchTaxTokenV2{value: amount}(p, dist, creatorBuy);
        } else {
            // ERC20 quote: approve the Portal for exactly the proceeds
            // and send no native value. Any pre-existing allowance is
            // reset first (some tokens reject non-zero -> non-zero
            // approve), and the allowance must be back to zero after
            // the launch so the Portal can never pull refund funds.
            IERC20Minimal quote = IERC20Minimal(quoteToken);
            if (quote.allowance(address(this), hub) != 0) {
                if (!quote.approve(hub, 0)) revert TransferFailed();
            }
            if (!quote.approve(hub, amount)) revert TransferFailed();
            (token_, pool_) =
                IFlapPortal(hub).launchTaxTokenV2{value: 0}(p, dist, creatorBuy);
            if (quote.allowance(address(this), hub) != 0) {
                if (!quote.approve(hub, 0)) revert TransferFailed();
                if (quote.allowance(address(this), hub) != 0) {
                    revert TransferFailed();
                }
            }
        }
        launching = false;

        token = token_;
        pool = pool_;
        emit PortalLaunched(token_, pool_, amount, derivedPoolToken);
    }

    /// @inheritdoc IFlapStrategy
    /// @dev Portal callback inside the launch call; must pull all approved.
    function initializeDistribution(
        address token_,
        uint256 amount,
        bytes calldata,
        bytes32
    ) external override onlyHub {
        if (!launching || distributionInitialized) {
            revert UnauthorizedDistribution();
        }
        if (token_ == address(0) || amount != tokenSupply) {
            revert InvalidConfig();
        }
        distributionInitialized = true;
        token = token_;
        if (!IERC20Minimal(token_).transferFrom(msg.sender, address(this), amount)) {
            revert TransferFailed();
        }
        emit FlapDistributionInitialized(token_, amount);
    }

    /// @notice Winner claims exactly their auction allocation.
    function claimTokens() external nonReentrant {
        if (!distributionInitialized) revert DistributionNotReady();
        uint256 entitled = participantOf[msg.sender].allocation;
        uint256 amount = entitled - tokensClaimed[msg.sender];
        if (amount == 0) revert NothingToClaim();
        tokensClaimed[msg.sender] = entitled;
        if (!IERC20Minimal(token).transfer(msg.sender, amount)) {
            revert TransferFailed();
        }
        emit TokensClaimed(msg.sender, amount);
    }

    /// @notice Creator reclaims only the unallocated remainder
    ///         (tokenSupply - totalAllocated); winner allocations are
    ///         never touched.
    function claimLeftover() external nonReentrant {
        if (msg.sender != auctionCreator) revert NotCreator();
        if (!distributionInitialized || leftoverClaimed) {
            revert DistributionNotReady();
        }
        leftoverClaimed = true;
        uint256 amount = tokenSupply - totalAllocated;
        if (amount > 0 && !IERC20Minimal(token).transfer(msg.sender, amount)) {
            revert TransferFailed();
        }
        emit LeftoverClaimed(msg.sender, amount);
    }

    /// @dev Share of total supply that goes into the pool, 1e18 fixed
    ///      point, for the description JSON. After launch this is exact
    ///      (poolToken / totalSupply). Before launch poolToken is
    ///      derived from the actual clearing price, so the description
    ///      reports the planned share at the target raise clearing at
    ///      the reserve price: pool = minimumRaise / reservePrice.
    function _poolTokenRatio() internal view returns (uint256) {
        if (totalSupply > 0) return _ratio(poolToken, totalSupply);
        uint256 plannedPool = (minimumRaise / reservePrice) * SCALE +
            ((minimumRaise % reservePrice) * SCALE) / reservePrice;
        return _ratio(plannedPool, tokenSupply + plannedPool);
    }

    /// @dev part / whole in 1e18 fixed point without overflow for the
    ///      reachable magnitudes (display precision is enough here).
    function _ratio(uint256 part, uint256 whole) internal pure returns (uint256) {
        uint256 scaledWhole = whole / SCALE;
        if (scaledWhole == 0) return (part * SCALE) / whole;
        return part / scaledWhole;
    }

    /// @dev Lowercase hex address with prefix, per description JSON spec.
    function _addressHex(address a) internal pure returns (string memory) {
        bytes memory hexChars = "0123456789abcdef";
        bytes memory out = new bytes(42);
        out[0] = "0";
        out[1] = "x";
        uint256 v = uint256(uint160(a));
        for (uint256 i = 0; i < 40; i++) {
            out[41 - i] = hexChars[v & 0xf];
            v >>= 4;
        }
        return string(out);
    }

    /// @dev Non-empty (meta may be empty), length-bounded, and free of
    ///      control characters, so description() JSON stays valid and
    ///      Portal display fields cannot smuggle terminal escapes.
    function _validText(string memory text, uint256 maxLength)
        internal
        pure
        returns (bool)
    {
        bytes memory b = bytes(text);
        if (b.length > maxLength) return false;
        if (maxLength != 512 && b.length == 0) return false;
        for (uint256 i = 0; i < b.length; i++) {
            if (uint8(b[i]) < 0x20 || uint8(b[i]) == 0x7f) return false;
        }
        return true;
    }

    /// @dev Tax split summing to 10000 bps, same shape as the official
    ///      MintLauncher reference: 10% burn, 15% LP, 75% dividends.
    function _feeConfigs()
        internal
        view
        returns (IFlapPortalTypes.FeeConfig[] memory fees)
    {
        fees = new IFlapPortalTypes.FeeConfig[](3);
        fees[0] = IFlapPortalTypes.FeeConfig({
            feeType: IFlapPortalTypes.FeeSlotType.DEFLATION,
            bps: 1000,
            configData: ""
        });
        fees[1] = IFlapPortalTypes.FeeConfig({
            feeType: IFlapPortalTypes.FeeSlotType.LP_BPS,
            bps: 1500,
            configData: ""
        });
        fees[2] = IFlapPortalTypes.FeeConfig({
            feeType: IFlapPortalTypes.FeeSlotType.DIVIDEND,
            bps: 7500,
            configData: abi.encode(
                IFlapPortalTypes.FeeConfigDividend({
                    dividendToken: address(0),
                    minimumShareBalance: tokenSupply / 1000
                })
            )
        });
    }

    function _escapeJson(string memory s) internal pure returns (string memory) {
        bytes memory b = bytes(s);
        bytes memory out = new bytes(b.length * 2);
        uint256 j;
        for (uint256 i = 0; i < b.length; i++) {
            if (b[i] == '"' || b[i] == "\\") out[j++] = "\\";
            out[j++] = b[i];
        }
        bytes memory trimmed = new bytes(j);
        for (uint256 i = 0; i < j; i++) trimmed[i] = out[i];
        return string(trimmed);
    }

    function _toString(uint256 v) internal pure returns (string memory) {
        if (v == 0) return "0";
        uint256 digits;
        for (uint256 t = v; t > 0; t /= 10) digits++;
        bytes memory b = new bytes(digits);
        while (v > 0) {
            b[--digits] = bytes1(uint8(48 + (v % 10)));
            v /= 10;
        }
        return string(b);
    }
}
