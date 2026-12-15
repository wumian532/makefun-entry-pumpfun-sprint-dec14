# makefun-entry-pumpfun-sprint-dec14

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/wumian532/makefun-entry-pumpfun-sprint-dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/wumian532/makefun-entry-pumpfun-sprint-dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Deterministic event-driven paper-trading bot for the `pumpfun-replay/v2` (`agent-fun/replay/v2`) harness on Node 22 (`main.ts`).

### Strategy Architecture
- **Dual External vs. Offset Reserve Accounting**: Tracks pure external bonding-curve virtual and real reserves independently of bot self-impact while valuing open inventory against mark-adjusted liquidity.
- **Anti-Rug Overhang & Concentration Filtering**: Filters out oversized launch-slot sybil bundles, unshaken single-whale launch buys, wallets (including the creator) holding over 32% of real curve reserves, and creators flagged by volume-weighted dump shocks.
- **Organic Fresh-Buyer Scouting & Cushioned Wave Compounding**: Probes confirmed post-launch fresh-buyer waves with modest `0.045 SOL` scouts, recycling stagnant probes after 80 slots and pyramiding up to a 40% equity seat cap (`<= 42 SOL` real reserve) only when projected net liquidation value retains at least a `+6%` surplus above total cost.
- **Latency-Safe Two-Stage Harvesting & Failed-Tx Resilience**: Harvests two `32%` tranches at high net multiples / pre-graduation reserve levels with fill-time `peakNetGain` scaling across the 2-slot execution latency, paired with altitude-tightened profit ratchets and immediate retry of 2% seeded failed-tx buys.

## Run it

```sh
node /path/to/kit/cli/makefun.mjs grade-local --kit /path/to/kit --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=z8ekr33r&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
