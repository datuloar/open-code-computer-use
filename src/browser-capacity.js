import { cpus, freemem } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { ToolError } from './tool-error.js';
import { boundedRead } from './control-wait.js';

export const labels = 'ABCDEF';
const handoffs = new WeakMap();

function workerCount(jobs, room) {
  const rounds = jobs && room ? Math.ceil(jobs / room) : 0;
  return rounds ? Math.ceil(jobs / rounds) : 0;
}

export async function capacityFor(owner, { jobs, wait_ms, min_slots = 1, resource }, signal, read, held) {
  if (resource && !held) throw new ToolError('resource requires an isolated browser');
  const forResource = result => {
    if (!resource || !result.additional) return result;
    const busy = held(resource);
    return { ...result, additional: busy ? 0 : 1, recommended: busy || jobs === 0 ? 0 : 1,
      reason: busy ? 'resource' : result.reason };
  };
  signal?.throwIfAborted();
  if (wait_ms === undefined) {
    const result = await read(jobs, signal);
    signal?.throwIfAborted();
    return forResource(result);
  }
  const started = performance.now();
  let reason = 'sampling';
  const timeout = () => 'Capacity wait timed out (' + reason + '). No slot reserved.';
  return boundedRead(wait_ms, signal, timeout, async (watch, deadline) => {
    for (;;) {
      watch.throwIfAborted();
      const sample = await read(jobs, watch);
      watch.throwIfAborted();
      const result = forResource(sample);
      if (result.reason === 'human stop') throw new ToolError('Physical ESC stopped input');
      if (min_slots > result.limit) throw new ToolError('Requested slots exceed the configured browser limit');
      reason = result.reason ?? 'busy';
      const now = performance.now();
      const last = handoffs.get(owner);
      if (now >= deadline) throw new ToolError(timeout());
      const pending = last?.at >= started && now - last.at < 250 ? last : null;
      const free = result.additional ?? result.recommended;
      const remaining = (sample.additional ?? sample.available ?? free) - (pending?.count ?? 0);
      const room = resource && pending?.keys.has(resource) ? 0 : Math.min(free, remaining);
      if (room >= min_slots) {
        const suggested = jobs === undefined ? room : workerCount(jobs, room);
        const count = Math.max(min_slots, Math.min(result.recommended ?? room, suggested));
        const keys = pending?.keys ?? new Set();
        if (resource) keys.add(resource);
        handoffs.set(owner, { at: now, count: (pending?.count ?? 0) + count, keys });
        const plan = { ...result, waited_ms: Math.round(now - started) };
        if (plan.recommended !== undefined) plan.recommended = count;
        if (plan.additional !== undefined) plan.additional = room;
        return plan;
      }
      if (free >= min_slots) reason = 'another worker';
      else if (reason === 'available') reason = 'too few slots';
      await delay(Math.min(250, deadline - now), undefined, { signal: watch });
    }
  });
}

export function browserLimit(raw = process.env.OPENCODE_CU_MAX_BROWSERS ?? labels.length) {
  if (!/^[1-6]$/.test(String(raw))) throw new ToolError('maximum browsers must be between 1 and 6');
  return Number(raw);
}

export function browserBudget({ limit, threads, freeGiB, busy, active, starting, blocked, jobs }) {
  const hardware = Math.max(1, Math.floor(threads / 2));
  const memory = Math.max(0, Math.floor((freeGiB - 1.5) / 1.25) - starting);
  const cpu = busy >= .90 ? 0 : Math.max(1, Math.floor(threads * (.95 - busy) / 2)) - starting;
  const additional = blocked ? 0 : Math.max(0, Math.min(limit - active, hardware - active, memory, cpu));
  const reason = blocked || (active >= limit ? 'limit' : memory <= 0 ? 'memory' : cpu <= 0 ||
    active >= hardware ? 'cpu' : 'available');
  const result = { limit, active, additional, reason };
  if (jobs !== undefined) result.recommended = workerCount(jobs, additional);
  return result;
}

function snapshot() {
  const cores = cpus();
  let idle = 0, total = 0;
  for (const { times } of cores) {
    idle += times.idle;
    for (const count of Object.values(times)) total += count;
  }
  return { idle, total, threads: cores.length || 1 };
}

export class BrowserCapacity {
  constructor() {
    this.previous = snapshot();
    this.busy = 1;
    const sample = () => {
      const current = snapshot();
      const elapsed = current.total - this.previous.total;
      if (elapsed > 0) this.busy = Math.min(1, Math.max(0, 1 - (current.idle - this.previous.idle) / elapsed));
      this.previous = current;
    };
    this.firstSample = delay(150).then(sample);
    this.timer = setInterval(sample, 750);
    this.timer.unref();
  }

  measure(slots, blocked, jobs) {
    return browserBudget({ limit: browserLimit(), threads: this.previous.threads,
      freeGiB: freemem() / 2 ** 30, busy: this.busy, active: slots.size, blocked, jobs,
      starting: [...slots.values()].filter(slot => !slot.started).length });
  }

  close() {
    clearInterval(this.timer);
  }
}
