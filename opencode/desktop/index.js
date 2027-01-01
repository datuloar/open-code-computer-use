import { randomUUID } from 'node:crypto';
import { desktopInput } from '../../src/control-lease.js';
import { createControlRouter, desktopServer, isComputerTool, SERVER_NAME } from '../../src/opencode.js';

const endings = ['session.idle', 'session.deleted', 'session.archived', 'session.moved',
  'session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'];

export default {
  id: 'local.computer-use-desktop',
  async setup(ctx) {
    if (process.platform !== 'win32') throw Error('This OpenCode Desktop adapter requires Windows');
    const owner = `opencode:${randomUUID()}`;
    const server = desktopServer(ctx.options, owner);
    const restricted = server.environment.OPENCODE_CU_BACKGROUND_ONLY === '1';
    const router = createControlRouter({ owner, desktop: true });
    router.configure(server.environment);
    const lifetime = new AbortController();
    let registered = false;
    await ctx.mcp.transform(editor => {
      registered = !editor.get(SERVER_NAME);
      if (registered) editor.set(SERVER_NAME, server);
    });
    await ctx.permission.hook('evaluate', event => {
      if (!registered || !isComputerTool(event.action)) return;
      const action = event.metadata?.input?.action;
      if (event.action === 'computer_indicator' && action === 'stop') return;
      if (event.action === 'computer_background' && ['sessions', 'capacity'].includes(action)) return;
      if (event.effect === 'allow') event.effect = 'ask';
    });
    await ctx.tool.hook('execute.before', async event => {
      if (!registered || event.tool === 'computer_status') return;
      if (!isComputerTool(event.tool)) return router.stopSession(event.sessionID);
      if (!event.sessionID || !event.id || event.codemode || lifetime.signal.aborted)
        throw Error('Computer use needs a direct call in an active OpenCode chat');
      await router.before(event, desktopInput(event.tool.slice(SERVER_NAME.length + 1), event.input ?? {}, restricted));
    });
    await ctx.tool.hook('execute.after', event => {
      if (isComputerTool(event.tool)) return router.after(event, event.input ?? {});
    });
    await ctx.session.hook('compaction', event => router.stopSession(event.sessionID));
    const watch = async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: [...endings, 'permission.asked'], signal: lifetime.signal })) {
          if (endings.includes(event.type) || event.type === 'permission.asked' && !isComputerTool(event.data.action))
            await router.stopSession(event.data.sessionID);
        }
      } catch (error) {
        if (!lifetime.signal.aborted) console.error('Computer use stopped:', error.message);
      } finally {
        lifetime.abort();
        await router.dispose();
      }
    };
    const stopped = watch().catch(error => console.error('Computer use cleanup:', error.message));
    return async () => {
      lifetime.abort();
      await router.dispose();
      await stopped;
    };
  },
};
