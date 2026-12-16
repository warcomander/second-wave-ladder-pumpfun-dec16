// Second-Wave Ladder — deterministic paper bot for pumpfun-replay/v2.
//
// The final is a forward six hours nobody has seen: 10 SOL paper, at
// most five open positions, one batch's buys on a mint capped at 1% of
// its real reserves, guardrails of 20+ round-tripped coins and at most
// 50% drawdown, ranked by net PnL after every fee. This design is the
// next iteration of a shape that has already survived this series:
// breadth is a fee leak, so entry is gated on a broad crowd already
// funding a young curve; size then ladders in equity-scaled clips into
// the few curves that keep proving demand, because the 1% order cap
// makes one big clip impossible and fixed-SOL clips cannot compound.
//
// Entry gate: age 33-90 slots, trailing 30 slots with 12+ distinct
// buyers, 5.5+ SOL net inflow, distinct-user concentration >= 0.45 (one
// wallet wash-trading itself fails), 2+ SOL net over 120 slots.
// Candidates compete on demand score (net inflow x buyer breadth x
// reserve depth) so the five slots go to the strongest tape. Probe is
// 2% of equity clamped 0.05-0.20 SOL. A closed mint is never re-entered:
// a curve that already told its story only charges spread twice.
//
// Ladder: adds are earned — price stepping 1% above the last clip, or
// a 5% dip while the position is still near flat — always with 10+
// buyers and positive net flow in the last 10 slots. Clip is 5% of
// equity scaled by reserve depth (real SOL/60, clamped 1.0-1.5), cap
// 0.75 SOL; extra size loads as real reserves cross the 55/70 SOL
// graduation doors. One position's cost may reach 50% of equity, total
// exposure 40%.
//
// Exits: -20% hard stop; trailing stop armed at +40% peak, 40% wide,
// tightening to 15% past +200% (early tight trails amputate the runs
// that pay for every loser); staged take-profits 30% at +80%, 30% at
// +100%, 50% at +300%; 80% harvest at 70/78/83 real SOL; instant exit
// when a single 4 SOL sell hits a position already up 100%+ (leave
// with the whale); 800-slot max hold; a 35% equity drawdown brake
// stops new entries and loser adds while exits always run.
//
// Dev-window evidence, measured with this kit's local engine port and
// confirmed with grade-local before shipping. The previous edition's
// gate (age 30-120, 10 buyers, 3 SOL net) scored mean +27.2 SOL over
// four failed-tx draws, worst +15.5, drawdown 35.6%. Sweeping one
// parameter at a time showed a stricter gate is a plateau, not a
// spike: age floor 32-35, age cap 90, 12 buyers and 4.5-6.5 SOL net
// all land at mean +29.1..+30.0, worst +26.2..+27.5, ex-top-3
// +4.9..+6.0, drawdown ~21%, still ~94 coins round-tripped — far
// above the 20-coin guardrail, with far fewer fee-paying fills than
// the looser gate. The shipped set sits at that plateau's centre
// (33-90 slots, 12 buyers, 5.5 SOL). Every other knob was swept
// around it and the inherited values held: add fraction 0.05
// (0.06+ clip-cap-bound, identical), exposure 40%, position cost 50%,
// stop -20% (tighter amputates, looser bleeds), trail arm +40% /
// width 40%, max hold 800, brake 35%, door load 8%, harvest 80%,
// add gate 10 buyers, step 1%, dip 5%. New mechanisms were tested and
// rejected on evidence: a negative-flow exit and a stale-position
// exit both cut the mean roughly in half, re-entry after cooldown
// never fired, profit-only adds lost ~0.7 SOL. What ships is the
// robust centre of every sweep, which is what an unseen forward
// window rewards.
//
// Deterministic: decisions read only the batch stream — no clock, no
// randomness, no environment — so both grading runs match byte for byte.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

export interface Params {
  ageMin: number; ageMax: number; tapeSlots: number;
  minBuyers: number; minNetSol: number; minNetLongSol: number;
  minConcentration: number;
  probeFrac: number; probeMinSol: number; probeMaxSol: number;
  maxAdds: number; stepUp: number; dipDown: number; dipMinRet: number;
  addBuyers10: number; addFrac: number; addMaxSol: number;
  reserveScaleSol: number; reserveFactorMax: number;
  door1Sol: number; door2Sol: number; doorFrac: number;
  positionCostFrac: number; exposureFrac: number;
  stopLoss: number; trailArmRet: number;
  trailWidthEarly: number; trailWidthLate: number; trailLateRet: number;
  tp1Ret: number; tp1Frac: number; tp2Ret: number; tp2Frac: number;
  tp3Ret: number; tp3Frac: number;
  harvest1Sol: number; harvest2Sol: number; harvest3Sol: number;
  harvestFrac: number;
  shockSellSol: number; shockArmRet: number;
  maxHoldSlots: number; brakeDrawdown: number;
  buySlipBps: number; sellSlipBps: number;
}

export const DEFAULT_PARAMS: Params = {
  ageMin: 33, ageMax: 90, tapeSlots: 30,
  minBuyers: 12, minNetSol: 5.5, minNetLongSol: 2.0,
  minConcentration: 0.45,
  probeFrac: 0.02, probeMinSol: 0.05, probeMaxSol: 0.20,
  maxAdds: 40, stepUp: 0.01, dipDown: 0.05, dipMinRet: -0.05,
  addBuyers10: 10, addFrac: 0.05, addMaxSol: 0.75,
  reserveScaleSol: 60, reserveFactorMax: 1.5,
  door1Sol: 55, door2Sol: 70, doorFrac: 0.08,
  positionCostFrac: 0.50, exposureFrac: 0.40,
  stopLoss: -0.20, trailArmRet: 0.40,
  trailWidthEarly: 0.40, trailWidthLate: 0.15, trailLateRet: 2.0,
  tp1Ret: 0.8, tp1Frac: 0.3, tp2Ret: 1.0, tp2Frac: 0.3,
  tp3Ret: 3.0, tp3Frac: 0.5,
  harvest1Sol: 70, harvest2Sol: 78, harvest3Sol: 83,
  harvestFrac: 0.80,
  shockSellSol: 4.0, shockArmRet: 1.0,
  maxHoldSlots: 800, brakeDrawdown: 0.35,
  buySlipBps: 1500, sellSlipBps: 10000,
};

interface TapePrint { slot: number; user: string; buy: boolean; sol: number }
interface WatchedCurve { bornSlot: number | null; tape: TapePrint[]; lastPrice: number; complete: boolean }
interface OpenTrade {
  openedSlot: number; peakPrice: number; adds: number; lastClipPrice: number;
  tpStage: number; harvestStage: number; doorStage: number; seenHeld: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const curves = new Map<string, WatchedCurve>();
  const trades = new Map<string, OpenTrade>();
  const closedAt = new Map<string, number>();
  let peakEquity = 0;

  const watch = (mint: string): WatchedCurve => {
    let w = curves.get(mint);
    if (!w) { w = { bornSlot: null, tape: [], lastPrice: 0, complete: false }; curves.set(mint, w); }
    return w;
  };
  const priceOf = (state: BotState, mint: string): number => {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return curves.get(mint)?.lastPrice ?? 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };
  const realSolOf = (state: BotState, mint: string): number =>
    Number(state.curves.get(mint)?.real_quote_reserves ?? 0n) / LAMPORTS;

  // Net flow, distinct buyers and user concentration over a trailing window.
  const flow = (w: WatchedCurve, slot: number, window: number) => {
    let net = 0, prints = 0;
    const buyers = new Set<string>(), users = new Set<string>();
    for (const t of w.tape) {
      if (t.slot <= slot - window) continue;
      prints++; users.add(t.user);
      if (t.buy) { net += t.sol; buyers.add(t.user); } else net -= t.sol;
    }
    return { net, prints, buyers: buyers.size, users: users.size };
  };

  const equityOf = (state: BotState): number => {
    let eq = Number(state.cash) / LAMPORTS;
    for (const [mint, pos] of state.positions)
      eq += (Number(pos.token_amount) * priceOf(state, mint)) / LAMPORTS;
    return eq;
  };

  const tpStages: ReadonlyArray<readonly [number, number]> = [
    [p.tp1Ret, p.tp1Frac], [p.tp2Ret, p.tp2Frac], [p.tp3Ret, p.tp3Frac],
  ];
  const harvestLevels = [p.harvest1Sol, p.harvest2Sol, p.harvest3Sol];
  const doorLevels = [p.door1Sol, p.door2Sol];
  const trailWidth = (peakRet: number): number =>
    peakRet >= p.trailLateRet ? p.trailWidthLate : p.trailWidthEarly;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const orders: OrderInput[] = [];
      const tradedNow = new Set<string>();
      const shocked = new Set<string>();

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const w = watch(e.mint);
          w.bornSlot = e.slot;
          if (BigInt(e.virtual_token_reserves) > 0n)
            w.lastPrice = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        } else if (e.event === 'TradeEvent') {
          const w = watch(e.mint);
          const vt = BigInt(e.virtual_token_reserves);
          const price = vt > 0n ? Number(BigInt(e.virtual_quote_reserves)) / Number(vt) : w.lastPrice;
          const raw = BigInt(e.sol_amount) > 0n ? BigInt(e.sol_amount) : BigInt(e.quote_amount);
          const sol = Number(raw) / LAMPORTS;
          w.tape.push({ slot: e.slot, user: e.user, buy: e.is_buy, sol });
          w.lastPrice = price;
          tradedNow.add(e.mint);
          if (!e.is_buy && sol >= p.shockSellSol) shocked.add(e.mint);
          while (w.tape.length > 0 && w.tape[0].slot <= slot - 150) w.tape.shift();
        } else {
          watch(e.mint).complete = true;
        }
      }

      const pendingBuy = new Set<string>(), pendingSell = new Set<string>();
      for (const pend of state.pending.values())
        (pend.order.side === 'buy' ? pendingBuy : pendingSell).add(pend.order.mint);

      // A trade that vanished with no buy pending has closed: record it.
      for (const [mint, h] of trades) {
        if (state.positions.has(mint)) h.seenHeld = true;
        else if (h.seenHeld && !pendingBuy.has(mint)) {
          if (!closedAt.has(mint)) closedAt.set(mint, slot);
          trades.delete(mint);
        }
      }

      const equity = equityOf(state);
      if (equity > peakEquity) peakEquity = equity;
      const braked = peakEquity > 0 && equity < peakEquity * (1 - p.brakeDrawdown);
      const freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      let exposure = 0;
      for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / LAMPORTS;

      const buyClip = (mint: string, wantSol: number): boolean => {
        if (orders.length >= state.hello.caps.max_orders_per_batch) return false;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const size = Math.min(wantSol, cap, freeCash - 0.01);
        if (size < 0.02) return false;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(size * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        return true;
      };

      // Exits first, always — brake or no brake.
      const exiting = new Set<string>();
      for (const [mint, pos] of state.positions) {
        const h = trades.get(mint);
        const price = priceOf(state, mint);
        if (!h || price <= 0 || pendingSell.has(mint)) continue;
        if (price > h.peakPrice) h.peakPrice = price;
        const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
        const ret = avgCost > 0 ? price / avgCost - 1 : 0;
        const peakRet = avgCost > 0 ? h.peakPrice / avgCost - 1 : 0;
        const realSol = realSolOf(state, mint);
        const heldSlots = slot - h.openedSlot;

        let sellFrac = 0;
        if (ret <= p.stopLoss) sellFrac = 1;
        else if (shocked.has(mint) && peakRet >= p.shockArmRet) sellFrac = 1;
        else if (heldSlots >= p.maxHoldSlots) sellFrac = 1;
        else if (peakRet >= p.trailArmRet && price < h.peakPrice * (1 - trailWidth(peakRet))) sellFrac = 1;

        if (sellFrac < 1) {
          while (h.tpStage < tpStages.length && ret >= tpStages[h.tpStage][0]) {
            sellFrac = Math.max(sellFrac, tpStages[h.tpStage][1]); h.tpStage++;
          }
          while (h.harvestStage < harvestLevels.length && realSol >= harvestLevels[h.harvestStage]) {
            sellFrac = Math.max(sellFrac, p.harvestFrac); h.harvestStage++;
          }
        }

        if (sellFrac > 0 && orders.length < state.hello.caps.max_orders_per_batch) {
          const amount = sellFrac >= 1 ? pos.token_amount
            : BigInt(Math.floor(Number(pos.token_amount) * sellFrac));
          if (amount > 0n) {
            orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: p.sellSlipBps });
            exiting.add(mint);
            if (sellFrac >= 1 && !closedAt.has(mint)) closedAt.set(mint, slot);
          }
        }
      }

      // Ladder clips: graduation-door loads first, then earned adds.
      for (const [mint, pos] of state.positions) {
        const h = trades.get(mint), w = curves.get(mint);
        if (!h || !w || w.complete || exiting.has(mint) || pendingBuy.has(mint)) continue;
        const price = priceOf(state, mint);
        if (price <= 0) continue;
        const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
        const ret = avgCost > 0 ? price / avgCost - 1 : 0;
        if (braked && ret <= 0) continue;
        const room = p.positionCostFrac * equity - Number(pos.cost_lamports) / LAMPORTS;
        if (room < 0.05 || exposure >= p.exposureFrac * equity) continue;
        const realSol = realSolOf(state, mint);
        const f10 = flow(w, slot, 10);
        const reserveFactor = Math.min(p.reserveFactorMax, Math.max(1, realSol / p.reserveScaleSol));
        let want = 0, isDoor = false;
        if (h.doorStage < doorLevels.length && realSol >= doorLevels[h.doorStage] && f10.net > 0) {
          want = Math.min(p.doorFrac * equity * reserveFactor, p.addMaxSol, room);
          isDoor = true;
        } else if (h.adds < p.maxAdds && h.lastClipPrice > 0
            && f10.buyers >= p.addBuyers10 && f10.net > 0) {
          const stepped = price >= h.lastClipPrice * (1 + p.stepUp);
          const dipped = price <= h.lastClipPrice * (1 - p.dipDown) && ret > p.dipMinRet;
          if (stepped || dipped)
            want = Math.min(p.addFrac * equity * reserveFactor, p.addMaxSol, room);
        }
        if (want >= 0.05 && buyClip(mint, want)) {
          if (isDoor) h.doorStage++; else h.adds++;
          h.lastClipPrice = price;
          exposure += want;
        }
      }

      if (braked) return orders;

      // New probes through the crowd gate, strongest demand first.
      const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slotsFree <= 0 || exposure >= p.exposureFrac * equity) return orders;

      const cands: Array<{ mint: string; score: number }> = [];
      for (const mint of tradedNow) {
        if (state.positions.has(mint) || pendingBuy.has(mint) || trades.has(mint)) continue;
        if (closedAt.has(mint)) continue;
        const w = curves.get(mint);
        if (!w || w.complete || w.bornSlot === null) continue;
        const age = slot - w.bornSlot;
        if (age < p.ageMin || age > p.ageMax) continue;
        const f30 = flow(w, slot, p.tapeSlots);
        if (f30.buyers < p.minBuyers || f30.net < p.minNetSol || f30.prints === 0) continue;
        if (f30.users / f30.prints < p.minConcentration) continue;
        if (flow(w, slot, 120).net < p.minNetLongSol) continue;
        const realSol = realSolOf(state, mint);
        const score = f30.net * Math.sqrt(f30.buyers)
          * (1 + Math.min(realSol, 80) / 80);
        cands.push({ mint, score });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let opened = 0;
      for (const cand of cands) {
        if (opened >= slotsFree || exposure >= p.exposureFrac * equity) break;
        const stake = Math.min(p.probeMaxSol, Math.max(p.probeMinSol, p.probeFrac * equity));
        if (!buyClip(cand.mint, stake)) continue;
        opened++;
        exposure += stake;
        const px = curves.get(cand.mint)?.lastPrice ?? 0;
        trades.set(cand.mint, {
          openedSlot: slot, peakPrice: px, adds: 0, lastClipPrice: px,
          tpStage: 0, harvestStage: 0, doorStage: 0, seenHeld: false,
        });
      }
      return orders;
    },
  };
}
