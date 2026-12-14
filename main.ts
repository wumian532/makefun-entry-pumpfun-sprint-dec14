import {
  BPS,
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type TradeEventRecord,
} from './vendor/makefun-bot.ts';

// Iteration 1: Deterministic protocol-compliant baseline for pumpfun-replay/v2.
// Tracks bonding-curve virtual/real reserves, round-trip fee + price-impact hurdle,
// active position risk limits, and failed-order retry state.

const PRICE_SCALE = 1_000_000_000_000n; // 1e12 fixed-point lamports-per-token scale
const MIN_QUALIFYING_BUY = 12_000_000n; // 0.012 SOL (> 0.01 SOL guardrail floor)
const TARGET_STAKE_LAMPORTS = 150_000_000n; // 0.15 SOL baseline stake cap
const MIN_REAL_RESERVE = 1_500_000_000n; // 1.5 SOL real reserve -> 0.015 SOL 1% cap
const MAX_REAL_RESERVE = 55_000_000_000n; // Avoid buying nearly exhausted curves without graduation buffer
const BUY_SLIPPAGE_BPS = 350;
const SELL_SLIPPAGE_BPS = 1500;
const MAX_HOLD_SLOTS = 900; // ~6 minutes at 400ms/slot to recycle the 5 position slots
const REENTRY_COOLDOWN_SLOTS = 600;

interface MintTracker {
  mint: string;
  creator: string;
  createdSlot: number;
  lastTradeSlot: number;
  totalBuys: number;
  totalSells: number;
  buySolTotal: bigint;
  sellSolTotal: bigint;
  feeBps: bigint;
  creatorFeeBps: bigint;
  initialSpotPrice: bigint;
  spotPrice: bigint;
  peakSpotPrice: bigint;
  recentNetSol: bigint;
  lastExitedSlot: number;
  entriesCount: number;
}

interface PositionTracker {
  mint: string;
  entrySlot: number;
  entrySpotPrice: bigint;
  peakSpotPrice: bigint;
  sellInFlight: boolean;
}

const mintStats = new Map<string, MintTracker>();
const activePositions = new Map<string, PositionTracker>();

function computeSpotPrice(virtualQuote: bigint, virtualToken: bigint): bigint {
  if (virtualToken <= 0n) return 0n;
  return (virtualQuote * PRICE_SCALE) / virtualToken;
}

function estimateRoundTripHurdleBps(
  state: BotState,
  tracker: MintTracker,
  virtualQuote: bigint,
  orderLamports: bigint,
): bigint {
  const oneWayFeeBps = tracker.feeBps + tracker.creatorFeeBps;
  const roundTripCurveFeeBps = oneWayFeeBps * 2n;
  const txRoundTripLamports = state.txFeeLamports() * 2n;
  const txBps = orderLamports > 0n ? (txRoundTripLamports * BPS) / orderLamports : 500n;
  const impactBps = virtualQuote > 0n ? (orderLamports * 2n * BPS) / virtualQuote : 200n;
  return roundTripCurveFeeBps + txBps + impactBps;
}

function estimateSellProceeds(
  tokens: bigint,
  virtualQuote: bigint,
  virtualToken: bigint,
  realQuote: bigint,
  totalFeeBps: bigint,
): bigint {
  if (tokens <= 0n || virtualToken + tokens <= 0n) return 0n;
  const rawOut = (tokens * virtualQuote) / (virtualToken + tokens);
  const cappedOut = rawOut > realQuote ? realQuote : rawOut;
  const fee = (cappedOut * totalFeeBps + BPS - 1n) / BPS;
  return cappedOut > fee ? cappedOut - fee : 0n;
}

function updateTrackerFromTrade(state: BotState, e: TradeEventRecord): MintTracker {
  const vq = BigInt(e.virtual_quote_reserves);
  const vt = BigInt(e.virtual_token_reserves);
  const quoteAmt = BigInt(e.quote_amount);
  const spot = computeSpotPrice(vq, vt);
  let t = mintStats.get(e.mint);
  if (t === undefined) {
    t = {
      mint: e.mint,
      creator: e.creator,
      createdSlot: e.slot,
      lastTradeSlot: e.slot,
      totalBuys: 0,
      totalSells: 0,
      buySolTotal: 0n,
      sellSolTotal: 0n,
      feeBps: BigInt(state.hello.fees.protocol_bps_fallback),
      creatorFeeBps: BigInt(state.hello.fees.creator_bps_fallback),
      initialSpotPrice: spot,
      spotPrice: spot,
      peakSpotPrice: spot,
      recentNetSol: 0n,
      lastExitedSlot: -10_000,
      entriesCount: 0,
    };
    mintStats.set(e.mint, t);
  }

  const slotGap = e.slot > t.lastTradeSlot ? e.slot - t.lastTradeSlot : 0;
  if (slotGap >= 50) {
    t.recentNetSol = 0n;
  } else if (slotGap > 0) {
    // Exponential-like integer decay over slots
    const keepNum = BigInt(50 - slotGap);
    t.recentNetSol = (t.recentNetSol * keepNum) / 50n;
  }

  t.lastTradeSlot = e.slot;
  t.spotPrice = spot;
  if (spot > t.peakSpotPrice) t.peakSpotPrice = spot;

  const reportedFee = BigInt(e.fee_basis_points);
  if (reportedFee > 0n) {
    t.feeBps = reportedFee;
    t.creatorFeeBps = BigInt(e.creator_fee_basis_points);
  }

  if (e.is_buy) {
    t.totalBuys += 1;
    t.buySolTotal += quoteAmt;
    t.recentNetSol += quoteAmt;
  } else {
    t.totalSells += 1;
    t.sellSolTotal += quoteAmt;
    t.recentNetSol -= quoteAmt;
  }
  return t;
}

await runBot({
  onHello(_state) {
    mintStats.clear();
    activePositions.clear();
  },

  onBatch(state, batch: Batch): OrderInput[] {
    const fallbackProto = BigInt(state.hello.fees.protocol_bps_fallback);
    const fallbackCreator = BigInt(state.hello.fees.creator_bps_fallback);

    // 1. Reconcile fills from previous orders (including 2% failed tx retries and harness closes)
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        const curve = state.curves.get(f.mint);
        const spot = curve
          ? computeSpotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves)
          : 0n;
        const existing = activePositions.get(f.mint);
        if (existing === undefined) {
          activePositions.set(f.mint, {
            mint: f.mint,
            entrySlot: f.slot,
            entrySpotPrice: spot,
            peakSpotPrice: spot,
            sellInFlight: false,
          });
        } else if (spot > existing.peakSpotPrice) {
          existing.peakSpotPrice = spot;
        }
      } else if (f.side === 'sell') {
        const pos = activePositions.get(f.mint);
        if (pos !== undefined) {
          pos.sellInFlight = false;
        }
        if (f.status === 'filled' && !state.positions.has(f.mint)) {
          activePositions.delete(f.mint);
          const t = mintStats.get(f.mint);
          if (t !== undefined) t.lastExitedSlot = f.slot;
        }
      }
    }

    // Clean up any position closed externally that is no longer in state.positions
    for (const mint of [...activePositions.keys()]) {
      if (!state.positions.has(mint)) {
        activePositions.delete(mint);
      }
    }

    // 2. Process this slot's events
    const touchedMints: string[] = [];
    const touchedSet = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const spot = computeSpotPrice(
          BigInt(e.virtual_quote_reserves),
          BigInt(e.virtual_token_reserves),
        );
        mintStats.set(e.mint, {
          mint: e.mint,
          creator: e.creator,
          createdSlot: e.slot,
          lastTradeSlot: e.slot,
          totalBuys: 0,
          totalSells: 0,
          buySolTotal: 0n,
          sellSolTotal: 0n,
          feeBps: fallbackProto,
          creatorFeeBps: fallbackCreator,
          initialSpotPrice: spot,
          spotPrice: spot,
          peakSpotPrice: spot,
          recentNetSol: 0n,
          lastExitedSlot: -10_000,
          entriesCount: 0,
        });
      } else if (e.event === 'TradeEvent') {
        updateTrackerFromTrade(state, e);
        if (!touchedSet.has(e.mint)) {
          touchedSet.add(e.mint);
          touchedMints.push(e.mint);
        }
      } else if (e.event === 'CompleteEvent') {
        activePositions.delete(e.mint);
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();

    // Pending orders by mint so we never duplicate in-flight buys/sells
    const pendingSellMints = new Set<string>();
    const pendingBuyMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSellMints.add(p.order.mint);
      else pendingBuyMints.add(p.order.mint);
    }

    // 3. Evaluate exits on held positions first (in canonical mint order)
    const heldMints = [...state.positions.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const mint of heldMints) {
      if (orders.length >= maxOrders) break;
      if (pendingSellMints.has(mint)) continue;
      if (freeCash < txFee) break;

      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined || curve === undefined || curve.complete) continue;

      const tracker = mintStats.get(mint);
      const totalFeeBps = tracker ? tracker.feeBps + tracker.creatorFeeBps : fallbackProto + fallbackCreator;
      const spot = computeSpotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);

      let pos = activePositions.get(mint);
      if (pos === undefined) {
        pos = {
          mint,
          entrySlot: batch.slot,
          entrySpotPrice: spot,
          peakSpotPrice: spot,
          sellInFlight: false,
        };
        activePositions.set(mint, pos);
      }
      if (spot > pos.peakSpotPrice) pos.peakSpotPrice = spot;

      const netLiquidation = estimateSellProceeds(
        holding.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        curve.real_quote_reserves,
        totalFeeBps,
      );
      if (netLiquidation <= txFee) continue;

      const heldSlots = batch.slot - pos.entrySlot;
      const cost = holding.cost_lamports;

      // Stop loss at -12% net value, take profit at +22% net value, trailing stop -10% from peak spot after +10% gain, or time decay
      const hitStopLoss = cost > 0n && netLiquidation * 100n <= cost * 88n;
      const hitTakeProfit = cost > 0n && netLiquidation * 100n >= cost * 122n;
      const hitTrailingStop =
        pos.entrySpotPrice > 0n &&
        pos.peakSpotPrice * 100n >= pos.entrySpotPrice * 112n &&
        spot * 100n <= pos.peakSpotPrice * 90n;
      const hitTimeStop = heldSlots >= MAX_HOLD_SLOTS;

      if (hitStopLoss || hitTakeProfit || hitTrailingStop || hitTimeStop) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pos.sellInFlight = true;
        freeCash -= txFee;
      }
    }

    // 4. Evaluate new entries on mints traded in this slot
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (openSlots <= 0 || orders.length >= maxOrders) return orders;

    // Sort candidates deterministically by recent net SOL inflow descending, then mint lexicographically
    touchedMints.sort((a, b) => {
      const ta = mintStats.get(a)!;
      const tb = mintStats.get(b)!;
      if (tb.recentNetSol !== ta.recentNetSol) {
        return tb.recentNetSol > ta.recentNetSol ? 1 : -1;
      }
      return a < b ? -1 : a > b ? 1 : 0;
    });

    for (const mint of touchedMints) {
      if (openSlots <= 0 || orders.length >= maxOrders) break;
      if (state.positions.has(mint) || pendingBuyMints.has(mint) || pendingSellMints.has(mint)) continue;

      const curve = state.curves.get(mint);
      const tracker = mintStats.get(mint);
      if (curve === undefined || curve.complete || tracker === undefined) continue;
      if (tracker.entriesCount >= 2) continue;
      if (batch.slot - tracker.lastExitedSlot < REENTRY_COOLDOWN_SLOTS) continue;

      const rq = curve.real_quote_reserves;
      if (rq < MIN_REAL_RESERVE || rq > MAX_REAL_RESERVE) continue;
      if (tracker.totalBuys < 5) continue;
      if (tracker.recentNetSol < LAMPORTS_PER_SOL / 2n) continue;
      if (tracker.buySolTotal * 10n < tracker.sellSolTotal * 15n) continue;

      const maxBuy = state.maxBuyLamports(mint);
      if (maxBuy < MIN_QUALIFYING_BUY) continue;
      const stake = maxBuy < TARGET_STAKE_LAMPORTS ? maxBuy : TARGET_STAKE_LAMPORTS;
      if (freeCash < stake + txFee * 4n) continue;

      // Require price appreciation from launch to exceed 2x the round-trip fee + impact hurdle
      const hurdleBps = estimateRoundTripHurdleBps(state, tracker, curve.virtual_quote_reserves, stake);
      if (tracker.initialSpotPrice > 0n) {
        const gainBps = ((tracker.spotPrice - tracker.initialSpotPrice) * BPS) / tracker.initialSpotPrice;
        if (gainBps < hurdleBps * 2n) continue;
      }

      orders.push({
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      tracker.entriesCount += 1;
      freeCash -= stake + txFee;
      openSlots -= 1;
    }

    return orders;
  },
});
