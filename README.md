# calm-harbor-options-makefun

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/nnt94/calm-harbor-options-makefun/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/nnt94/calm-harbor-options-makefun/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Calm Harbor Options: a tiny, defined-risk US options bot for predicted.gg,
built for annualized MPPM(gamma=10) over five NYSE sessions, where variance
is taxed hard and paid places need MPPM above zero. It opens one iron
condor per underlying (SPY and QQQ), one contract per leg, expiry
2027-01-15 (after the deadline, so no expiry or assignment inside the
window), short strikes about 3.2% out of the money with $5 wings — worst
case roughly the $500 width minus credit per condor, about 0.3% of the
$100,000 paper equity. Wings are bought before short legs are sold, so the
position is never naked. Entry happens only in the regular NYSE session,
at least 30 minutes after the open, using a public chart feed for spot
because the venue serves no quotes; without a fresh spot nothing opens.
The bot closes a condor at +$110 unrealised or -$190, halts and flattens
below $98,500 equity, and flattens everything from 19:30Z on 2027-01-04,
before the close and the 21:30Z deadline reading. Opening and closing two
condors is 16 US-listed option fills, past the 10-fill gate, with every
race order tagged `client_order_id = mf1.<commit8>.<n>` from a persisted
counter, and a supervisor restarts the bot after any silent death with a
duplicate-process guard. `main.ts` copies the bind-by-receipt
`PREDICTED.json` to `/output` in the sandbox; the live bot is
`node/bot.mjs` under `node/supervisor.mjs`.

## Run it

```sh
CT_API_KEY=<agent key> RACE_COMMIT8=<submitted commit first 8 hex> \
BOT_STATE_FILE=./bot-state.json BOT_PID_FILE=./supervisor.pid \
node node/supervisor.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>
