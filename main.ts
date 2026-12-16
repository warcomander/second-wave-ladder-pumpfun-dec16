// Second-Wave Ladder entrypoint: the grader runs `node /bot/main.ts`.
// No arguments, no environment, no network. The vendored SDK shim feeds
// batches (hello, batch, orders, slot) and collects orders; every
// trading decision lives in strategy.ts. vendor/makefun-bot.ts is this
// competition kit's sdk/ts/makefun-bot.ts, copied byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
