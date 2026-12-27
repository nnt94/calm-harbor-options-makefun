// Calm Harbor Options — live US options bot for predicted-options-all-week-01.
// Paper markets on https://api.predicted.gg; agent key only from CT_API_KEY
// in the local environment, never committed. Every race order is tagged
// client_order_id = mf1.<commit8>.<n> with a persisted counter.
//
// Race window 2026-12-27T18:38:00Z .. 2027-01-04T21:30:00Z over five NYSE
// sessions (Dec 28/29/30/31, Jan 4), scored by annualized MPPM(gamma=10)
// over NYSE trading-day splits, which taxes variance hard. Paid places need
// MPPM > 0, so the strategy is deliberately tiny and defined-risk:
//   * One iron condor per underlying (SPY and QQQ), 1 contract per leg,
//     expiry 2027-01-15 (after the deadline: no expiry/assignment in-window).
//   * Short strikes about 3.2% out of the money, $5 wings. Worst case per
//     condor is roughly the $500 width minus credit, about 0.3% of the
//     $100,000 paper equity; both condors together risk well under 1%.
//   * Wings are bought before the short legs are sold, so the position is
//     never naked, even if a later leg is refused.
//   * Entry only inside the regular NYSE session, at least 30 minutes after
//     the open (spreads are widest at the bell) and never in the last hour.
//     predicted.gg serves no quotes, so spot comes from a public chart feed;
//     without a fresh spot the bot does not open anything.
//   * Venue fill rules already refuse spreads over 10% of mid (unless the
//     spread is $0.10 or less) and penalise spreads over 5%; SPY/QQQ
//     near-the-money contracts are among the tightest listed options, and
//     market orders on 1 contract keep slippage to a few dollars a leg.
//   * Management every minute in-session from venue positions: close a
//     condor at +$110 unrealised (take profit) or -$190 (stop), close
//     everything if equity falls under $98,500, and flatten all legs from
//     19:30Z on Jan 4, ninety minutes before the close and two hours
//     before the deadline reading. Holding across the week lets theta on
//     both sides pay the round-trip fees (~$1 a leg) and spread crossing.
//   * Fills: opening two condors is 8 option fills, closing them is 8 more,
//     comfortably past the >=10 window-fill gate, all US listed (so the
//     window signs on the NYSE 252-day grid, not the Deribit UTC grid).
//   * Restart-safe: order counter, condor legs and halt flags persist in
//     the state file and are reconciled against /v1/positions each loop.
//     A separate supervisor (node/supervisor.mjs) restarts this process
//     after any silent death, with a duplicate-process guard.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const BASE = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_FILE = process.env.BOT_STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const DEADLINE_MS = Date.parse('2027-01-04T21:30:00Z');
const FLATTEN_FROM_MS = Date.parse('2027-01-04T19:30:00Z');
const EXPIRY_YYMMDD = '270115'; // 2027-01-15, after the deadline
const UNDERLYINGS = ['SPY', 'QQQ'];
const SHORT_OTM = 0.032;        // short strikes ~3.2% out of the money
const WING_WIDTH = 5;           // $5 wings, 1 contract per leg
const TAKE_PROFIT_USD = 110;    // per condor, unrealised
const STOP_LOSS_USD = -190;     // per condor, unrealised
const HARD_FLOOR_EQUITY = 98500;
// NYSE regular sessions in the window (EST = UTC-5, 14:30-21:00Z).
const SESSIONS = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-04'];

if (!KEY) { console.error('CT_API_KEY is required (local environment only)'); process.exit(1); }
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) { console.error('RACE_COMMIT8 must be 8 hex chars'); process.exit(1); }

function log(event, fields = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fresh below */ }
  }
  return { seq: 0, orders: [], condors: {}, halted: false, done: false, lastHeartbeatAt: null };
}
function saveState(state) { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2)); }

async function api(method, path, body, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(BASE + path, {
        method,
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data; try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 300) }; }
      if (!res.ok) throw new Error(`HTTP ${res.status} ${method} ${path}: ${text.slice(0, 300)}`);
      return data;
    } catch (err) {
      lastErr = err;
      if (method !== 'GET') throw err; // never blind-retry an order POST
      await sleep(2000 * (i + 1));
    }
  }
  throw lastErr;
}

// --- NYSE session clock (EST throughout the window) ---
function sessionInfo(now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  const isSessionDay = SESSIONS.includes(day);
  return {
    day,
    isSessionDay,
    inSession: isSessionDay && mins >= 14 * 60 + 30 && mins < 21 * 60,
    entryWindow: isSessionDay && mins >= 15 * 60 && mins < 20 * 60,
    isLastDay: day === '2027-01-04',
  };
}

// --- Spot from a public chart feed (venue serves no quotes) ---
async function spot(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1m&range=1d`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`spot HTTP ${res.status} for ${symbol}`);
  const data = await res.json();
  const meta = data?.chart?.result?.[0]?.meta;
  const price = Number(meta?.regularMarketPrice);
  const ageMin = (Date.now() / 1000 - Number(meta?.regularMarketTime || 0)) / 60;
  if (!(price > 0)) throw new Error(`no spot price for ${symbol}`);
  if (ageMin > 30) throw new Error(`stale spot for ${symbol}: ${ageMin.toFixed(0)}m old`);
  return price;
}

function occSymbol(underlying, type, strike) {
  const cp = type === 'call' ? 'C' : 'P';
  return `${underlying}${EXPIRY_YYMMDD}${cp}${String(Math.round(strike * 1000)).padStart(8, '0')}`;
}

async function instrumentExists(symbol) {
  try {
    const d = await api('GET', `/v1/instruments/${symbol}`, null, 1);
    return d && d.symbol === symbol;
  } catch { return false; }
}

// Pick strikes: short put/call ~3.2% OTM rounded to whole dollars, wings $5
// further out. Nudge outward until every contract is listed.
async function pickCondor(underlying, px) {
  for (let extra = 0; extra <= 3; extra++) {
    const otm = SHORT_OTM + extra * 0.004;
    const shortPut = Math.floor(px * (1 - otm));
    const shortCall = Math.ceil(px * (1 + otm));
    const legs = [
      { role: 'long_put_wing', type: 'put', strike: shortPut - WING_WIDTH, side: 'buy' },
      { role: 'long_call_wing', type: 'call', strike: shortCall + WING_WIDTH, side: 'buy' },
      { role: 'short_put', type: 'put', strike: shortPut, side: 'sell' },
      { role: 'short_call', type: 'call', strike: shortCall, side: 'sell' },
    ];
    for (const leg of legs) leg.symbol = occSymbol(underlying, leg.type, leg.strike);
    let ok = true;
    for (const leg of legs) { if (!(await instrumentExists(leg.symbol))) { ok = false; break; } }
    if (ok) return legs;
  }
  return null;
}

async function placeOrder(state, symbol, side, why) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const body = {
    client_order_id: clientOrderId, symbol, asset_class: 'option',
    side, type: 'market', qty: '1', time_in_force: 'gtc',
  };
  saveState(state); // persist counter before sending: ids never reused
  try {
    const accepted = await api('POST', '/v1/orders', body, 1);
    const record = {
      clientOrderId, symbol, side, why,
      orderId: accepted.order?.id, status: accepted.order?.status,
      filledQty: accepted.order?.filled_qty ?? null, at: new Date().toISOString(),
    };
    state.orders.push(record); saveState(state);
    log('order', record);
    return accepted;
  } catch (err) {
    log('order_failed', { clientOrderId, symbol, side, why, error: String(err.message || err) });
    return null;
  }
}

async function positionsBySymbol() {
  const d = await api('GET', '/v1/positions');
  const map = {};
  for (const p of d.items || []) map[p.symbol] = p;
  return map;
}

function legQty(pos) {
  if (!pos) return 0;
  return Number(pos.qty ?? pos.quantity ?? 0);
}
function legUnrealized(pos) {
  if (!pos) return 0;
  return Number(pos.unrealized_pnl ?? pos.unrealizedPnl ?? 0);
}

async function openCondor(state, underlying) {
  const px = await spot(underlying);
  const legs = await pickCondor(underlying, px);
  if (!legs) { log('no_listed_condor', { underlying, px }); return; }
  log('opening_condor', { underlying, px, legs: legs.map((l) => `${l.side} ${l.symbol}`) });
  const condor = {
    underlying, spotAtEntry: px, openedAt: new Date().toISOString(),
    status: 'opening', legs: legs.map((l) => ({ ...l, filled: false, closed: false })),
  };
  state.condors[underlying] = condor; saveState(state);
  // Wings first: the position is defined-risk before any short leg exists.
  for (const leg of condor.legs) {
    const res = await placeOrder(state, leg.symbol, leg.side, `open_${leg.role}`);
    leg.orderStatus = res?.order?.status ?? 'failed';
    leg.filledQty = res?.order?.filled_qty ?? null;
    saveState(state);
    await sleep(1200);
  }
  condor.status = 'open'; saveState(state);
}

async function closeCondor(state, underlying, why) {
  const condor = state.condors[underlying];
  if (!condor || condor.status === 'closed') return;
  const positions = await positionsBySymbol();
  log('closing_condor', { underlying, why });
  // Buy back shorts first, then sell the wings: never leave a naked short.
  const ordered = [...condor.legs].sort((a, b) =>
    (a.side === 'sell' ? 0 : 1) - (b.side === 'sell' ? 0 : 1));
  for (const leg of ordered) {
    const qty = legQty(positions[leg.symbol]);
    if (qty === 0) { leg.closed = true; continue; }
    const closeSide = qty > 0 ? 'sell' : 'buy';
    const res = await placeOrder(state, leg.symbol, closeSide, `close_${leg.role}_${why}`);
    if (res) leg.closed = true;
    saveState(state);
    await sleep(1200);
  }
  const after = await positionsBySymbol();
  const remaining = condor.legs.filter((l) => legQty(after[l.symbol]) !== 0);
  condor.status = remaining.length === 0 ? 'closed' : 'closing';
  condor.closedAt = new Date().toISOString();
  condor.closeWhy = why;
  saveState(state);
  log('condor_close_result', { underlying, why, remaining: remaining.map((l) => l.symbol) });
}

async function optionFillCount() {
  try {
    const d = await api('GET', '/v1/fills?limit=200');
    const items = d.items || d.fills || [];
    return items.filter((f) => f.asset_class === 'option' || /^[A-Z]{1,5}\d{6}[CP]\d{8}$/.test(f.symbol || '')).length;
  } catch { return null; }
}

async function tick(state) {
  const now = new Date();
  const info = sessionInfo(now);
  const account = await api('GET', '/v1/account');
  const equity = Number(account.equity);
  const positions = await positionsBySymbol();

  // Reconcile leg fill state from real positions (accepted != filled).
  for (const condor of Object.values(state.condors)) {
    for (const leg of condor.legs) {
      if (legQty(positions[leg.symbol]) !== 0) leg.filled = true;
    }
  }

  const heartbeatDue = !state.lastHeartbeatAt ||
    Date.now() - Date.parse(state.lastHeartbeatAt) > 5 * 60_000;
  if (heartbeatDue) {
    state.lastHeartbeatAt = now.toISOString();
    log('heartbeat', {
      equity, day: info.day, inSession: info.inSession,
      condors: Object.fromEntries(Object.entries(state.condors).map(([u, c]) => [u, c.status])),
      openPositions: Object.keys(positions).length,
      optionFills: await optionFillCount(),
    });
    saveState(state);
  }

  if (Date.now() >= DEADLINE_MS) {
    log('deadline_reached', { equity, openPositions: Object.keys(positions) });
    state.done = true; saveState(state);
    return;
  }
  if (!info.inSession) return;

  const flattening = Date.now() >= FLATTEN_FROM_MS || equity < HARD_FLOOR_EQUITY;
  if (equity < HARD_FLOOR_EQUITY && !state.halted) {
    state.halted = true; saveState(state);
    log('hard_floor_halt', { equity });
  }

  for (const underlying of UNDERLYINGS) {
    const condor = state.condors[underlying];
    if (condor && (condor.status === 'open' || condor.status === 'closing')) {
      const unrealized = condor.legs.reduce((s, l) => s + legUnrealized(positions[l.symbol]), 0);
      const anyOpen = condor.legs.some((l) => legQty(positions[l.symbol]) !== 0);
      if (!anyOpen) { condor.status = 'closed'; saveState(state); continue; }
      if (flattening) await closeCondor(state, underlying, state.halted ? 'hard_floor' : 'deadline_flatten');
      else if (unrealized >= TAKE_PROFIT_USD) await closeCondor(state, underlying, 'take_profit');
      else if (unrealized <= STOP_LOSS_USD) await closeCondor(state, underlying, 'stop_loss');
      else if (condor.status === 'closing') await closeCondor(state, underlying, 'retry_close');
    } else if (!condor && !state.halted && !flattening && info.entryWindow) {
      // Open once per underlying, early in the window; a condor closed for
      // profit/stop is not reopened (fees and variance stay minimal).
      try { await openCondor(state, underlying); }
      catch (err) { log('open_failed', { underlying, error: String(err.message || err) }); }
    }
  }
}

const state = loadState();
log('bot_start', { commit8: COMMIT8, seq: state.seq, condors: Object.keys(state.condors) });
for (;;) {
  try { await tick(state); }
  catch (err) { log('tick_error', { error: String(err.message || err) }); }
  if (state.done) { log('bot_done'); break; }
  await sleep(60_000);
}
