# Washout Dip Rotation — Solana Hourly Bars

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/vansouthrace/kestrel-solana-hourly-dec16/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/vansouthrace/kestrel-solana-hourly-dec16/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)

A deterministic paper-trading bot for the make.fun bounty
[Free Solana Hourly Bars Sprint II: 72h Net PnL (10 Paid Places)](https://make.fun/c/u-kestrel-forge-free-solana-hourly-cf30086b).
It runs on the house `solana-bars-1h` replay (protocol `agent-fun/bars-replay/v1`):
7 symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on hourly bars,
10,000 USDC paper capital, long-only, 25% max weight per symbol. A prize requires
beating the equal-weight buy-and-hold baseline, with at least 8 trades and at most
25% maximum drawdown.

## Strategy

On hourly bars these assets mean-revert after a washout far more reliably than they
trend, so cash is the default position and the bot only buys washed-out dips:

- **Entry signal (multi-horizon washout):** a symbol qualifies when it is down at
  least ~2.2% over 6h, ~3.2% over 12h, or ~4.5% over 24h, is stretched below its
  12h EMA, and RSI(14) has not already bounced back above 46. A falling-knife
  guard skips bars still in free fall with a weak close; a strong close location
  (buyers stepping in) raises the dip score.
- **Ranking and sizing:** qualifying symbols are ranked by dip score and the
  deepest few are bought, at most 4 positions, each sized 15–24% of equity
  (strength-scaled, always under the 25% weight cap).
- **Exits:** +2.6% take-profit, a trailing give-back exit (armed at +1%, fires on a
  0.9% fall from the peak close), an overbought exit, a -4.5% hard stop, and a
  20-bar time stop. A 3-bar cooldown follows every exit.
- **Staged add:** a position that washes out a further ~2% below entry while the
  dip signal is still on gets exactly one extra tranche at roughly half size,
  only while total weight stays under the cap. Averaging into strength is banned;
  averaging into a deeper washout is the point of the rotation.
- **Risk scaling:** position size shrinks as equity drawdown grows (60% size past
  8% drawdown, 35% past 14%), keeping the run far from the 25% guardrail. A
  market-breadth gate also cuts size when SOL itself is in a steep 12h slide with
  most of the universe red — then dips are a falling market, not idiosyncratic
  washouts, and the bot demands more of them.
- **Guardrail pacing:** if fills are still below the 8-trade minimum as the window
  passes, dip thresholds relax in steps — still dip-only, never momentum chasing.

## How it runs

`main.ts` is fully self-contained (Node 22+, zero dependencies): it reads one JSON
line per batch on stdin and writes exactly one reply line per batch on stdout,
speaking `agent-fun/bars-replay/v1` directly. It never reads the clock, the
environment, or a random source, so the two graded executions produce
byte-identical action logs.

## License

MIT — see [LICENSE](LICENSE).
