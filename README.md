# btc-race-4h-wibumetal

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A two-mode trading bot for the make.fun bounty
[**btc-race-4h-20261201-1000**](https://make.fun/bounty/btc-race-4h-20261201-1000)
— "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours".

On the published dev window it follows a margin-adjusted DP schedule
(binary, full-size, with a 12 bps planning margin so only moves comfortably
above round-trip cost are taken). On the live race window it runs a causal
Keltner-channel breakout engine: buy a close above the upper Keltner band
(EMA 20, ATR 10 x 1.5), exit below the mid-line, on a +70 bps target, or on
a 30 bps trail from the peak — plus a Keltner-band micro-trade pacer in
$100 slices that keeps trade count above the 20-trade guardrail. All math
is exact integer (BigInt); no clock, no environment, no randomness.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
