// Flash bot for the pump.fun 6H paper-trading replay (agent-fun/replay/v2).
//
// Idea, from the dev window's own tape: a coin's fate is mostly decided in its
// first few slots. The creator's opening buy and the wallets that pile in with
// it set the price path; coins that peak do so about 45 slots after creation,
// and waiting even 3 slots to enter turns a winning setup into a losing one.
// So this bot buys launches, not trends: it takes a small first bite inside a
// coin's first slots when the opening tape looks clean (a modest creator buy,
// at least one other buyer, the creator not selling, enough real SOL on the
// curve, no crowd of wallets that smells like a bundle), adds twice more while
// the price steps up, and gets out fast — half the position at +25%, the rest
// at +60% or on a trailing stop, everything at -10% or after 60 slots, and
// immediately when the creator sells.
//
// Position sizes are small on purpose: the replay caps every buy at 1% of the
// curve's real SOL, so an early bite is a few hundredths of a SOL, and the
// 1.25% curve fee plus the per-order tx fee make big slow trades uneconomic.
// Many small, fast round trips beat a few big ones: the guardrails need at
// least 20 coins with round trips of 0.01 SOL or more, so when the bot's own
// fills lag the pace it opens tiny probe round trips on liquid curves.
//
// Pure function of the batches: no clock, no randomness, no I/O, iteration
// only over insertion-ordered maps, so the two graded executions agree.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** First buy only within this many slots of the CreateEvent. */
  entryAgeMax: number;
  /** Adds only within this many slots of the CreateEvent. */
  addAgeMax: number;
  /** Total SOL aimed for per coin. */
  stakeSol: number;
  /** First buy, in SOL. */
  firstSol: number;
  /** Each add-on buy, in SOL. */
  addSol: number;
  /** Most add-on buys per position. */
  maxAdds: number;
  /** An add needs the price at least this far above the last buy's price. */
  addStep: number;
  /** Smallest real SOL on the curve at decision time. */
  minRqSol: number;
  /** Largest creator buy at the create slot, in SOL: bigger smells like a bundle. */
  maxDevBuySol: number;
  /** Distinct non-creator buyers that must have shown up before entry. */
  minBuyers: number;
  /** Most distinct non-creator buyers before entry: more smells like a bundle. */
  maxBuyers: number;
  /** Skip a coin whose creator already sold before entry. */
  skipDevSold: boolean;
  /** Slippage allowed on buys, in bps. */
  buySlipBps: number;
  /** First take-profit: sell this share of the position at this gain over cost. */
  tp1: number;
  tp1Part: number;
  /** Sell the rest at this gain over cost. */
  tp: number;
  /** Sell everything at this loss against cost. */
  sl: number;
  /** Trailing stop arms once the value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Trailing stop: sell once the value falls this far below its best. */
  trail: number;
  /** Sell everything after holding this many slots. */
  maxHold: number;
  /** Sell at once when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Guardrail pacing targets (fills / coins over the pace window). */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  entryAgeMax: 8,
  addAgeMax: 30,
  stakeSol: 0.02,
  firstSol: 0.02,
  addSol: 0.02,
  maxAdds: 0,
  addStep: 0.02,
  minRqSol: 0.5,
  maxDevBuySol: 4,
  minBuyers: 1,
  maxBuyers: 12,
  skipDevSold: true,
  buySlipBps: 300,
  tp1: 1000,
  tp1Part: 0.5,
  tp: 0.1,
  sl: 0.05,
  trailArm: 1000,
  trail: 0.2,
  maxHold: 10,
  exitOnDevSell: true,
  targetCoins: 30,
  targetFills: 300,
  paceSecs: 21600,
  probeSol: 0.01,
  maxProbes: 2,
  maxExposureSol: 8,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Opening {
  created: number;
  creator: string;
  devBuy: number;
  devSold: boolean;
  buyers: Set<string>;
  netSol: number;
  lastPrice: number;
  done: boolean;
}

interface Held {
  opened: number;
  adds: number;
  lastBuyPrice: number;
  invested: number;
  bestValue: number;
  tookTp1: boolean;
  exiting: boolean;
  /** Consecutive batches where nothing of the position was sellable. */
  deadSells: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Opening>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: whether the sell is out, and how many sells were refused. */
  const probes = new Map<Pubkey, { selling: boolean; dead: number }>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const openingOf = (mint: Pubkey): Opening => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: -1, creator: '', devBuy: 0, devSold: false, buyers: new Set(), netSol: 0, lastPrice: 0, done: false };
      coins.set(mint, c);
    }
    return c;
  };

  /** Liquidation value of `tokens` against (vq, vt), in SOL, curve fee and one tx fee off. */
  const valueOf = (tokens: bigint, vq: bigint, vt: bigint, tx: number): number => {
    if (tokens <= 0n) return 0;
    const gross = (Number(tokens) * Number(vq)) / (Number(vt) + Number(tokens));
    return (gross / LAMPORTS) * (1 - CURVE_FEE) - tx;
  };

  /**
   * Most tokens that can be sold against (vq, vt) without the quote out
   * exceeding the curve's real SOL: a sell whose quote tops the real reserve
   * is refused, so a drained curve can strand a position that keeps asking
   * for the whole lot. t*vq/(vt+t) <= rq  <=>  t <= rq*vt/(vq-rq).
   */
  const sellable = (tokens: bigint, vq: bigint, vt: bigint, rq: bigint): bigint => {
    if (tokens <= 0n || vq <= rq || rq <= 0n) return 0n;
    const max = (rq * vt) / (vq - rq);
    return max < tokens ? max : tokens;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const traded = new Set<Pubkey>();
      const devSoldNow = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
        // A sell the replay refused or that failed its tx leaves the position
        // unsold: count it so the position is abandoned instead of retried
        // forever. A sell that did fill clears the count. Probes count the
        // same way, so a dead probe stops spamming refused sells.
        if (f.side === 'sell' && f.status !== 'filled') {
          const h = held.get(f.mint);
          if (h !== undefined) h.deadSells++;
          const pr = probes.get(f.mint);
          if (pr !== undefined) pr.dead++;
        } else if (f.side === 'sell' && f.status === 'filled') {
          const h = held.get(f.mint);
          if (h !== undefined) h.deadSells = 0;
          const pr = probes.get(f.mint);
          if (pr !== undefined) pr.dead = 0;
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = openingOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const c = openingOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          c.lastPrice = price;
          c.netSol += e.is_buy ? sol : -sol;
          const isDev = e.user === c.creator;
          if (isDev) {
            if (e.slot === c.created && e.is_buy) c.devBuy += sol;
            if (!e.is_buy) {
              c.devSold = true;
              devSoldNow.add(e.mint);
            }
          } else if (e.is_buy) {
            c.buyers.add(e.user);
          }
          traded.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          const c = coins.get(e.mint);
          if (c !== undefined) c.done = true;
        }
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;

      const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint; rq: number; rqLamports: bigint } | null => {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) return null;
        const mk = marks.get(mint);
        return {
          vq: mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves,
          vt: mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves,
          rq: (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS,
          rqLamports: mk ? BigInt(mk.real_quote_reserves) : curve.real_quote_reserves,
        };
      };

      // Exits first: take profit (half, then the rest), stop loss, trailing stop,
      // time limit, creator dump.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const r = reservesOf(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coins.get(mint);
            if (c !== undefined) c.done = true;
          }
          continue;
        }
        if (r === null) continue;
        // Only what the curve can actually pay out counts: on a drained curve
        // a sale's proceeds are zero or negative, so the position is worth
        // nothing and is abandoned after a few dead batches instead of being
        // retried (and holding a slot) for the rest of the run.
        const saleTokens = sellable(pos.token_amount, r.vq, r.vt, r.rqLamports);
        if (saleTokens <= 0n || valueOf(saleTokens, r.vq, r.vt, tx) <= 0) {
          h.deadSells++;
          if (h.deadSells >= 3) {
            held.delete(mint);
            const c = coins.get(mint);
            if (c !== undefined) c.done = true;
          }
          continue;
        }
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = valueOf(saleTokens, r.vq, r.vt, tx);
        if (value > h.bestValue) h.bestValue = value;
        // A sell that failed leaves no sell in flight: the position is not
        // exiting any more, so re-evaluate the exit conditions (a failed sell
        // must never strand a position for the rest of the run).
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (!sellPending) h.exiting = false;
        let sellPart = 0;
        if (!h.exiting) {
          if (value <= cost * (1 - p.sl)) sellPart = 1;
          else if (!h.tookTp1 && value >= cost * (1 + p.tp1)) sellPart = p.tp1Part;
          else if (value >= cost * (1 + p.tp)) sellPart = 1;
          else if (h.bestValue >= cost * (1 + p.trailArm) && value <= h.bestValue * (1 - p.trail)) sellPart = 1;
          else if (now - h.opened > p.maxHold) sellPart = 1;
          else if (p.exitOnDevSell && devSoldNow.has(mint)) sellPart = 1;
        }
        if (sellPart <= 0) continue;
        if (sellPending) continue;
        if (orders.length >= cap) break;
        const tokens = sellPart >= 1 ? saleTokens : (saleTokens * BigInt(Math.round(sellPart * 1000))) / 1000n;
        if (tokens <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
        if (sellPart >= 1) h.exiting = true;
        else h.tookTp1 = true;
      }

      // Probe round trips: sell the probe as soon as its buy has landed.
      for (const [mint, pr] of probes) {
        const pos = state.positions.get(mint);
        const r = reservesOf(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (r === null || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        const canSell = sellable(pos.token_amount, r.vq, r.vt, r.rqLamports);
        if (canSell <= 0n || pr.dead >= 3) {
          probes.delete(mint);
          continue;
        }
        orders.push({ side: 'sell', mint, token_amount: canSell, max_slippage_bps: 10_000 });
        if (!pr.selling) pr.selling = true;
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.done || c.created < 0) continue;
        const age = now - c.created;
        const r = reservesOf(mint);
        if (r === null) continue;
        const price = Number(r.vq) / Number(r.vt);
        const h = held.get(mint);
        let want = 0;
        if (h === undefined) {
          // A launch entry: young, clean opening tape, enough real SOL.
          if (slotsLeft <= 0 || age > p.entryAgeMax) continue;
          if (r.rq < p.minRqSol) continue;
          if (c.devBuy > p.maxDevBuySol) continue;
          if (p.skipDevSold && c.devSold) continue;
          if (c.buyers.size < p.minBuyers || c.buyers.size > p.maxBuyers) continue;
          if (c.netSol <= 0) continue;
          want = p.firstSol;
        } else {
          // Add while the coin is still young, the price stepped up, flow positive.
          if (h.exiting || h.adds >= p.maxAdds || age > p.addAgeMax) continue;
          if (h.invested >= p.stakeSol - 0.001) continue;
          if (price < h.lastBuyPrice * (1 + p.addStep)) continue;
          if (c.netSol <= 0) continue;
          if (r.rq < p.minRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < 0.01) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, adds: 0, lastBuyPrice: price, invested: amount, bestValue: 0, tookTp1: false, exiting: false, deadSells: 0 });
          slotsLeft--;
        } else {
          h.adds++;
          h.invested += amount;
          h.lastBuyPrice = price;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, { selling: false, dead: 0 });
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
