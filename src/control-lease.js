import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { temp } from './backend.js';
import { ToolError } from './tool-error.js';

export function isolatedCall(name, args) {
  return name === 'background' && (['chrome', 'edge'].includes(args?.action)
    || /^(chrome|edge):[a-f0-9]{32}$/.test(args?.target));
}

export function desktopInput(name, args, restricted) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ToolError('arguments must be an object');
  if (Object.hasOwn(args, '_cu')) throw new ToolError('session binding is reserved for OpenCode');
  if (name !== 'background' || args.action !== 'bind' || !restricted) return args;
  if (args.parallel !== undefined && args.parallel !== true) throw new ToolError('background-only desktop binds use private window sessions');
  return { ...args, parallel: true };
}

export class ControlLease {
  constructor(owner, id) {
    if (!owner || typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id))
      throw new ToolError('invalid session binding');
    this.id = id;
    const digest = createHmac('sha256', owner).update(id).digest('hex');
    this.path = temp('opencode-cu.lease-' + digest);
    this.busy = this.path + '.busy';
  }

  static sessionKey(owner, sessionID) {
    if (!owner || typeof sessionID !== 'string' || !sessionID.trim() || sessionID.length > 512)
      throw new ToolError('OpenCode session identity is required');
    return createHmac('sha256', owner).update('desktop-v2:').update(sessionID).digest('hex').slice(0, 32);
  }

  static create(owner, kind, id = randomBytes(16).toString('hex')) {
    const lease = new ControlLease(owner, id);
    if (lease.active()) throw new ToolError('wait for the previous session to stop');
    writeFileSync(lease.path, kind, { flag: 'wx' });
    return lease;
  }

  kind() {
    try { return readFileSync(this.path, 'utf8'); }
    catch { return ''; }
  }

  require(kind) {
    if (this.kind() !== kind) throw new ToolError('session ended or changed; verify before starting again');
  }

  active() {
    return existsSync(this.busy);
  }

  claim(kind) {
    this.require(kind);
    try { writeFileSync(this.busy, '', { flag: 'wx' }); }
    catch { throw new ToolError('session unavailable or already busy'); }
    try { this.require(kind); }
    catch (error) { this.release(); throw error; }
  }

  revoke() {
    try { unlinkSync(this.path); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  release() {
    try { unlinkSync(this.busy); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
