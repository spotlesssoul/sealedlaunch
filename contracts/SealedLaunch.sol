// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title SealedLaunch — confidential (sealed-bid) fair-launch auction
/// @notice Commit–reveal uniform-price auction intended as a Flap Pool
///         Launch "Launcher": it raises the initial liquidity under its own
///         rules before any token exists, then hands the proceeds to the
///         Flap Portal via {_launchHook}.
///
/// @dev Privacy claim, stated exactly (do not widen it in any material):
///      - Private during the commit phase: bid size and maximum price.
///        Only a domain-separated commitment
///        `keccak256(abi.encode(chainId, launcher, bid, maxPrice, salt,
///        bidder))` and a fixed-denomination ticket deposit are onchain.
///        The ticket is fixed precisely so `msg.value` cannot leak the bid.
///        Clients MUST generate a fresh 32-byte CSPRNG salt; a weak salt
///        makes round-number bids dictionary-attackable despite the hash.
///      - Visible: participant addresses and the fact of participation.
///      - Bids become public at reveal. This is NOT anonymous
///        participation and NOT anti-Sybil: multi-wallet participation
///        remains possible; it is only made costly (forfeited ticket per
///        non-revealed address) and bounded (per-address allocation cap).
///
///      Fairness: allocation depends only on the set of revealed bids,
///      never on transaction order. Clearing is a uniform price with
///      pro-rata allocation when oversubscribed, so sniping / MEV ordering
///      of commit, reveal, or finalize transactions cannot change anyone's
///      allocation. Commits close before reveals open, so nobody can bid
///      after seeing another participant's bid.
///
///      Locked design decisions (2026-12-18):
///      1. Reveal must pay the full bid (`msg.value == bid`), on top of
///         the ticket already deposited. Underfunded reveals revert, so a
///         giant unfunded commit cannot distort clearing.
///      2. One commit per address; ticket forfeited if not revealed;
///         per-address allocation cap. No anti-Sybil claim.
///      3. At most {MAX_PARTICIPANTS} = 200 participants. Clearing price
///         discovery is a bounded binary search; allocation writes are
///         paginated by {finalizeBatch} (<= 50 participants per call), so
///         no single finalize transaction carries the whole auction.
///      4. Last-revealer abort is bounded, not eliminated: a revealed bid
///         may not exceed {MAX_BID_TICKET_MULTIPLE} x ticketDeposit, so
///         abstaining after seeing other reveals forfeits at least 1% of
///         the maximum position the abstainer could have entered.
///      5. Privacy claim exactly as above.
///
///      Accounting invariant, after finalize:
///        sum(payments) + sum(refunds to revealed) + forfeited tickets
///          == sum(tickets) + sum(revealed bids)
///      Proceeds handed to the launch hook = sum(payments) + forfeited.
abstract contract SealedLaunch {
    /// @notice Flap Pool Launch Portal (BNB Chain and BNB Chain Testnet).
    /// @dev Per Flap docs, on BSC Testnet a factory can be tested before
    ///      being enabled by Flap; audit + enable is a mainnet gate only.
    ///      The concrete Portal call (launchTaxTokenV2 arguments) must be
    ///      wired in a subclass against the official Flap ABI before any
    ///      deployment — this base deliberately does not invent that ABI.
    address public constant FLAP_PORTAL =
        0x000042108465206185A077Edc3F3fd2b49060000;

    uint256 public constant MAX_PARTICIPANTS = 200;
    /// @notice A revealed bid may not exceed this multiple of the fixed
    ///         ticket. This bounds (does not eliminate) last-revealer
    ///         abort: forfeiting the ticket costs >= 1% of max position.
    uint256 public constant MAX_BID_TICKET_MULTIPLE = 100;
    /// @notice Allocation writes per finalizeBatch call (gas bound).
    uint256 public constant MAX_FINALIZE_BATCH = 50;
    /// @notice maxPrice may not exceed reservePrice x this multiple.
    ///         Bounds the clearing binary search to <= 14 iterations.
    uint256 public constant MAX_PRICE_RESERVE_MULTIPLE = 10_000;
    /// @dev Token amounts are scaled by 1e18; prices are wei per 1e18
    ///      token units (i.e. wei per whole token).
    uint256 internal constant SCALE = 1e18;
    /// @dev Sanity bound on maxPrice (wei per whole token); also bounds the
    ///      clearing binary search to ~100 iterations.
    uint256 internal constant MAX_PRICE = 1e30;

    address public immutable creator;
    uint256 public immutable ticketDeposit;
    uint256 public immutable tokenSupply; // scaled by 1e18
    uint256 public immutable reservePrice; // wei per whole token, > 0
    uint256 public immutable capPerAddress; // max allocation, scaled 1e18
    /// @notice Minimum proceeds (payments + forfeited tickets) required
    ///         to launch. Below it the auction cancels at finalize and
    ///         every participant refunds in full (bid + ticket; ticket
    ///         only for non-reveals). Set >= the Portal creation floor.
    uint256 public immutable minimumRaise;
    /// @notice After this time an unlaunched auction can be cancelled by
    ///         anyone for full refunds, so the creator cannot lock funds
    ///         by never launching (or if the Portal launch keeps failing).
    uint64 public immutable launchDeadline;
    uint64 public constant LAUNCH_WINDOW = 30 days;
    uint64 public immutable commitEnd;
    uint64 public immutable revealEnd;

    struct Participant {
        bytes32 commitment;
        // Packed pairs (one storage slot each) to bound finalize gas:
        // bid/maxPrice are read for every participant in batch 1, and
        // allocation/payment are written for every participant.
        // Bounds making uint128 safe: maxPrice <= 1e30, allocation <=
        // tokenSupply <= 1e30, payment <= bid, bid checked at reveal.
        uint128 bid; // wei, set at reveal (fully paid)
        uint128 maxPrice; // wei per whole token, set at reveal
        uint128 allocation; // token units (1e18 scale), set at finalize
        uint128 payment; // wei kept by the auction, set at finalize
        bool revealed;
        bool refundClaimed;
        bool cancelRefundClaimed;
    }

    address[] public participants;
    mapping(address => Participant) public participantOf;
    /// @dev Compact revealed-bid snapshot (bid+maxPrice packed in one
    ///      slot per entry), appended at reveal. Finalize price
    ///      discovery reads this sequential array instead of chasing
    ///      200 mapping entries, bounding first-batch gas.
    struct RevealedBid {
        uint128 bid;
        uint128 maxPrice;
    }
    RevealedBid[] public revealedBids;

    bool public finalized;
    /// @notice True once finalizeBatch has fixed the clearing price and
    ///         begun writing allocations; refunds/launch wait for
    ///         `finalized` (all batches complete).
    bool public finalizing;
    uint256 public finalizeCursor;
    uint256 public totalDemandAtClearing;
    uint256 internal _paymentsAccumulated;
    uint256 internal _allocatedAccumulated;
    uint256 internal _forfeitedTickets;
    bool public launched;
    bool public cancelled;
    uint256 public clearingPrice; // wei per whole token, set at finalize
    uint256 public totalAllocated;
    uint256 public proceeds; // payments + forfeited tickets

    uint256 private _lock = 1;

    event Committed(address indexed bidder, uint256 participantIndex);
    event Revealed(address indexed bidder, uint256 bid, uint256 maxPrice);
    event FinalizeStarted(uint256 clearingPrice, uint256 totalDemand);
    event FinalizeBatch(uint256 cursor, uint256 participantCount);
    event Finalized(
        uint256 clearingPrice,
        uint256 totalAllocated,
        uint256 proceeds
    );
    event RefundClaimed(
        address indexed bidder,
        address indexed recipient,
        uint256 amount
    );
    event Launched(uint256 proceeds);
    event AuctionCancelled(uint256 proceeds, uint256 minimumRaise);

    error WrongPhase();
    error WrongTicket();
    error AlreadyCommitted();
    error AuctionFull();
    error NotCommitted();
    error AlreadyRevealed();
    error BadReveal();
    error UnderfundedReveal();
    error AlreadyFinalized();
    error NotFinalized();
    error NothingToClaim();
    error NotCreator();
    error AlreadyLaunched();
    error Reentrant();
    error TransferFailed();
    error BadParams();
    error CancelledAuction();
    error LaunchWindowOpen();
    error BidExceedsTicketBound();
    error InvalidBatch();
    error InvalidRecipient();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrant();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(
        uint256 ticketDeposit_,
        uint256 tokenSupply_,
        uint256 reservePrice_,
        uint256 capPerAddress_,
        uint256 minimumRaise_,
        uint64 commitDuration,
        uint64 revealDuration
    ) {
        if (
            ticketDeposit_ == 0 ||
            ticketDeposit_ > 1e30 ||
            tokenSupply_ == 0 ||
            reservePrice_ == 0 ||
            capPerAddress_ == 0 ||
            capPerAddress_ > tokenSupply_ ||
            tokenSupply_ > 1e30 ||
            reservePrice_ > MAX_PRICE ||
            commitDuration == 0 ||
            revealDuration == 0 ||
            commitDuration > 365 days ||
            revealDuration > 365 days
        ) revert BadParams();
        creator = msg.sender;
        ticketDeposit = ticketDeposit_;
        tokenSupply = tokenSupply_;
        reservePrice = reservePrice_;
        capPerAddress = capPerAddress_;
        minimumRaise = minimumRaise_;
        commitEnd = uint64(block.timestamp) + commitDuration;
        revealEnd = commitEnd + revealDuration;
        launchDeadline = revealEnd + LAUNCH_WINDOW;
    }

    /// @notice Maximum revealed bid allowed by the abort bound.
    function maxBid() public view returns (uint256) {
        return ticketDeposit * MAX_BID_TICKET_MULTIPLE;
    }

    /// @notice Domain-separated commitment for this auction instance.
    /// @dev Includes block.chainid and address(this) (the launcher), so
    ///      the same bid/salt/bidder cannot be replayed into another
    ///      launcher or another chain. Salt must be 32 CSPRNG bytes
    ///      generated client-side; losing it forfeits the ticket.
    function commitmentFor(
        uint256 bid,
        uint256 maxPrice,
        bytes32 salt,
        address bidder
    ) public view returns (bytes32) {
        return keccak256(
            abi.encode(block.chainid, address(this), bid, maxPrice, salt, bidder)
        );
    }

    /// @notice Commit a sealed bid. Only the hash and the fixed ticket are
    ///         visible; bid size and max price stay private until reveal.
    /// @param commitment Domain-separated commitment, see {commitmentFor}.
    ///        Binding chain, launcher and bidder makes a copied or
    ///        replayed commitment useless in any other auction/chain.
    function commit(bytes32 commitment) external payable {
        if (block.timestamp >= commitEnd) revert WrongPhase();
        if (msg.value != ticketDeposit) revert WrongTicket();
        if (commitment == bytes32(0)) revert BadReveal();
        Participant storage p = participantOf[msg.sender];
        if (p.commitment != bytes32(0)) revert AlreadyCommitted();
        if (participants.length >= MAX_PARTICIPANTS) revert AuctionFull();
        p.commitment = commitment;
        participants.push(msg.sender);
        emit Committed(msg.sender, participants.length - 1);
    }

    /// @notice Reveal a bid and pay it in full. `msg.value` must equal the
    ///         bid exactly (the ticket was already deposited at commit);
    ///         an underfunded reveal reverts and never enters clearing.
    function reveal(uint256 bid, uint256 maxPrice, bytes32 salt)
        external
        payable
    {
        if (block.timestamp < commitEnd || block.timestamp >= revealEnd) {
            revert WrongPhase();
        }
        Participant storage p = participantOf[msg.sender];
        if (p.commitment == bytes32(0)) revert NotCommitted();
        if (p.revealed) revert AlreadyRevealed();
        if (bid == 0 || maxPrice == 0 || maxPrice > MAX_PRICE) {
            revert BadReveal();
        }
        if (commitmentFor(bid, maxPrice, salt, msg.sender) != p.commitment) {
            revert BadReveal();
        }
        if (bid > maxBid() || bid > type(uint128).max) {
            revert BidExceedsTicketBound();
        }
        if (maxPrice > reservePrice * MAX_PRICE_RESERVE_MULTIPLE) {
            revert BadReveal();
        }
        if (msg.value != bid) revert UnderfundedReveal();
        p.bid = uint128(bid);
        p.maxPrice = uint128(maxPrice);
        p.revealed = true;
        revealedBids.push(
            RevealedBid({bid: uint128(bid), maxPrice: uint128(maxPrice)})
        );
        emit Revealed(msg.sender, bid, maxPrice);
    }

    /// @notice Compute the uniform clearing price and write allocations
    ///         in bounded batches. Anyone may call; repeat until
    ///         `finalized` is true.
    /// @dev Clearing definition (explicit; see DESIGN.md):
    ///      demand_i(p) = 0 if maxPrice_i < p, else
    ///      min(capPerAddress, floor(bid_i * SCALE / p)). The clearing
    ///      price is the highest price >= reservePrice whose total
    ///      demand still covers tokenSupply, located to within a
    ///      declared 0.1% relative tolerance (binary search stops when
    ///      hi - lo <= lo / 1000, so clearing is never above the exact
    ///      highest covering price and never more than 0.1% below it;
    ///      exact-integer search over wei prices would need ~60 demand
    ///      evaluations and dominate finalize gas); if demand at the
    ///      reserve does not exceed supply (undersubscribed), clearing
    ///      is exactly reservePrice. There are no max-price priority
    ///      tiers beyond eligibility (maxPrice >= clearing): when total
    ///      demand at clearing exceeds supply, EVERY eligible bidder is
    ///      filled pro-rata to demand_i(clearing), floored; rounding
    ///      dust stays unallocated. payment_i =
    ///      floor(allocation_i * clearing / SCALE) <= bid_i. The ticket
    ///      is outside the bid: refunded on reveal, forfeited into
    ///      proceeds on non-reveal (waived only on cancellation).
    ///      Unsold supply (undersubscription + dust) is not allocated
    ///      here; the concrete Launcher discloses its disposition.
    ///      Order-independent by construction: the result is a function
    ///      of the revealed bid set only. Demand is monotone
    ///      non-increasing in price, so binary search applies; the
    ///      maxPrice/reserve bound caps it at <= 20 demand evaluations.
    ///      The first batch fixes price + total demand; later batches
    ///      only write allocations, at most MAX_FINALIZE_BATCH per call,
    ///      bounding per-transaction gas at the 200-participant cap.
    ///      Refunds and launch remain locked until the last batch.
    function finalizeBatch(uint256 maxCount) external {
        if (block.timestamp < revealEnd) revert WrongPhase();
        if (finalized) revert AlreadyFinalized();
        if (maxCount == 0 || maxCount > MAX_FINALIZE_BATCH) {
            revert InvalidBatch();
        }
        uint256 n = participants.length;
        if (!finalizing) {
            finalizing = true;
            // Cache demand numerators (bid * SCALE) in memory: the price
            // search evaluates demand many times and must neither
            // re-read storage nor re-multiply on every iteration.
            uint256 revealedCount = revealedBids.length;
            uint256[] memory bids = new uint256[](revealedCount);
            uint256[] memory maxPrices = new uint256[](revealedCount);
            uint256 maxMaxPrice;
            for (uint256 i = 0; i < revealedCount; i++) {
                RevealedBid storage r = revealedBids[i];
                bids[i] = uint256(r.bid) * SCALE;
                maxPrices[i] = r.maxPrice;
                if (r.maxPrice > maxMaxPrice) maxMaxPrice = r.maxPrice;
            }
            uint256 forfeited = (n - revealedCount) * ticketDeposit;
            uint256 price = reservePrice;
            if (
                maxMaxPrice > reservePrice &&
                _demandAt(bids, maxPrices, reservePrice, tokenSupply + 1) >
                tokenSupply
            ) {
                uint256 lo = reservePrice; // demand(lo) > supply
                uint256 hi = maxMaxPrice; // clearing price <= hi
                while (hi - lo > lo / 1000) {
                    uint256 mid = lo + (hi - lo + 1) / 2;
                    if (
                        _demandAt(bids, maxPrices, mid, tokenSupply) >=
                        tokenSupply
                    ) {
                        lo = mid;
                    } else {
                        hi = mid - 1;
                    }
                }
                price = lo;
            }
            clearingPrice = price;
            totalDemandAtClearing =
                _demandAt(bids, maxPrices, price, type(uint256).max);
            _forfeitedTickets = forfeited;
            emit FinalizeStarted(price, totalDemandAtClearing);
        }

        uint256 end = finalizeCursor + maxCount;
        if (end > n) end = n;
        for (uint256 i = finalizeCursor; i < end; i++) {
            Participant storage p = participantOf[participants[i]];
            if (!p.revealed) continue;
            uint256 demand =
                _demandOf(uint256(p.bid) * SCALE, p.maxPrice, clearingPrice);
            uint256 alloc = demand;
            if (totalDemandAtClearing > tokenSupply) {
                alloc = (tokenSupply * demand) / totalDemandAtClearing;
            }
            p.allocation = uint128(alloc);
            // alloc <= bid * SCALE / clearing, so payment <= bid.
            p.payment = uint128((alloc * clearingPrice) / SCALE);
            _paymentsAccumulated += p.payment;
            _allocatedAccumulated += alloc;
        }
        finalizeCursor = end;
        emit FinalizeBatch(end, n);
        if (end == n) {
            finalized = true;
            totalAllocated = _allocatedAccumulated;
            proceeds = _paymentsAccumulated + _forfeitedTickets;
            emit Finalized(clearingPrice, totalAllocated, proceeds);
            if (proceeds < minimumRaise) {
                // Below the minimum raise (e.g. the Portal creation
                // floor) the launch is cancelled outright: full refunds
                // for every participant, creator receives nothing.
                cancelled = true;
                emit AuctionCancelled(proceeds, minimumRaise);
            }
        }
    }

    /// @notice Pull-based refund. Normal path (revealed):
    ///         bid - payment + ticket; non-revealed tickets are forfeited
    ///         into proceeds (the per-address spam cost).
    ///         Cancelled path (proceeds < minimumRaise, or launch window
    ///         expired unlaunched): EVERY participant refunds in full —
    ///         revealed: bid + ticket (or just `payment` if the normal
    ///         partial refund was already claimed before cancellation);
    ///         non-revealed: the ticket. The creator gets nothing.
    function claimRefund() external {
        _claimRefund(payable(msg.sender));
    }

    /// @notice Claim the caller's refund to a chosen recipient. This is
    ///         the recovery path for a participant contract that rejects
    ///         ETH: its own claim reverts TransferFailed (state rolls
    ///         back, nothing is lost), but it can direct the refund to an
    ///         address that accepts. Pull-based throughout: one
    ///         rejecting recipient can never block anyone else's refund
    ///         or a third-party cancellation.
    function claimRefundTo(address payable recipient) external {
        _claimRefund(recipient);
    }

    function _claimRefund(address payable recipient) internal nonReentrant {
        if (recipient == address(0)) revert InvalidRecipient();
        if (!finalized) revert NotFinalized();
        Participant storage p = participantOf[msg.sender];
        if (p.commitment == bytes32(0)) revert NothingToClaim();
        uint256 amount;
        if (cancelled) {
            if (p.cancelRefundClaimed) revert NothingToClaim();
            p.cancelRefundClaimed = true;
            amount = p.revealed
                ? (p.refundClaimed ? p.payment : p.bid + ticketDeposit)
                : ticketDeposit;
        } else {
            if (!p.revealed || p.refundClaimed) revert NothingToClaim();
            p.refundClaimed = true;
            amount = p.bid - p.payment + ticketDeposit;
        }
        (bool ok, ) = recipient.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit RefundClaimed(msg.sender, recipient, amount);
    }

    /// @notice Cancel an auction that was never launched within the
    ///         launch window. Anyone may call; afterwards every
    ///         participant can pull a full refund via {claimRefund} and
    ///         the creator can no longer launch or touch the funds.
    function cancelExpiredLaunch() external {
        if (!finalized) revert NotFinalized();
        if (launched) revert AlreadyLaunched();
        if (cancelled) revert CancelledAuction();
        if (block.timestamp <= launchDeadline) revert LaunchWindowOpen();
        cancelled = true;
        emit AuctionCancelled(proceeds, minimumRaise);
    }

    /// @notice Hand the proceeds to the launch hook exactly once.
    /// @dev The hook receives `proceeds` wei from this contract's balance
    ///      and is responsible for the Portal interaction (create token,
    ///      seed pool, burn LP) in the concrete subclass. Reverts if the
    ///      auction cancelled (below minimum raise) or the launch window
    ///      has expired.
    function launch() external nonReentrant {
        if (msg.sender != creator) revert NotCreator();
        if (!finalized) revert NotFinalized();
        if (launched) revert AlreadyLaunched();
        if (cancelled) revert CancelledAuction();
        if (block.timestamp > launchDeadline) revert WrongPhase();
        launched = true;
        uint256 amount = proceeds;
        _launchHook(amount);
        emit Launched(amount);
    }

    /// @notice Concrete launch step. Implementations must move `amount`
    ///         wei out of this contract (e.g. into the Flap Portal call)
    ///         and revert on failure so `launch` can be retried.
    function _launchHook(uint256 amount) internal virtual;

    function participantCount() external view returns (uint256) {
        return participants.length;
    }

    /// @param bidNumerator bid * SCALE, cached by the caller.
    function _demandOf(
        uint256 bidNumerator,
        uint256 maxPrice,
        uint256 price
    ) internal view returns (uint256) {
        if (bidNumerator == 0 || maxPrice < price) return 0;
        // Capped iff bidNumerator / price > cap, checked without dividing.
        if (bidNumerator > capPerAddress * price) return capPerAddress;
        return bidNumerator / price;
    }

    /// @dev Total demand at `price`, stopping early once `limit` is
    ///      reached (the price search only needs a threshold answer).
    ///      Inlined loop with hoisted cap: this is the finalize hot path.
    function _demandAt(
        uint256[] memory bidNumerators,
        uint256[] memory maxPrices,
        uint256 price,
        uint256 limit
    ) internal view returns (uint256 total) {
        uint256 cap = capPerAddress;
        uint256 capTimesPrice = cap * price;
        uint256 len = bidNumerators.length;
        for (uint256 i = 0; i < len;) {
            uint256 numerator = bidNumerators[i];
            if (numerator != 0 && maxPrices[i] >= price) {
                total += numerator > capTimesPrice
                    ? cap
                    : numerator / price;
                if (total >= limit) return total;
            }
            unchecked {
                ++i;
            }
        }
    }

}
