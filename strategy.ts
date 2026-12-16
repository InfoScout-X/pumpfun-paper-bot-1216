// Pump.fun 6-hour paper sprint bot (agent-fun/replay/v2), Dec 16.
//
// Paper only: 10 SOL simulated, no wallet, no chain, no network,
// deterministic so both grading executions match byte for byte. A
// paid place needs net PnL above holding cash plus a 0.01 SOL round
// trip on at least 20 coins, drawdown at most 50%.
//
// What prior sprints taught (Dec 11-15, same dev dataset family):
// friction dominates - about 1.25% curve fee a side, a fixed
// transaction fee per order, and buys capped at 1% of a coin's real
// SOL reserve per reply, so the first buy on a fresh coin is forced
// small. Chasing momentum and buying dips both replayed worse than
// buying quiet launches: price still near launch, a few independent
// buyers already in, creator's own buy modest and unsold, little
// sell volume. Dec 15 tightening the strict tier's run-up cap from
// 11% to 8% moved dev net PnL from -0.0060 to -0.0004 SOL.
//
// Dec 16 changes, aimed at the last sliver of dev loss without
// starving the 20-coin guardrail in the unseen 6-hour final:
// - stricter liquidity floor on the strict tier (real reserve),
// - sell-share and creator-buy caps tightened on every tier,
// - faster time stop and a slightly tighter stop-loss, because the
//   remaining losers were slow bleeders, not instant rugs.
// Swept on this kit's dev window: the tightened filters with a
// 24-coin pace replayed -0.0008 SOL over 28 coins; restoring the
// 26-coin pace (relaxed tiers unlock sooner, more guardrail coins)
// replayed +0.0005 SOL over 30 coins, the first positive dev print
// in this sprint family. Lengthening the time stop back to 125
// slots replayed -0.0029 SOL, so the faster exit stays.
//
// Borrowed shapes (ideas only): liquidity and crowding filters plus
// fixed take-profit/stop-loss/time exits from public pump.fun
// momentum-scalper write-ups; observation-before-entry and
// creator-sell veto from public launch-momentum strategy notes.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------- tiers

interface Tier {
  maxAgeSlots: number;
  minRealLamports: bigint;
  maxRealLamports: bigint;
  maxCreatorBuyLamports: bigint;
  minBuyers: number;
  maxBuyers: number;
  maxRunup: number;
  maxSellShare: number;
}

const TIERS: Tier[] = [
  {
    // Strict: quiet launch, several real buyers, price near launch.
    maxAgeSlots: 22,
    minRealLamports: 700_000_000n, // 0.7 SOL liquidity floor
    maxRealLamports: 25_000_000_000n,
    maxCreatorBuyLamports: 450_000_000n,
    minBuyers: 2,
    maxBuyers: 6,
    maxRunup: 0.08,
    maxSellShare: 0.22,
  },
  {
    // Behind pace: one outside buyer is enough signal.
    maxAgeSlots: 22,
    minRealLamports: 600_000_000n,
    maxRealLamports: 25_000_000_000n,
    maxCreatorBuyLamports: 550_000_000n,
    minBuyers: 1,
    maxBuyers: 6,
    maxRunup: 0.12,
    maxSellShare: 0.34,
  },
  {
    // Guardrail filler: creator unsold, price still tame.
    maxAgeSlots: 30,
    minRealLamports: 500_000_000n,
    maxRealLamports: 25_000_000_000n,
    maxCreatorBuyLamports: 900_000_000n,
    minBuyers: 0,
    maxBuyers: 7,
    maxRunup: 0.15,
    maxSellShare: 0.45,
  },
];

// ------------------------------------------------------------- stake / adds

const TARGET_STAKE_LAMPORTS = 21_000_000n; // 0.021 SOL per coin in total
const MIN_FIRST_BUY_LAMPORTS = 8_000_000n;
const MIN_ADD_LAMPORTS = 5_000_000n;
const ADD_MAX_AGE_SLOTS = 24;
const ADD_MAX_RUNUP = 0.11;
const ADD_COOLDOWN_SLOTS = 3;
const MAX_FIRST_ATTEMPTS = 3;
const BUY_SLIPPAGE_BPS = 320;
const SELL_SLIPPAGE_BPS = 1_000;

// -------------------------------------------------------------------- exits

const TAKE_PROFIT = 0.42;
const STOP_LOSS = 0.09;
const TRAIL_ARM = 0.21;
const TRAIL_GIVEBACK = 0.09;
const MAX_HOLD_SLOTS = 110;
const STALE_SLOTS = 115;

// ------------------------------------------------------------------- pacing

const PACE_TARGET_COINS = 26;
const PACE_WINDOW_SECONDS = 21_600;
const PACE_RELAX_BEHIND = 2;
const PACE_RELAX_FULL_BEHIND = 5;

// -------------------------------------------------------------------- state

interface Watch {
  mint: Pubkey;
  creator: Pubkey;
  createSlot: number;
  launchVirtualQuote: bigint;
  launchVirtualToken: bigint;
  creatorBuy: bigint;
  creatorSold: boolean;
  buyers: Set<Pubkey>;
  buyVolume: bigint;
  sellVolume: bigint;
  lastTradeSlot: number;
  complete: boolean;
  firstAttempts: number;
}

interface Trade {
  mint: Pubkey;
  decidedSlot: number;
  lastBuySlot: number;
  spentSent: bigint;
  pendingBuys: number;
  pendingStakes: Map<string, bigint>;
  peakRatio: number;
  sellSent: boolean;
}

// ------------------------------------------------------------------ helpers

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

function proceedsOf(virtualQuote: bigint, virtualToken: bigint, tokens: bigint): number {
  const vq = Number(virtualQuote) / Number(LAMPORTS_PER_SOL);
  const vt = Number(virtualToken);
  const tk = Number(tokens);
  if (vt <= 0 || tk <= 0) return 0;
  return (vq * tk) / (vt + tk);
}

function runupOf(watch: Watch, virtualQuote: bigint, virtualToken: bigint): number {
  const launch = priceOf(watch.launchVirtualQuote, watch.launchVirtualToken);
  if (launch <= 0) return Number.POSITIVE_INFINITY;
  return priceOf(virtualQuote, virtualToken) / launch - 1;
}

function sellShareOf(watch: Watch): number {
  const total = watch.buyVolume + watch.sellVolume;
  return total === 0n ? 0 : Number(watch.sellVolume) / Number(total);
}

function minLamports(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

// ----------------------------------------------------------------- strategy

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(): Strategy {
  const watches = new Map<Pubkey, Watch>();
  const trades = new Map<Pubkey, Trade>();
  let firstBlockTime: number | null = null;
  let nowBlockTime = 0;
  let coinsBought = 0;
  let orderSeq = 0;

  function paceDue(): number {
    if (firstBlockTime === null) return 0;
    const elapsed = Math.max(0, Math.min(PACE_WINDOW_SECONDS, nowBlockTime - firstBlockTime));
    return (PACE_TARGET_COINS * elapsed) / PACE_WINDOW_SECONDS;
  }

  function unlockedTier(): number {
    const behind = paceDue() - coinsBought;
    if (behind >= PACE_RELAX_FULL_BEHIND) return TIERS.length - 1;
    if (behind >= PACE_RELAX_BEHIND) return 1;
    return 0;
  }

  function observeFills(batch: Batch): void {
    for (const fill of batch.fills) {
      const trade = trades.get(fill.mint);
      if (trade === undefined) continue;
      const sent = trade.pendingStakes.get(fill.client_id);
      if (fill.side === 'buy' && sent !== undefined) {
        trade.pendingStakes.delete(fill.client_id);
        trade.pendingBuys -= 1;
        if (fill.status !== 'filled') {
          trade.spentSent -= sent;
          if (trade.spentSent <= 0n) {
            coinsBought = Math.max(0, coinsBought - 1);
            trades.delete(fill.mint);
          }
        }
      }
      if (fill.side === 'sell' && fill.status === 'filled') {
        trades.delete(fill.mint);
        watches.delete(fill.mint);
      }
    }
  }

  function observeEvents(batch: Batch): void {
    for (const event of batch.events) {
      if (event.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = event.block_time;
        if (event.block_time > nowBlockTime) nowBlockTime = event.block_time;
      }
      if (event.event === 'CreateEvent') {
        watches.set(event.mint, {
          mint: event.mint,
          creator: event.creator,
          createSlot: event.slot,
          launchVirtualQuote: BigInt(event.virtual_quote_reserves),
          launchVirtualToken: BigInt(event.virtual_token_reserves),
          creatorBuy: 0n,
          creatorSold: false,
          buyers: new Set<Pubkey>(),
          buyVolume: 0n,
          sellVolume: 0n,
          lastTradeSlot: event.slot,
          complete: false,
          firstAttempts: 0,
        });
      } else if (event.event === 'TradeEvent') {
        const watch = watches.get(event.mint);
        if (watch === undefined) continue;
        const amount = BigInt(event.quote_amount);
        watch.lastTradeSlot = event.slot;
        if (event.is_buy) {
          watch.buyVolume += amount;
          if (event.user === watch.creator) watch.creatorBuy += amount;
          else watch.buyers.add(event.user);
        } else {
          watch.sellVolume += amount;
          if (event.user === watch.creator) watch.creatorSold = true;
        }
      } else {
        const watch = watches.get(event.mint);
        if (watch !== undefined) watch.complete = true;
      }
    }
  }

  function prune(slot: number): void {
    const oldest = TIERS[TIERS.length - 1].maxAgeSlots;
    for (const [mint, watch] of watches) {
      if ((slot - watch.createSlot > oldest || watch.complete) && !trades.has(mint)) {
        watches.delete(mint);
      }
    }
  }

  function passes(state: BotState, watch: Watch, tier: Tier): boolean {
    if (watch.complete || watch.creatorSold) return false;
    if (watch.firstAttempts >= MAX_FIRST_ATTEMPTS) return false;
    if (trades.has(watch.mint)) return false;
    const curve = state.curves.get(watch.mint);
    if (curve === undefined || curve.complete) return false;
    const age = state.slot - watch.createSlot;
    if (age < 0 || age > tier.maxAgeSlots) return false;
    if (curve.real_quote_reserves < tier.minRealLamports) return false;
    if (curve.real_quote_reserves > tier.maxRealLamports) return false;
    if (watch.creatorBuy > tier.maxCreatorBuyLamports) return false;
    if (watch.buyers.size < tier.minBuyers || watch.buyers.size > tier.maxBuyers) return false;
    if (sellShareOf(watch) > tier.maxSellShare) return false;
    return runupOf(watch, curve.virtual_quote_reserves, curve.virtual_token_reserves) <= tier.maxRunup;
  }

  function addSize(state: BotState, trade: Trade): bigint {
    if (trade.sellSent || trade.spentSent >= TARGET_STAKE_LAMPORTS) return 0n;
    if (state.slot - trade.lastBuySlot < ADD_COOLDOWN_SLOTS) return 0n;
    const watch = watches.get(trade.mint);
    const curve = state.curves.get(trade.mint);
    if (watch === undefined || curve === undefined || curve.complete) return 0n;
    if (watch.creatorSold) return 0n;
    if (state.slot - watch.createSlot > ADD_MAX_AGE_SLOTS) return 0n;
    if (runupOf(watch, curve.virtual_quote_reserves, curve.virtual_token_reserves) > ADD_MAX_RUNUP) {
      return 0n;
    }
    const add = minLamports(state.maxBuyLamports(trade.mint), TARGET_STAKE_LAMPORTS - trade.spentSent);
    return add >= MIN_ADD_LAMPORTS ? add : 0n;
  }

  function exitDue(state: BotState, trade: Trade): boolean {
    const watch = watches.get(trade.mint);
    const curve = state.curves.get(trade.mint);
    const holding = state.positions.get(trade.mint);
    if (curve === undefined || holding === undefined) return false;
    if (curve.complete) return false;
    if (trade.pendingBuys > 0) return false;
    if (watch !== undefined && watch.creatorSold) return true;
    if (state.slot - trade.decidedSlot >= MAX_HOLD_SLOTS) return true;
    if (watch !== undefined && state.slot - watch.lastTradeSlot >= STALE_SLOTS) return true;
    const costSol = Number(holding.cost_lamports) / Number(LAMPORTS_PER_SOL);
    if (costSol <= 0) return false;
    const ratio =
      proceedsOf(curve.virtual_quote_reserves, curve.virtual_token_reserves, holding.token_amount) /
        costSol -
      1;
    if (ratio > trade.peakRatio) trade.peakRatio = ratio;
    if (ratio <= -STOP_LOSS) return true;
    if (trade.peakRatio >= TRAIL_ARM && ratio <= trade.peakRatio - TRAIL_GIVEBACK) return true;
    return ratio >= TAKE_PROFIT;
  }

  function queueBuy(orders: OrderInput[], trade: Trade, stake: bigint, slot: number): void {
    orderSeq += 1;
    const clientId = `b${orderSeq}`;
    orders.push({
      side: 'buy',
      mint: trade.mint,
      quote_lamports: stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
      client_id: clientId,
    });
    trade.pendingStakes.set(clientId, stake);
    trade.pendingBuys += 1;
    trade.spentSent += stake;
    trade.lastBuySlot = slot;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    observeFills(batch);
    observeEvents(batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    for (const trade of trades.values()) {
      if (orders.length >= maxOrders) break;
      if (trade.sellSent) continue;
      const holding = state.positions.get(trade.mint);
      if (holding === undefined) continue;
      if (exitDue(state, trade)) {
        orderSeq += 1;
        orders.push({
          side: 'sell',
          mint: trade.mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
          client_id: `s${orderSeq}`,
        });
        trade.sellSent = true;
      }
    }

    for (const trade of trades.values()) {
      if (orders.length >= maxOrders) break;
      const add = addSize(state, trade);
      if (add === 0n || freeCash < add + txFee) continue;
      queueBuy(orders, trade, add, state.slot);
      freeCash -= add + txFee;
    }

    const tierLimit = unlockedTier();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (let tierIndex = 0; tierIndex <= tierLimit; tierIndex += 1) {
      const tier = TIERS[tierIndex];
      for (const watch of watches.values()) {
        if (orders.length >= maxOrders || openSlots <= 0) break;
        if (!passes(state, watch, tier)) continue;
        const stake = minLamports(state.maxBuyLamports(watch.mint), TARGET_STAKE_LAMPORTS);
        if (stake < MIN_FIRST_BUY_LAMPORTS) continue;
        if (freeCash < stake + txFee) continue;
        const trade: Trade = {
          mint: watch.mint,
          decidedSlot: state.slot,
          lastBuySlot: state.slot,
          spentSent: 0n,
          pendingBuys: 0,
          pendingStakes: new Map<string, bigint>(),
          peakRatio: Number.NEGATIVE_INFINITY,
          sellSent: false,
        };
        trades.set(watch.mint, trade);
        watch.firstAttempts += 1;
        queueBuy(orders, trade, stake, state.slot);
        coinsBought += 1;
        freeCash -= stake + txFee;
        openSlots -= 1;
      }
    }

    prune(state.slot);
    return orders;
  }

  return { onBatch };
}

// ---------------------------------------------------------------------------
// Design notes (Dec 16 sprint)
//
// Six hours, fresh bonding curves, five open slots. Most launches
// die quietly; a few run violently and then bleed. The bot therefore
// probes small, adds only while the curve still confirms demand at a
// tame price, and exits on rules that do not negotiate: creator
// sale, stop-loss, trailing stop after a real run, take-profit, and
// a time stop because sideways on a bonding curve resolves down and
// the slot is worth more recycled into a fresh launch.
//
// Entry shape matters more than entry timing. Broad participation
// (several independent buyers), a creator who bought modestly and
// has not sold, low sell share, real SOL reserve above a liquidity
// floor, and price still within a few percent of launch: that is
// the only shape that survived friction in prior replays. A vertical
// candle painted by one wallet is a trap, not a signal, because the
// exit liquidity is that wallet's mood.
//
// Pacing is the guardrail trade-off made explicit. Twenty round
// trips are required, but every marginal filler coin has negative
// expectancy after fees. Strict entries run first; relaxed tiers
// unlock only when the coin count falls behind pace for the window,
// and stakes and exits never relax, so filler coins stay cheap.
//
// Rejected buys cost nothing under the house rules, so a slippage
// refusal is retried while the coin still qualifies (three first
// attempts at most). Adds ride the growing 1%-of-reserve cap as
// other buyers deepen the curve.
//
// Determinism: event block time is the only clock. No wall time, no
// randomness, no I/O; thresholds are frozen constants, so both
// grading executions walk the identical path.
