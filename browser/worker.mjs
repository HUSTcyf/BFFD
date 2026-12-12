import { chromium } from 'playwright-core';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { ChatTab, WebError, providers } from './driver.mjs';
import { resumeExisting, threadKey } from './resume.mjs';

// The control panel owns one visible Chrome. We only operate tabs created here.
// Private history lookups never take over the user's new-chat/login tabs.
export function workspace(context, headless, notify = () => {}) {
  const homes = new Map();
  const histories = new Map();
  let tabs = homes;
  let blank = context.pages().find(p => p.url() === 'about:blank');
  let prepared = false;
  let firstSend = true;
  let resumeNext = null;
  let host;

  function newPage() {
    const page = blank && !blank.isClosed() && blank.url() === 'about:blank' ? blank : null;
    blank = null;
    return page || context.newPage();
  }

  async function getTab(site, link, newRun = false) {
    if (!Object.hasOwn(providers, site)) throw new WebError('未知官网');
    const group = link ? histories : homes;
    let tab = group.get(site);
    if (!tab || tab.used || tab.page.isClosed() || tab.link !== link ||
        (newRun && threadKey(site,tab.page.url()))) {
      tab = new ChatTab(await newPage(), site);
      tab.link = link;
      group.set(site, tab);
    }
    return tab;
  }

  async function execute(cmd) {
    if (cmd.op === 'resume' || cmd.op === 'sync') {
      prepared = false;
      resumeNext = null;
      if (headless) throw new WebError('请在有窗口模式选中两个官网的原会话');
      const restored = await resumeExisting(context,cmd);
      if (cmd.op === 'sync') return restored;
      tabs = restored.tabs;
      resumeNext = restored.next;
      for (const [site,tab] of homes)
        if (tab.page === tabs.get(site).page) tab.used = true;
      prepared = firstSend = true;
      return {extra:restored.extra,threads:restored.threads,suggestsEnd:restored.suggestsEnd};
    }
    if (cmd.op === 'gemini') {
      if (headless) throw new WebError('Gemini 只在有窗口模式下使用');
      if (!['check','ask'].includes(cmd.action)) throw new WebError('Gemini 登录请使用普通 Chrome');
      if (cmd.action === 'ask' && (typeof cmd.text !== 'string' || !cmd.text.trim() || cmd.text.length > 12000))
        throw new WebError('Gemini 提示为空或超出长度限制');
      if (!host || host.used || host.page.isClosed()) host = new ChatTab(await newPage(), 'gemini');
      const site = await host.open();
      if (site.status === 'login') site.message = '请返回设置，点击「手动登录 Gemini」使用普通 Chrome';
      if (cmd.action === 'check') return {site};
      if (site.status !== 'ready') throw new WebError('Gemini · ' + site.message + '。未发送。');
      await host.confirmReady();
      host.used = true;
      await host.send(cmd.text);
      const text = await host.read(cmd.timeout, appChoice => notify({progress: {appChoice}}));
      return {text, links:host.links || []};
    }
    if (cmd.op === 'login') {
      prepared = false;
      if (headless) throw new WebError('请先关闭「后台无窗口运行」后再登录');
      await (await getTab(cmd.site)).showLogin();
      return {};
    }
    if (cmd.op === 'open') {
      prepared = false;
      resumeNext = null;
      firstSend = true;
      tabs = cmd.histories ? histories : homes;
      const newRun = cmd.newRun === true && tabs === homes;
      const sites = Object.fromEntries(Object.keys(providers).map(site =>
        [site, {status: 'checking', message: '正在检查官网编辑器…'}]));
      const progress = () => {
        if (Object.values(sites).some(s => s.status === 'verifying')) notify({progress: sites});
      };
      await Promise.all(Object.keys(providers).map(async site => {
        const link = cmd.histories?.[site];
        const options = {
          headless,
          onVerification() {
            sites[site] = {status: 'verifying', message: headless
              ? '正在等待官网验证页加载，无窗口模式最多等待 20 秒'
              : '请在专用 Chrome 中按官网提示完成验证，最多等待 60 秒'};
            progress();
          },
        };
        const tab = await getTab(site, link, newRun);
        sites[site] = await tab.open(link, options);
        // Some clients still show the home URL while rendering past messages.
        // Leave that page alone. Try a fresh blank tab once, before any edit.
        if (newRun && sites[site].status === 'occupied') {
          tab.used = true;
          const fresh = await getTab(site);
          sites[site] = await fresh.open(undefined, options);
        }
        if (link && sites[site].status === 'draft') sites[site].history = true;
        progress();
      }));
      if (newRun && Object.values(sites).every(info => ['ready','draft'].includes(info.status))) {
        await Promise.all([...homes].map(async ([site,tab]) => {
          sites[site] = await tab.prepareNewChat();
        }));
      }
      prepared = Object.values(sites).every(info => info.status === 'ready');
      return {sites};
    }
    const tab = tabs.get(cmd.site);
    if (!prepared || !tab) throw new WebError('网页未就绪，操作已停止');
    if (cmd.op === 'send') {
      if (resumeNext && resumeNext !== cmd.site) throw new WebError('恢复轮次与发言方不一致，未发送');
      // One provider can finish loading long before the other. Recheck both
      // documents after this gap, before sending or filling any user content.
      if (firstSend) {
        await Promise.all([...tabs.values()].map(page => page.confirmReady()));
        firstSend = false;
      }
      // Once filling starts the outcome could be uncertain. Never reuse that
      // document for a different topic, even if the click fails.
      tab.used = true;
      await tab.send(cmd.text);
      return {};
    }
    if (cmd.op === 'read') {
      const text = await tab.read(cmd.timeout);
      if (resumeNext) resumeNext = cmd.site === 'deepseek' ? 'chatgpt' : 'deepseek';
      return {text,thread:threadKey(cmd.site,tab.page.url())};
    }
    throw new WebError('未知的网页操作');
  }
  return async cmd => {
    try {
      return await execute(cmd);
    } catch (err) {
      prepared = false;
      throw err;
    }
  };
}

export async function startWorker(setup) {
  let context, run;
  let geminiOnly;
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
      geminiOnly = cmd.op === 'gemini';
      try {
        context = await chromium.launchPersistentContext(cmd.profile, {
          executablePath: cmd.chrome, headless: cmd.headless, chromiumSandbox: true,
          acceptDownloads: false, viewport: {width: 1360, height: 900}, timeout: 20000,
          args: ['--disable-background-mode'],
        });
      } catch {
        throw new WebError(geminiOnly ? '无法启动 Gemini。请先关闭手动登录窗口，等待 Chrome 保存登录信息。'
          : '无法启动专用 Chrome。请确认旧版或命令行登录窗口已关闭，且没有其他任务占用。');
      }
      if (ending) return close();
      context.once('close', () => {
        if (!ending) process.stdin.destroy();
      });
      if (setup) await setup(context);
      run = workspace(context, cmd.headless, write);
    }
    if (geminiOnly !== (cmd.op === 'gemini')) throw new WebError('请使用对应的专用浏览器');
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

if (import.meta.url === pathToFileURL(process.argv[1]).href) await startWorker();
