import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { indicatorMode, ps, requireIndicator, requestIndicatorStop } from './backend.js';
import { browserUrl, checkFields } from './background.js';
import { boundedRead } from './control-wait.js';
import { browserPath, ChromiumPipe } from './chromium-pipe.js';
import { BrowserReviewError, ToolError } from './tool-error.js';
import { webControls } from './extension/web-controls.js';
import { previewEnabled, showPreview } from './browser-preview.js';

export class BrowserSession {
  constructor(name, owner, channel, gate) {
    if (!channel) browserPath(name);
    this.name = name;
    this.owner = owner;
    this.target = name + ':' + randomBytes(16).toString('hex');
    this.pipe = channel || ChromiumPipe.isolated();
    this.gate = gate;
  }

  check(signal) {
    signal?.throwIfAborted();
    if (this.closing || this.pipe.ended) throw new ToolError('isolated browser ended; start a new session');
    if (this.gate) this.gate.check();
    else requireIndicator(this.target);
  }

  async ready(signal) {
    this.check(signal);
    const ready = this.gate ? await this.gate.ready() : await ps(['browser-ready', this.target], 5000);
    if (ready !== 'READY') throw new ToolError('browser input gate unavailable');
    this.check(signal);
  }

  monitor() {
    this.timer = setInterval(() => {
      try { this.check(); }
      catch { this.close().catch(() => {}); }
    }, 100);
    this.timer.unref();
  }

  async start(signal) {
    await this.ready(signal);
    this.monitor();
    await this.pipe.start(this.name);
    this.check(signal);
    const send = (...args) => this.pipe.send(...args);
    for (const permission of [{ name: 'clipboard-read' }, { name: 'clipboard-write' },
      { name: 'clipboard-write', allowWithoutSanitization: true }])
      await send('Browser.setPermission', { permission, setting: 'denied' });
    await send('Browser.setDownloadBehavior', { behavior: 'deny' });
    const pages = (await send('Target.getTargets')).targetInfos.filter(t => t.type === 'page' && t.url === 'about:blank');
    if (pages.length !== 1) throw new ToolError('expected one empty tab in the new browser');
    const targetId = pages[0].targetId;
    this.sessionId = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    this.pipe.onEvent = message => {
      if (message.sessionId !== this.sessionId) return;
      if (message.method === 'Page.javascriptDialogOpening') {
        this.close().catch(() => {});
      }
    };
    await this.page('Page.enable');
    await this.page('Runtime.enable');
    await this.page('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  }

  page(method, params, timeout) {
    return this.pipe.send(method, params, this.sessionId, timeout);
  }

  async navigate(input, signal) {
    const url = browserUrl(input.url);
    await this.ready(signal);
    const { errorText, loaderId } = await this.page('Page.navigate', { url });
    signal?.throwIfAborted();
    if (errorText) throw new ToolError('browser navigation failed');
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      this.check(signal);
      const frame = await this.frame();
      if ((!loaderId || frame.loaderId === loaderId) && /^https?:/.test(frame.url)) {
        const { result } = await this.page('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
        if (result?.value === 'complete' || result?.value === 'interactive') return;
      }
      await delay(100, null, { signal });
    }
    throw new ToolError('navigation did not produce a ready web document');
  }

  async frame(timeout) {
    return (await this.page('Page.getFrameTree', {}, timeout)).frameTree.frame;
  }

  async capture(frame, signal) {
    this.check(signal);
    const { data } = await this.page('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    if (!data || data.length > 11000000 || (await this.frame()).loaderId !== frame.loaderId)
      throw new ToolError('page changed or capture too large');
    const token = createHash('sha256').update(this.target).update(frame.loaderId).update(data).digest('hex').slice(0, 24);
    return { token, data };
  }

  async run(input, signal) {
    if (this.review && !['tree', 'inspect', 'capture'].includes(input.action))
      throw new BrowserReviewError('Prior fill may be partial. Inspect the page before continuing. Do not replay.');
    if (input.action === 'fill') return this.fill(input, signal);
    const result = await this.request(input, signal);
    this.review = false;
    return result;
  }

  async fill({ fields, query, wait_ms }, signal) {
    checkFields(fields);
    if (query !== undefined || wait_ms !== undefined) {
      if (typeof query !== 'string' || !query.trim() || query.length > 100 || query.includes('\0') ||
          !Number.isInteger(wait_ms) || wait_ms < 1 || wait_ms > 10000)
        throw new ToolError('fill confirmation needs query and wait_ms from 1 to 10000');
    }
    this.check(signal);
    const page = await this.frame();
    const run = task => this.request(task, signal, page);
    await run({ action: 'checkFields', fields });
    let completed = 0, changed = 0;
    try {
      this.review = true;
      for (const { ref, value } of fields) {
        const result = await run({ action: 'set', ref, value, skipSame: true });
        const text = result.content[0].text;
        if (text.startsWith('VERIFIED set ')) changed++;
        else if (text !== 'UNCHANGED') throw new ToolError('field not verified');
        completed++;
      }
      if (query !== undefined) await run({ action: 'tree', query, wait_ms });
      await run({ action: 'checkFields', fields, verify: true });
      const current = await this.frame();
      this.check(signal);
      if (current.loaderId !== page.loaderId || current.url !== page.url) throw new ToolError('page changed');
      this.review = false;
      return { content: [{ type: 'text', text: JSON.stringify({ status: 'verified', completed, changed,
        confirmed: query === undefined ? undefined : true }) }] };
    } catch (error) {
      const step = completed < fields.length ? 'step ' + (completed + 1) : 'confirmation';
      throw new BrowserReviewError('Fill stopped at ' + step + ' (' + completed + '/' + fields.length + ' completed). ' +
        'Inspect before continuing. Do not replay. ' + error.message);
    }
  }

  async request(input, signal, page) {
    if (input.wait_ms === undefined) return this.perform(input, signal, undefined, page);
    if (input.action !== 'tree' || typeof input.query !== 'string' || !input.query.trim() || input.query.length > 100 ||
        input.offset !== undefined || input.depth !== undefined || input.frame !== undefined ||
        !Number.isInteger(input.wait_ms) || input.wait_ms < 1 || input.wait_ms > 10000)
      throw new ToolError('a browser wait needs tree, query and wait_ms from 1 to 10000');
    return boundedRead(input.wait_ms, signal, () => 'timed out waiting for one enabled label; read the tree again',
      (watch, deadline) => this.perform(input, watch, deadline, page));
  }

  async perform(input, signal, deadline, page) {
    let task = input;
    const waiting = deadline !== undefined;
    const remaining = () => {
      this.check(signal);
      if (!waiting) return;
      const ms = deadline - performance.now();
      if (ms <= 0) throw new ToolError('timed out waiting for one enabled label; read the tree again');
      return ms;
    };
    if (input.action === this.name || input.action === 'navigate') {
      await this.navigate(input, signal);
      task = { action: 'tree', query: input.query, compact: input.compact };
    }
    if (task.action === 'tree' && this.gate) task = { ...task, pageSize: 32 };
    const frame = await this.frame(remaining());
    if (!/^https?:/.test(frame.url)) throw new ToolError('the browser left the web page');
    if (page && (page.loaderId !== frame.loaderId || page.url !== frame.url))
      throw new ToolError('page changed during fill');
    let preview;
    const show = this.gate && previewEnabled(task.action);
    if (task.action === 'capture' || task.frame) {
      const { token, data } = await this.capture(frame, signal);
      if (task.action === 'capture') return { content: [
        { type: 'text', text: 'FRAME ' + token + ' 1280x800 window-local pixels' },
        { type: 'image', data, mimeType: 'image/png' },
      ] };
      if (task.frame !== token) throw new ToolError('stale browser frame; capture the page again');
      if (show) preview = data;
    } else if (show) {
      preview = (await this.capture(frame, signal)).data;
    }
    const { executionContextId } = await this.page('Page.createIsolatedWorld', { frameId: frame.id, worldName: this.target }, remaining());
    await this.ready(signal);
    const active = await this.frame(remaining());
    if (active.loaderId !== frame.loaderId || active.url !== frame.url) throw new ToolError('page changed; read the tree again');
    this.check(signal);
    const context = {
      executionContextId, functionDeclaration: webControls.toString(),
      arguments: [{ value: task }], userGesture: false, returnByValue: true,
    };
    let view;
    for (;;) {
      const { result, exceptionDetails } = await this.page('Runtime.callFunctionOn', context, remaining());
      this.check(signal);
      if (exceptionDetails || !result?.value) throw new ToolError('page unavailable; verify before retrying');
      view = result.value;
      if (view.error && (view.noProgress || task.action === 'checkFields')) throw new BrowserReviewError(view.error);
      if (view.error) throw new ToolError(view.error);
      if (!waiting) break;
      const current = await this.frame(remaining());
      if (current.loaderId !== frame.loaderId || current.url !== frame.url) throw new ToolError('page changed during wait; read the tree again');
      const ms = remaining();
      if (!view.pending) {
        if (typeof view.text !== 'string' || !view.text) throw new ToolError('missing browser wait result');
        break;
      }
      await delay(Math.min(ms, 125), undefined, { signal });
    }
    const prefix = task.action === 'tree' && !(input.action === 'tree' && input.compact) ? 'TARGET ' + this.target + '\n' : '';
    const content = [{ type: 'text', text: prefix + view.text }];
    if (preview && view.text !== 'UNCHANGED') {
      const shown = await (this.gate.preview ?? showPreview)(this.target, task, view.box, preview, signal).catch(() => false);
      this.check(signal);
      if (shown) return { content, _meta: { localPreview: true } };
    }
    return { content };
  }

  close() {
    if (!this.closing) {
      clearInterval(this.timer);
      if (!this.gate && indicatorMode() === 'background ' + this.target) requestIndicatorStop(this.owner);
      this.closing = Promise.resolve(this.pipe.close()).finally(() => this.gate?.release());
    }
    return this.closing;
  }
}
