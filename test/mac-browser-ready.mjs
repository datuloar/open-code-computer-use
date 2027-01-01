import { setTimeout as delay } from 'node:timers/promises';
import { macCapacity } from '../src/mac-browser.js';

export async function waitForMacBrowser() {
  const start = performance.now();
  let ready = 0;
  while (ready < 3) {
    const budget = await macCapacity(1);
    const elapsed = Math.round(performance.now() - start);
    if (elapsed >= 120000) throw Error('Mac too busy for the browser test: ' + budget.reason);
    ready = budget.additional ? ready + 1 : 0;
    if (ready < 3) await delay(1000);
    else console.log('Mac ready for a disposable browser after', elapsed, 'ms');
  }
}
