// BTC scalp race on 1-minute bars: trailing-peak dip grid, long only.
//
// Idea: cbBTC on 1-minute bars moves in small waves. A full-size round trip
// costs ~26 bps in fees, slippage and impact, so this bot never trades big:
// it buys one minimum-size clip ($100) each time the close dips 5 bps below
// the trailing peak since its last buy, and sells one clip each time the
// close rises 30 bps above that clip's own fill price. The take-profit has
// to be wide on purpose: a $100 clip pays about 15 bps a round trip in
// fees, slippage and impact, so a 10 bps target would lose money on every
// winning trade before costs. At 30 bps the winners clear the cost with
// margin, and the recovery that triggers a sale usually overshoots the
// target, which is where the profit comes from. Lots are booked only on
// fills, never on decisions, so a rejected order can never corrupt the book.
//
// Deterministic: every decision is a pure function of the bars and fills
// seen so far. No clock, no network, no randomness.

import {
  runBars,
  type BarsState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** One clip: the minimum notional, $100 = 100,000,000 micro-USDC. */
const CLIP_USDC = 100_000_000n;
/** Buy when the close falls this far below the trailing peak. */
const DIP_BPS = 5n;
/** Sell a clip when the close rises this far above its fill price. */
const TAKE_BPS = 30n;
/** Slippage cap on every order, 1% past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;
const BPS = 10_000n;

interface Lot {
  qty: bigint;
  price: bigint;
}

const lots: Lot[] = [];
/** Highest close seen since the last buy fill; null until the first bar. */
let peak: bigint | null = null;
/** client_id -> qty of sells we sent and have not seen filled yet. */
const pendingSells = new Map<string, bigint>();

function bookFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled' || fill.symbol !== SYMBOL) continue;
    if (fill.side === 'buy') {
      lots.push({ qty: BigInt(fill.qty), price: BigInt(fill.price) });
      // A new clip resets the peak to its fill price: the next dip is
      // measured from where we actually bought, not from an old high.
      peak = BigInt(fill.price);
    } else {
      const qty = pendingSells.get(fill.client_id) ?? BigInt(fill.qty);
      pendingSells.delete(fill.client_id);
      // Take the sold quantity out of the highest-priced lots first: the
      // lots closest to their take-profit are the ones this sell frees.
      let left = qty;
      lots.sort((a, b) => (a.price > b.price ? -1 : a.price < b.price ? 1 : 0));
      for (let i = 0; i < lots.length && left > 0n; i++) {
        const take = lots[i].qty < left ? lots[i].qty : left;
        lots[i].qty -= take;
        left -= take;
      }
      for (let i = lots.length - 1; i >= 0; i--) {
        if (lots[i].qty === 0n) lots.splice(i, 1);
      }
    }
  }
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];
  bookFills(batch);

  const close = state.close(SYMBOL);
  if (close === null) return [];
  if (peak === null || close > peak) peak = close;

  const orders: OrderInput[] = [];
  const held = state.positions.get(SYMBOL)?.qty ?? 0n;

  // Sells first: every clip whose close is 10 bps above its fill price.
  // A sell must be worth $100 at the latest close unless it empties the
  // whole position; a lone small lot is sold whole instead of stranded.
  const ranked = [...lots].sort((a, b) =>
    a.price > b.price ? -1 : a.price < b.price ? 1 : 0,
  );
  let sellingQty = 0n;
  for (const lot of ranked) {
    if (close * BPS < lot.price * (BPS + TAKE_BPS)) continue;
    const value = state.value(SYMBOL, lot.qty, close);
    const empties = sellingQty + lot.qty >= held;
    if (value < CLIP_USDC && !empties) continue;
    const id = state.clientId();
    pendingSells.set(id, lot.qty);
    orders.push({
      side: 'sell',
      symbol: SYMBOL,
      qty: lot.qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: id,
    });
    sellingQty += lot.qty;
  }

  // One buy per bar: a $100 clip when the close dipped 5 bps under the
  // trailing peak, only with cash on hand and weight room for it.
  const dipped = close * BPS <= peak * (BPS - DIP_BPS);
  if (
    dipped &&
    state.cash >= CLIP_USDC &&
    state.weightRoom(SYMBOL) >= CLIP_USDC
  ) {
    orders.push({
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: CLIP_USDC,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }

  return orders;
}

await runBars({ onBatch });
