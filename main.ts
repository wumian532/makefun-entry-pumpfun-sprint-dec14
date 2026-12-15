import {
  BPS,
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// Iteration 3b: Execution Polish, Latency-Safe Harvest Ratchet & Failed-Tx Resilience.
// Separates pure external bonding-curve reserves from bot-offset reserves, filters sybil/whale
// launch overhangs and creator concentration, probes organic fresh-buyer waves with modest
// scouts, pyramids only when external liquidity provides a strict post-add profit cushion,
// harvests two 32% tranches with fill-time peak-gain scaling (preventing 2-slot in-flight
// ratchet distortion), and immediately retries 2% seeded failed-tx buys on the next batch.

const PRICE_SCALE = 1_000_000_000_000n;
const MIN_ORDER_LAMPORTS = 11_000_000n; // > 0.01 SOL qualifying mint threshold
const SCOUT_CAP_LAMPORTS = 45_000_000n; // 0.045 SOL probe balances Rung-2 cushion unlock vs scout risk

const LAUNCH_WINDOW_SLOTS = 2;
const FLOW_WINDOW_SLOTS = 45;
const MIN_AGE_SLOTS = 15;
const REENTRY_COOLDOWN_SLOTS = 80;
const SCOUT_STALE_SLOTS = 80;
const QUIET_DEAD_SLOTS = 450;
const ADD_GAP_SLOTS = 1;

const MIN_ENTRY_RQ = 2n * LAMPORTS_PER_SOL;
const MAX_ENTRY_RQ = 25n * LAMPORTS_PER_SOL;
const MAX_LAUNCH_RQ = 28n * LAMPORTS_PER_SOL;
const WHALE_LAUNCH_BUY = 12n * LAMPORTS_PER_SOL;
const MIN_CROWD_EXCESS_RQ = 4n * LAMPORTS_PER_SOL;
const MAX_ADD_RQ = 42n * LAMPORTS_PER_SOL;

const MAX_WALLET_SHARE_PCT = 32n;
const ENTRY_MIN_PEAK_RQ_PCT = 85n;
const HIGH_RQ_MIN_PEAK_PCT = 88n;

const MIN_FRESH_BUYERS = 10;
const MIN_WINDOW_BUYERS = 4;
const MIN_WINDOW_NET_LAMPORTS = LAMPORTS_PER_SOL;
const MIN_WINDOW_BUY_SELL_X10 = 18n;

const SEAT_CAP_BPS = 4000n; // 40% max equity allocation per curve freezes cost basis & limits exit self-impact
const ADD_NEAR_PEAK_SPOT_PCT = 90n;
const ADD_MIN_NET_LAMPORTS = 500_000_000n; // 0.5 SOL net inflow in rolling window
const ADD_MIN_BUYERS = 3;
const POST_ADD_CUSHION_PCT = 106n; // Require projected net value >= 106% of projected cost

const HARD_STOP_PCT = 88n;
const ARM_GAIN_PCT = 28n;
const BASE_RETAIN_GAIN_PCT = 42n;
const SPOT_TRAIL_KEEP_PCT = 62n;

const HARVEST_SLICE_PCT = 32n;
const HARVEST1_MULT_PCT = 180n;
const HARVEST1_RQ = 64n * LAMPORTS_PER_SOL;
const HARVEST1_RQ_MULT_PCT = 125n;
const HARVEST2_MULT_PCT = 270n;
const HARVEST2_RQ = 75n * LAMPORTS_PER_SOL;
const HARVEST2_RQ_MULT_PCT = 145n;
const HARVEST_SLIPPAGE_BPS = 5000;

const SCOUT_BUY_SLIPPAGE_BPS = 500;
const PYRAMID_ADD_SLIPPAGE_BPS = 1250;
const EXIT_SLIPPAGE_BPS = 10_000; // Never reject protective stops or trailing exits on fast dumps

interface WindowTrade {
  slot: number;
  isBuy: boolean;
  lamports: bigint;
  user: string;
}

interface MintMicrostructure {
  mint: string;
  creator: string;
  createdSlot: number;
  lastTradeSlot: number;
  feeBps: bigint;
  extVq: bigint;
  extVt: bigint;
  extRq: bigint;
  extSpot: bigint;
  launchRq: bigint;
  maxLaunchBuy: bigint;
  minPostLaunchRq: bigint;
  peakExtRq: bigint;
  peakExtSpot: bigint;
  postBuySol: bigint;
  postSellSol: bigint;
  slot0Wallets: Set<string>;
  freshBuyers: Set<string>;
  walletNet: Map<string, bigint>;
  window: WindowTrade[];
  lastExitSlot: number;
  rugged: boolean;
  lossTrips: number;
}

interface ActivePosition {
  mint: string;
  openSlot: number;
  lastAddSlot: number;
  adds: number;
  totalBought: bigint;
  totalSold: bigint;
  entrySpot: bigint;
  peakSpot: bigint;
  peakRq: bigint;
  peakNetGain: bigint;
  harvestStage: number;
}

interface WindowStats {
  buySol: bigint;
  sellSol: bigint;
  netSol: bigint;
  freshBuyers: number;
}

const mints = new Map<string, MintMicrostructure>();
const positions = new Map<string, ActivePosition>();
const ruggedCreators = new Set<string>();

function spotPriceOf(vq: bigint, vt: bigint): bigint {
  return vt > 0n ? (vq * PRICE_SCALE) / vt : 0n;
}

function estimateNetSellQuote(
  tokens: bigint,
  vq: bigint,
  vt: bigint,
  rq: bigint,
  totalFeeBps: bigint,
): bigint {
  if (tokens <= 0n || vt + tokens <= 0n) return 0n;
  const rawQuote = (tokens * vq) / (vt + tokens);
  const cappedQuote = rawQuote > rq ? rq : rawQuote;
  const curveFee = (cappedQuote * totalFeeBps + BPS - 1n) / BPS;
  return cappedQuote > curveFee ? cappedQuote - curveFee : 0n;
}

function computeWindowStats(m: MintMicrostructure): WindowStats {
  let buySol = 0n;
  let sellSol = 0n;
  const buyers = new Set<string>();
  for (const w of m.window) {
    if (w.isBuy) {
      buySol += w.lamports;
      if (!m.slot0Wallets.has(w.user)) buyers.add(w.user);
    } else {
      sellSol += w.lamports;
    }
  }
  return {
    buySol,
    sellSol,
    netSol: buySol - sellSol,
    freshBuyers: buyers.size,
  };
}

await runBot({
  onHello(_state: BotState) {
    mints.clear();
    positions.clear();
    ruggedCreators.clear();
  },

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const fallbackFeeBps = BigInt(
      state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback,
    );
    const txFee = state.txFeeLamports();
    const touchedMints: string[] = [];
    const touchedSet = new Set<string>();

    // 1. Ingest pure external chain events
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const vq = BigInt(e.virtual_quote_reserves);
        const vt = BigInt(e.virtual_token_reserves);
        const sp = spotPriceOf(vq, vt);
        mints.set(e.mint, {
          mint: e.mint,
          creator: e.creator,
          createdSlot: e.slot,
          lastTradeSlot: e.slot,
          feeBps: fallbackFeeBps,
          extVq: vq,
          extVt: vt,
          extRq: 0n,
          extSpot: sp,
          launchRq: 0n,
          maxLaunchBuy: 0n,
          minPostLaunchRq: -1n,
          peakExtRq: 0n,
          peakExtSpot: sp,
          postBuySol: 0n,
          postSellSol: 0n,
          slot0Wallets: new Set<string>([e.creator, e.user]),
          freshBuyers: new Set<string>(),
          walletNet: new Map<string, bigint>(),
          window: [],
          lastExitSlot: -10_000,
          rugged: false,
          lossTrips: 0,
        });
      } else if (e.event === 'TradeEvent') {
        const m = mints.get(e.mint);
        if (m === undefined) continue;

        const vq = BigInt(e.virtual_quote_reserves);
        const vt = BigInt(e.virtual_token_reserves);
        const rq = BigInt(e.real_quote_reserves);
        const amt = BigInt(e.quote_amount);
        const sp = spotPriceOf(vq, vt);

        const reportedProtoFee = BigInt(e.fee_basis_points);
        if (reportedProtoFee > 0n) {
          m.feeBps = reportedProtoFee + BigInt(e.creator_fee_basis_points);
        }

        const prevRq = m.extRq;
        m.lastTradeSlot = e.slot;
        m.extVq = vq;
        m.extVt = vt;
        m.extRq = rq;
        m.extSpot = sp;
        if (sp > m.peakExtSpot) m.peakExtSpot = sp;
        if (rq > m.peakExtRq) m.peakExtRq = rq;

        if (e.slot <= m.createdSlot + LAUNCH_WINDOW_SLOTS) {
          if (rq > m.launchRq) m.launchRq = rq;
          if (e.is_buy) {
            m.slot0Wallets.add(e.user);
            if (amt > m.maxLaunchBuy) m.maxLaunchBuy = amt;
          }
        } else {
          if (m.minPostLaunchRq < 0n || rq < m.minPostLaunchRq) {
            m.minPostLaunchRq = rq;
          }
          if (e.is_buy) {
            m.postBuySol += amt;
            if (!m.slot0Wallets.has(e.user)) m.freshBuyers.add(e.user);
          } else {
            m.postSellSol += amt;
          }
        }

        if (e.is_buy) {
          m.walletNet.set(e.user, (m.walletNet.get(e.user) ?? 0n) + amt);
        } else {
          m.walletNet.set(e.user, (m.walletNet.get(e.user) ?? 0n) - amt);
          // Volume-weighted rug shock circuit breaker (>= 4 SOL single dump draining >= 35% of real reserve)
          if (amt >= 4n * LAMPORTS_PER_SOL && prevRq > 0n && amt * 100n >= prevRq * 35n) {
            ruggedCreators.add(m.creator);
            m.rugged = true;
          }
        }

        m.window.push({ slot: e.slot, isBuy: e.is_buy, lamports: amt, user: e.user });
        if (!touchedSet.has(e.mint)) {
          touchedSet.add(e.mint);
          touchedMints.push(e.mint);
        }
      } else if (e.event === 'CompleteEvent') {
        positions.delete(e.mint);
      }
    }

    // 2. Reconcile fills, retry seeded failed-tx buys, and scale peakNetGain on partial sell resolution
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'failed' && !touchedSet.has(f.mint)) {
        touchedSet.add(f.mint);
        touchedMints.push(f.mint);
      }
      if (f.side === 'buy' && f.status === 'filled') {
        const paid = BigInt(f.quote_lamports);
        const m = mints.get(f.mint);
        const sp = m ? m.extSpot : 0n;
        const rq = m ? m.extRq : 0n;
        const existing = positions.get(f.mint);
        if (existing === undefined) {
          positions.set(f.mint, {
            mint: f.mint,
            openSlot: f.slot,
            lastAddSlot: f.slot,
            adds: 1,
            totalBought: paid,
            totalSold: 0n,
            entrySpot: sp,
            peakSpot: sp,
            peakRq: rq,
            peakNetGain: 0n,
            harvestStage: 0,
          });
        } else {
          existing.adds += 1;
          existing.lastAddSlot = f.slot;
          existing.totalBought += paid;
          if (sp > existing.peakSpot) existing.peakSpot = sp;
          if (rq > existing.peakRq) existing.peakRq = rq;
        }
      } else if (f.side === 'sell' && f.status === 'filled') {
        const p = positions.get(f.mint);
        if (p !== undefined) {
          p.totalSold += BigInt(f.quote_lamports);
          const remaining = state.positions.get(f.mint);
          const soldTokens = BigInt(f.token_amount);
          if (remaining !== undefined && remaining.token_amount + soldTokens > 0n) {
            p.peakNetGain =
              (p.peakNetGain * remaining.token_amount) / (remaining.token_amount + soldTokens);
          }
        }
        if (!state.positions.has(f.mint)) {
          const m = mints.get(f.mint);
          if (m !== undefined && p !== undefined) {
            m.lastExitSlot = f.slot;
            if (p.totalSold < p.totalBought) m.lossTrips += 1;
            else m.lossTrips = 0;
          }
          positions.delete(f.mint);
        }
      }
    }

    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint)) positions.delete(mint);
    }

    // Prune rolling trade windows for touched & held mints
    for (const mint of touchedMints) {
      const m = mints.get(mint);
      if (m !== undefined) {
        while (m.window.length > 0 && batch.slot - m.window[0].slot > FLOW_WINDOW_SLOTS) {
          m.window.shift();
        }
      }
    }
    for (const mint of state.positions.keys()) {
      const m = mints.get(mint);
      if (m !== undefined) {
        while (m.window.length > 0 && batch.slot - m.window[0].slot > FLOW_WINDOW_SLOTS) {
          m.window.shift();
        }
      }
    }

    // 3. Compute mark-to-market account equity
    let equity = state.cash;
    for (const [mint, h] of state.positions) {
      const c = state.curves.get(mint);
      const m = mints.get(mint);
      if (c !== undefined && !c.complete) {
        const val = estimateNetSellQuote(
          h.token_amount,
          c.virtual_quote_reserves,
          c.virtual_token_reserves,
          c.real_quote_reserves,
          m ? m.feeBps : fallbackFeeBps,
        );
        if (val > txFee) equity += val - txFee;
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let freeCash = state.freeCashLamports();

    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy') pendingBuy.add(pend.order.mint);
      else pendingSell.add(pend.order.mint);
    }

    const seatCap = (equity * SEAT_CAP_BPS) / BPS;
    const heldMints = [...state.positions.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    // 4. Manage exits and cushioned pyramid adds on held positions
    for (const mint of heldMints) {
      if (orders.length >= maxOrders) break;
      const h = state.positions.get(mint);
      const c = state.curves.get(mint);
      const m = mints.get(mint);
      const p = positions.get(mint);
      if (h === undefined || c === undefined || c.complete || m === undefined || p === undefined) {
        continue;
      }

      if (m.extSpot > p.peakSpot) p.peakSpot = m.extSpot;
      if (m.extRq > p.peakRq) p.peakRq = m.extRq;

      const netVal = estimateNetSellQuote(
        h.token_amount,
        c.virtual_quote_reserves,
        c.virtual_token_reserves,
        c.real_quote_reserves,
        m.feeBps,
      );
      const cost = h.cost_lamports;
      const curGain = netVal > cost ? netVal - cost : 0n;
      if (curGain > p.peakNetGain) p.peakNetGain = curGain;

      const ws = computeWindowStats(m);
      const heldSlots = batch.slot - p.openSlot;
      const quietSlots = batch.slot - m.lastTradeSlot;

      if (!pendingSell.has(mint) && freeCash >= txFee && netVal > txFee) {
        const hitHardStop = cost > 0n && netVal * 100n <= cost * HARD_STOP_PCT;

        let retainPct = BASE_RETAIN_GAIN_PCT;
        if (m.extRq >= 68n * LAMPORTS_PER_SOL) retainPct = 78n;
        else if (m.extRq >= 50n * LAMPORTS_PER_SOL) retainPct = 66n;

        const armed = cost > 0n && p.peakNetGain * 100n >= cost * ARM_GAIN_PCT;
        const hitProfitRatchet = armed && curGain * 100n <= p.peakNetGain * retainPct;
        const hitSpotTrail = p.peakSpot > 0n && m.extSpot * 100n <= p.peakSpot * SPOT_TRAIL_KEEP_PCT;
        const hitScoutStale = p.adds === 1 && heldSlots >= SCOUT_STALE_SLOTS && netVal * 100n < cost * 106n;
        const hitQuietDead = quietSlots >= QUIET_DEAD_SLOTS;

        if (hitHardStop || hitProfitRatchet || hitSpotTrail || hitScoutStale || hitQuietDead || m.rugged) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: h.token_amount,
            max_slippage_bps: EXIT_SLIPPAGE_BPS,
          });
          pendingSell.add(mint);
          freeCash -= txFee;
          continue;
        }

        // Two-stage sliced profit harvesting to lock cash & shrink remaining exit self-impact
        if (cost > 0n && h.token_amount > 1000n) {
          const valMultPct = (netVal * 100n) / cost;
          let triggerHarvest = false;
          if (
            p.harvestStage === 0 &&
            (valMultPct >= HARVEST1_MULT_PCT ||
              (m.extRq >= HARVEST1_RQ && valMultPct >= HARVEST1_RQ_MULT_PCT))
          ) {
            p.harvestStage = 1;
            triggerHarvest = true;
          } else if (
            p.harvestStage === 1 &&
            (valMultPct >= HARVEST2_MULT_PCT ||
              (m.extRq >= HARVEST2_RQ && valMultPct >= HARVEST2_RQ_MULT_PCT))
          ) {
            p.harvestStage = 2;
            triggerHarvest = true;
          }

          if (triggerHarvest) {
            const sellTokens = (h.token_amount * HARVEST_SLICE_PCT) / 100n;
            const sliceOut = estimateNetSellQuote(
              sellTokens,
              c.virtual_quote_reserves,
              c.virtual_token_reserves,
              c.real_quote_reserves,
              m.feeBps,
            );
            if (sellTokens > 0n && sliceOut > MIN_ORDER_LAMPORTS) {
              orders.push({
                side: 'sell',
                mint,
                token_amount: sellTokens,
                max_slippage_bps: HARVEST_SLIPPAGE_BPS,
              });
              pendingSell.add(mint);
              freeCash -= txFee;
              continue;
            }
          }
        }
      }

      // Cushioned Pyramid Gate: only add into confirmed demand when projected net value retains >= +6% surplus
      if (
        !pendingBuy.has(mint) &&
        !pendingSell.has(mint) &&
        batch.slot - p.lastAddSlot >= ADD_GAP_SLOTS &&
        cost < seatCap &&
        m.extRq <= MAX_ADD_RQ &&
        m.extSpot * 100n >= p.peakSpot * ADD_NEAR_PEAK_SPOT_PCT &&
        ws.netSol >= ADD_MIN_NET_LAMPORTS &&
        ws.freshBuyers >= ADD_MIN_BUYERS &&
        ws.buySol * 10n >= ws.sellSol * 15n
      ) {
        const maxBuy = state.maxBuyLamports(mint);
        const room = seatCap - cost;
        const amt = maxBuy < room ? maxBuy : room;
        if (amt >= MIN_ORDER_LAMPORTS && freeCash >= amt + txFee * 4n) {
          const projectedVal = netVal + (amt * 97n) / 100n;
          const projectedCost = cost + amt;
          if (projectedVal * 100n >= projectedCost * POST_ADD_CUSHION_PCT) {
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: amt,
              max_slippage_bps: PYRAMID_ADD_SLIPPAGE_BPS,
            });
            pendingBuy.add(mint);
            freeCash -= amt + txFee;
          }
        }
      }
    }

    // 5. Evaluate new organic scout entries
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (openSlots <= 0 || orders.length >= maxOrders) return orders;

    interface Candidate {
      mint: string;
      score: number;
      maxBuy: bigint;
    }
    const candidates: Candidate[] = [];

    for (const mint of touchedMints) {
      if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      const c = state.curves.get(mint);
      const m = mints.get(mint);
      if (c === undefined || c.complete || m === undefined) continue;
      if (ruggedCreators.has(m.creator) || m.rugged) continue;
      if (m.lossTrips >= 1) continue;
      if (batch.slot - m.lastExitSlot < REENTRY_COOLDOWN_SLOTS) continue;

      const age = batch.slot - m.createdSlot;
      const rq = m.extRq;
      if (age < MIN_AGE_SLOTS || rq < MIN_ENTRY_RQ || rq > MAX_ENTRY_RQ) continue;

      // Filter sybil launch bundles and unshaken single-whale launch buys
      if (m.launchRq > MAX_LAUNCH_RQ) continue;
      if (m.maxLaunchBuy >= WHALE_LAUNCH_BUY && m.postSellSol < m.maxLaunchBuy) continue;

      if (m.peakExtRq >= 20n * LAMPORTS_PER_SOL && rq * 100n < m.peakExtRq * HIGH_RQ_MIN_PEAK_PCT) {
        continue;
      }
      if (rq * 100n < m.peakExtRq * ENTRY_MIN_PEAK_RQ_PCT) continue;

      const maxBuy = state.maxBuyLamports(mint);
      if (maxBuy < MIN_ORDER_LAMPORTS) continue;

      // All-wallet concentration limit (including creator!)
      let maxWalletLamports = 0n;
      for (const netHeld of m.walletNet.values()) {
        if (netHeld > maxWalletLamports) maxWalletLamports = netHeld;
      }
      if (rq > 0n && maxWalletLamports * 100n > rq * MAX_WALLET_SHARE_PCT) continue;

      // Require launch overhang shakeout OR clear post-launch crowd reserve excess
      const launchShaken =
        m.launchRq <= 3n * LAMPORTS_PER_SOL ||
        m.postSellSol * 100n >= m.launchRq * 45n ||
        (m.minPostLaunchRq >= 0n && m.minPostLaunchRq * 100n <= m.launchRq * 65n);
      const crowdExcess = rq >= m.launchRq + MIN_CROWD_EXCESS_RQ;
      if (!launchShaken && !crowdExcess) continue;

      const ws = computeWindowStats(m);
      if (
        m.freshBuyers.size < MIN_FRESH_BUYERS ||
        ws.freshBuyers < MIN_WINDOW_BUYERS ||
        ws.netSol < MIN_WINDOW_NET_LAMPORTS ||
        ws.buySol * 10n < ws.sellSol * MIN_WINDOW_BUY_SELL_X10
      ) {
        continue;
      }

      const score = Number(ws.netSol / 1_000_000n) + ws.freshBuyers * 400;
      candidates.push({ mint, score, maxBuy });
    }

    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
    });

    for (const cand of candidates) {
      if (openSlots <= 0 || orders.length >= maxOrders) break;
      const amt = cand.maxBuy < SCOUT_CAP_LAMPORTS ? cand.maxBuy : SCOUT_CAP_LAMPORTS;
      if (amt < MIN_ORDER_LAMPORTS || freeCash < amt + txFee * 4n) continue;

      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: amt,
        max_slippage_bps: SCOUT_BUY_SLIPPAGE_BPS,
      });
      pendingBuy.add(cand.mint);
      freeCash -= amt + txFee;
      openSlots -= 1;
    }

    return orders;
  },
});
