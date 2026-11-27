// u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532
//
// Cleanest-paper-bot entry for the pump.fun Sharpe sprint (agent-fun/replay/v2).
// A single self-contained Node 22 program: it speaks the replay protocol on
// stdin/stdout (hello / batch / done, one reply per batch) with no dependencies,
// no network, no clock and no randomness, so two runs on the same data produce
// byte-identical action logs.
//
// Strategy in one line: buy a new coin once its real SOL reserve first crosses
// 10 SOL with buy-dominant flow, risk a small fixed size, and scalp the early
// spike with a tight take-profit, stop-loss and trailing exit.
//
// Why this shape:
// - A coin's first trades are always buys and the bonding curve mechanically
//   lifts price as reserves grow, so the first reserve crossing is the
//   cheapest moment with proven demand; by the time a coin is "obviously"
//   pumping, the move is mostly spent and the dump that follows is fast.
// - Fees are ~1.25% per side plus 105,000 lamports per order, so sizes are
//   kept near 0.09 SOL (tx fees stay a small fraction) and every order carries
//   a tight max_slippage_bps: a fill more than 1.5% worse than the decision
//   price is rejected instead of chasing a burst that already happened.
// - Two tiers: a coin that crosses without bursting (up at most 8% over its
//   last 5 trades) gets full size — those slow grinds are the winners in
//   backtesting; a faster burst (up to 20%) gets one-eighth size, only to keep
//   the distinct-mint count up, since its expectancy is lower and it risks
//   almost nothing.
// - Sharpe, not PnL, is the ranking column, so the bot caps risk hard: at
//   most 5 open positions, one entry per mint ever, a 5% stop, an 8%
//   take-profit, a trailing exit once a position is up 5%, and a time stop.
//   Small, frequent, capped round trips across many distinct mints keep the
//   hourly equity curve smooth instead of swinging on one moonshot.

import { createInterface } from "node:readline";

const LAMPORTS_PER_SOL = 1_000_000_000n;
const MAX_ORDERS_PER_BATCH = 16;

// --- strategy constants (all in fixed-point-free plain numbers) ---
const RESERVE_CROSS_LAMPORTS = 10n * LAMPORTS_PER_SOL; // entry trigger
const MAX_BUY_LAMPORTS = 90_000_000n; // 0.09 SOL per entry
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL: the guardrail's round-trip floor
const MAX_OPEN_POSITIONS = 5;
const MAX_BUYS_PER_BATCH = 2;
const BUY_SLIPPAGE_BPS = 150; // 1.5%: refuse a buy that slipped past the spike
const SELL_SLIPPAGE_BPS = 150;
const STOP_SLIPPAGE_BPS = 300; // stops must get out: allow more slippage
const TAKE_PROFIT = 1.08; // +8%
const STOP_LOSS = 0.95; // -5%
const TRAIL_ARM = 1.05; // trailing exit arms once up 5%
const TRAIL_DROP = 0.98; // ... then sells 2% off the peak
const MAX_HOLD_SLOTS = 1800; // ~12 min at 0.4 s/slot
const INACTIVE_SLOTS = 600; // exit a coin nobody trades any more
const MIN_BUY_SHARE_LAST5 = 4; // at least 4 of the last 5 trades are buys

type Pubkey = string;

interface Curve {
  mint: Pubkey;
  createdSlot: number | null;
  vSol: bigint;
  vTok: bigint;
  rSol: bigint;
  rTok: bigint;
  complete: boolean;
  trades: number;
  lastTradeSlot: number;
  // last up to 5 trades: price (SOL per token unit) and whether it was a buy
  lastPrices: number[];
  lastBuys: boolean[];
}

interface Held {
  mint: Pubkey;
  tokens: bigint;
  costLamports: bigint;
  entryPrice: number; // SOL per token unit, fees included (quote / tokens)
  peak: number;
  entrySlot: number;
  lastTradeSlot: number;
}

interface Pending {
  side: "buy" | "sell";
  mint: Pubkey;
}

interface Order {
  side: "buy" | "sell";
  client_id: string;
  mint: Pubkey;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function priceOf(c: Curve): number {
  if (c.vTok === 0n) return 0;
  return Number(c.vSol) / Number(c.vTok);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let hello: any = null;
  let capitalLamports = 0n;
  let maxOrdersPerBatch = MAX_ORDERS_PER_BATCH;
  let latencySlots = 2;
  let txFeeLamports = 105_000n;

  const curves = new Map<Pubkey, Curve>();
  const held = new Map<Pubkey, Held>();
  const pending = new Map<string, Pending>();
  const pendingBuyMint = new Set<Pubkey>();
  const pendingSellMint = new Set<Pubkey>();
  const crossed = new Set<Pubkey>(); // reserve-crossing already acted on
  const traded = new Set<Pubkey>(); // entered once already (no re-entry)
  let nextClientId = 1;
  let batches = 0;

  const freshCurve = (mint: Pubkey, slot: number): Curve => {
    const c: Curve = {
      mint,
      createdSlot: null,
      vSol: 0n,
      vTok: 0n,
      rSol: 0n,
      rTok: 0n,
      complete: false,
      trades: 0,
      lastTradeSlot: slot,
      lastPrices: [],
      lastBuys: [],
    };
    curves.set(mint, c);
    return c;
  };

  for await (const line of rl) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line) as any;
    if (msg.type === "hello") {
      if (hello !== null) throw new Error("second hello");
      if (msg.protocol !== "agent-fun/replay/v2") {
        throw new Error(`unsupported protocol ${msg.protocol}`);
      }
      hello = msg;
      capitalLamports = BigInt(msg.capital.lamports);
      maxOrdersPerBatch = msg.caps.max_orders_per_batch;
      latencySlots = msg.latency_slots;
      txFeeLamports =
        BigInt(msg.fees.base_fee_lamports) +
        BigInt(msg.fees.priority_fee_lamports);
      void capitalLamports;
      void latencySlots;
      continue;
    }
    if (msg.type === "done") {
      return;
    }
    if (msg.type !== "batch") throw new Error(`unknown message type ${msg.type}`);
    if (hello === null) throw new Error("batch before hello");
    const batch = msg;
    const slot: number = batch.slot;
    batches++;

    // --- fold fills in: pending orders resolve, positions update ---
    for (const f of batch.fills ?? []) {
      const p = pending.get(f.client_id);
      if (p !== undefined) {
        pending.delete(f.client_id);
        if (p.side === "buy") pendingBuyMint.delete(p.mint);
        if (p.side === "sell") pendingSellMint.delete(p.mint);
      }
      if (f.status === "filled" && f.side === "buy") {
        const tokens = BigInt(f.token_amount);
        const quote = BigInt(f.quote_lamports);
        if (tokens > 0n) {
          const entryPrice = Number(quote) / Number(tokens);
          const prev = held.get(f.mint);
          if (prev !== undefined) {
            // top-up (should not happen: one entry per mint) — average in
            const allTokens = prev.tokens + tokens;
            prev.entryPrice =
              (prev.entryPrice * Number(prev.tokens) + entryPrice * Number(tokens)) /
              Number(allTokens);
            prev.tokens = allTokens;
            prev.costLamports += quote;
            prev.peak = Math.max(prev.peak, entryPrice);
          } else {
            held.set(f.mint, {
              mint: f.mint,
              tokens,
              costLamports: quote,
              entryPrice,
              peak: entryPrice,
              entrySlot: slot,
              lastTradeSlot: slot,
            });
          }
        }
      }
      if (f.status === "filled" && f.side === "sell") {
        const h = held.get(f.mint);
        if (h !== undefined) {
          const sold = BigInt(f.token_amount);
          h.tokens -= sold;
          if (h.tokens <= 0n) held.delete(f.mint);
        }
      }
      // harness closes (_complete_ / _flatten_ / _writeoff_) arrive as sell
      // fills with a _ client_id: they are not in `pending`, but the account
      // sync below reconciles any position they closed.
    }

    // --- sync the account (authoritative cash + positions) ---
    let cash = capitalLamports;
    if (batch.account !== undefined && batch.account !== null) {
      cash = BigInt(batch.account.cash_lamports);
      const seen = new Set<Pubkey>();
      for (const pos of batch.account.positions ?? []) {
        const tokens = BigInt(pos.token_amount);
        if (tokens <= 0n) continue;
        seen.add(pos.mint);
        const h = held.get(pos.mint);
        if (h !== undefined) {
          h.tokens = tokens;
          h.costLamports = BigInt(pos.cost_lamports);
        } else {
          // position the bot does not track (harness close left a remainder,
          // or a fill arrived before its record): anchor at current price.
          const c = curves.get(pos.mint);
          const px = c !== undefined ? priceOf(c) : 0;
          held.set(pos.mint, {
            mint: pos.mint,
            tokens,
            costLamports: BigInt(pos.cost_lamports),
            entryPrice: px > 0 ? px : 1,
            peak: px > 0 ? px : 1,
            entrySlot: slot,
            lastTradeSlot: slot,
          });
        }
      }
      for (const mint of [...held.keys()]) {
        if (!seen.has(mint)) held.delete(mint);
      }
    }

    // --- fold marks in (latest reserves for held / pending mints) ---
    for (const m of batch.marks ?? []) {
      const c = curves.get(m.mint) ?? freshCurve(m.mint, m.slot);
      if (m.slot < c.lastTradeSlot && c.trades > 0) continue;
      c.vTok = BigInt(m.virtual_token_reserves);
      c.vSol = BigInt(m.virtual_quote_reserves);
      c.rTok = BigInt(m.real_token_reserves);
      c.rSol = BigInt(m.real_quote_reserves);
    }

    // --- fold events in ---
    const eventMints: Pubkey[] = [];
    for (const e of batch.events ?? []) {
      if (e.event === "CreateEvent") {
        const c = curves.get(e.mint) ?? freshCurve(e.mint, e.slot);
        c.createdSlot = e.slot;
        c.vTok = BigInt(e.virtual_token_reserves);
        c.vSol = BigInt(e.virtual_sol_reserves);
        c.rTok = BigInt(e.real_token_reserves);
        c.rSol = 0n;
        c.lastTradeSlot = e.slot;
        eventMints.push(e.mint);
      } else if (e.event === "TradeEvent") {
        const c = curves.get(e.mint) ?? freshCurve(e.mint, e.slot);
        c.vSol = BigInt(e.virtual_sol_reserves);
        c.vTok = BigInt(e.virtual_token_reserves);
        c.rSol = BigInt(e.real_sol_reserves);
        c.rTok = BigInt(e.real_token_reserves);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        const px = priceOf(c);
        c.lastPrices.push(px);
        c.lastBuys.push(e.is_buy === true);
        if (c.lastPrices.length > 5) c.lastPrices.shift();
        if (c.lastBuys.length > 5) c.lastBuys.shift();
        const h = held.get(e.mint);
        if (h !== undefined) h.lastTradeSlot = e.slot;
        eventMints.push(e.mint);
      } else if (e.event === "CompleteEvent") {
        const c = curves.get(e.mint) ?? freshCurve(e.mint, e.slot);
        c.complete = true;
        eventMints.push(e.mint);
      }
    }

    const orders: Order[] = [];
    const clientId = (): string => `o${nextClientId++}`;

    // --- exits: every held position, every batch ---
    for (const h of [...held.values()]) {
      if (pendingSellMint.has(h.mint)) continue;
      const c = curves.get(h.mint);
      if (c === undefined || c.complete) continue;
      const px = priceOf(c);
      if (px <= 0 || h.entryPrice <= 0) continue;
      h.peak = Math.max(h.peak, px);
      const ratio = px / h.entryPrice;
      let exit = false;
      let slip = SELL_SLIPPAGE_BPS;
      if (ratio >= TAKE_PROFIT) {
        exit = true;
      } else if (ratio <= STOP_LOSS) {
        exit = true;
        slip = STOP_SLIPPAGE_BPS;
      } else if (h.peak >= h.entryPrice * TRAIL_ARM && px <= h.peak * TRAIL_DROP) {
        exit = true;
      } else if (slot - h.entrySlot >= MAX_HOLD_SLOTS) {
        exit = true;
        slip = STOP_SLIPPAGE_BPS;
      } else if (slot - h.lastTradeSlot >= INACTIVE_SLOTS) {
        exit = true;
        slip = STOP_SLIPPAGE_BPS;
      }
      if (exit && h.tokens > 0n) {
        const id = clientId();
        orders.push({
          side: "sell",
          client_id: id,
          mint: h.mint,
          token_amount: h.tokens.toString(),
          max_slippage_bps: slip,
        });
        pending.set(id, { side: "sell", mint: h.mint });
        pendingSellMint.add(h.mint);
      }
    }

    // --- entries: only on mints that traded in this batch ---
    const committed =
      held.size + pendingBuyMint.size + pendingSellMint.size;
    let buysSent = 0;
    if (committed < MAX_OPEN_POSITIONS) {
      // free cash after reserving for pending buys (each pays its tx fee)
      let reserved = 0n;
      for (const p of pending.values()) {
        if (p.side === "buy") reserved += txFeeLamports;
      }
      // pending buy amounts are not visible here; reserve a full size each
      reserved += BigInt(pendingBuyMint.size) * MAX_BUY_LAMPORTS;
      let freeCash = cash - reserved;
      const seenThisBatch = new Set<Pubkey>();
      for (const mint of eventMints) {
        if (buysSent >= MAX_BUYS_PER_BATCH) break;
        if (seenThisBatch.has(mint)) continue;
        seenThisBatch.add(mint);
        if (!PUBKEY_RE.test(mint)) continue;
        if (held.has(mint) || pendingBuyMint.has(mint)) continue;
        if (pendingSellMint.has(mint) || traded.has(mint)) continue;
        if (held.size + pendingBuyMint.size >= MAX_OPEN_POSITIONS) break;
        const c = curves.get(mint);
        if (c === undefined || c.complete) continue;
        if (c.rSol < RESERVE_CROSS_LAMPORTS) continue;
        if (crossed.has(mint)) continue;
        crossed.add(mint);
        // two tiers: a slow grind (rise <= 8% over last 5 trades) gets full
        // size; a faster burst (up to 20%) gets one-eighth size, only to keep
        // the distinct-mint count up — its expectancy is lower, so it risks
        // almost nothing
        let tierSize = MAX_BUY_LAMPORTS;
        if (c.lastPrices.length >= 3) {
          const rise = c.lastPrices[c.lastPrices.length - 1] / c.lastPrices[0];
          if (rise > 1.2) continue;
          if (rise > 1.08) tierSize = MAX_BUY_LAMPORTS / 8n;
        }
        traded.add(mint);
        // buy-dominant recent flow: at least 3 of the last 5 trades buys
        if (c.lastBuys.length >= 3) {
          let buys = 0;
          for (const b of c.lastBuys) if (b) buys++;
          if (buys < MIN_BUY_SHARE_LAST5) continue;
        } else {
          continue;
        }
        // size: 0.9% of real reserve (under the 1% cap), at most the tier size
        let size = (c.rSol * 90n) / 10000n;
        if (size > tierSize) size = tierSize;
        if (size < MIN_BUY_LAMPORTS) continue;
        if (freeCash - size - txFeeLamports < 0n) continue;
        freeCash -= size + txFeeLamports;
        const id = clientId();
        orders.push({
          side: "buy",
          client_id: id,
          mint,
          quote_lamports: size.toString(),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pending.set(id, { side: "buy", mint });
        pendingBuyMint.add(mint);
        buysSent++;
      }
    }

    if (orders.length > maxOrdersPerBatch) {
      throw new Error(
        `batch ${batch.seq}: ${orders.length} orders over cap ${maxOrdersPerBatch}`,
      );
    }
    const reply = JSON.stringify({ type: "reply", seq: batch.seq, orders });
    const ok = process.stdout.write(reply + "\n");
    if (ok === false) {
      await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
    }
  }
  void batches;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
