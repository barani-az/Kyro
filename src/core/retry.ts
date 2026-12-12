import { log } from './log.js';

// "Too many requests" (HTTP 429): the service refused the call without doing it, so trying again later is safe,
// even for a write. Any other failure may have done part of the work, so it is never repeated here.
// The lookbehind keeps an issue key like KAN-429 from counting.
const RATE_LIMITED = /(?<![-\w])429\b|too many requests|rate.?limit/i;
const WAITS = [1000, 2000, 4000];

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Run a call to Jira or Microsoft 365; when the service says to slow down, wait a little longer each time. */
export async function retryRateLimited<T>(run: () => Promise<T>, sleep: (ms: number) => Promise<void> = pause): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (e) {
      const wait = WAITS[attempt];
      if (wait === undefined || !RATE_LIMITED.test(String((e as Error)?.message))) throw e;
      log('retry', `too many requests; trying again in ${wait / 1000}s`);
      await sleep(wait);
    }
  }
}
