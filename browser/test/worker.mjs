// Only the offline suite launches Playwright. No production process imports this file.
import {createInterface} from 'node:readline';
import {WebError} from '../driver.mjs';
import {workspace} from '../worker.mjs';

export async function startWorker(setup) {
  let context, run;
  let ending = false;

  async function close() {
    ending = true;
    await context?.close().catch(() => {});
  }
  process.stdin.once('end', close);
  process.once('SIGTERM', close);
  const write = data => {
    if (!ending) process.stdout.write(JSON.stringify(data) + '\n');
  };

  async function dispatch(cmd) {
    if (!context) {
      if (!['open', 'login', 'gemini'].includes(cmd.op)) throw new WebError('请先检查连接');
      try {
        const {chromium} = await import('playwright-core');
        context = await chromium.launchPersistentContext('', {
          ...(process.env.BFFD_CHROME ? {executablePath:process.env.BFFD_CHROME} : {channel:'chrome'}),
          headless:true, chromiumSandbox:true,
          acceptDownloads: false, viewport: {width: 1360, height: 900}, timeout: 20000,
          args: ['--disable-background-mode'],
        });
      } catch {
        throw new WebError('无法启动离线测试 Chrome，请检查 BFFD_CHROME。');
      }
      if (ending) return close();
      context.once('close', () => {
        if (!ending) process.stdin.destroy();
      });
      if (setup) await setup(context);
      run = workspace(context, write);
    }
    return run(cmd);
  }

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of input) {
      if (ending) break;
      let result;
      try {
        result = {ok: true, ...await dispatch(JSON.parse(line))};
      } catch (err) {
        // Never relay Playwright traces, page text, auth URLs, cookies or profile paths.
        result = {ok: false, error: err instanceof WebError ? err.message : '网页操作中断，请检查 Chrome 和登录状态'};
      }
      write(result);
      // A profile already owned by another instance may leave no usable
      // Chrome at all. Do not report a waiting Node process as an open window.
      if (!context) {
        process.stdin.destroy();
        break;
      }
    }
  } finally {
    await close();
  }
}
