// Paper-replay entrypoint for the Dec 16 Pump.fun sprint.
//
// The house grader runs `node /bot/main.ts`, sends a hello (10 SOL
// paper capital, caps, fees, 2-slot latency), then one batch per
// slot with Create/Trade/Complete events, marks and fills, and reads
// back paper orders per batch. Everything is simulated: no wallet,
// no network, no real trading.
//
// Wiring only - the vendored SDK shim in vendor/makefun-bot.ts
// (copied byte for byte from the kit) speaks the protocol,
// strategy.ts decides.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
