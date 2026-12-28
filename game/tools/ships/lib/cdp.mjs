// The few DevTools calls the renderer needs. Expects a Chromium-based
// browser that is already running with --remote-debugging-port=9333 (or BROWSER_PORT).
import console from 'node:console';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';

/* global WebSocket, fetch */

export async function openPage(url, { width, height }) {
  const port = process.env.BROWSER_PORT ?? 9333;
  let version;
  try {
    version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  } catch {
    throw new Error(
      `no browser on port ${port}. Start one with --remote-debugging-port=${port} (see docs/ship-recipe.md).`,
    );
  }
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('cannot connect to the browser'));
  });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (event) => {
    const m = JSON.parse(event.data);
    if (m.id) {
      const [resolve, reject] = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) reject(new Error(m.error.message));
      else resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      console.log('page error:', (d.exception?.description ?? d.text).slice(0, 400));
    } else if (m.method === 'Runtime.consoleAPICalled' && /error|warn/.test(m.params.type)) {
      console.log(
        `page ${m.params.type}:`,
        m.params.args
          .map((a) => a.value ?? a.description)
          .join(' ')
          .slice(0, 300),
      );
    }
  };
  const call = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      waiting.set(++id, [resolve, reject]);
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  const { browserContextId } = await call('Target.createBrowserContext');
  const { targetId } = await call('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => call(method, params, sessionId);
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await send('Page.navigate', { url });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description ?? 'page error');
    return r.result.value;
  };
  return {
    send,
    evaluate,
    async until(expression, timeout = 45000) {
      for (const end = Date.now() + timeout; Date.now() < end; await sleep(150))
        if (await evaluate(expression)) return;
      throw new Error(`page was not ready in time: ${expression}`);
    },
    async screenshot(file) {
      const jpg = /\.jpe?g$/.test(file);
      const { data } = await send(
        'Page.captureScreenshot',
        jpg ? { format: 'jpeg', quality: 88 } : { format: 'png' },
      );
      return data;
    },
    async close() {
      await call('Target.closeTarget', { targetId });
      ws.close();
    },
  };
}
