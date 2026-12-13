import { setTimeout as wait } from 'node:timers/promises';
import { bindComposer } from './extension/composer.mjs';
import { bindGemini } from './extension/gemini.mjs';

export const providers = {
  deepseek: { title: 'DeepSeek', home: 'https://chat.deepseek.com', prefix: '/a/chat/s/' },
  chatgpt: { title: 'ChatGPT', home: 'https://chatgpt.com', prefix: '/c/' },
};
// Optional host, deliberately excluded from the two participants' preflight.
const host = {title: 'Gemini', home: 'https://gemini.google.com', prefix: '/app/'};

const messages = {
  ready: '已就绪，可以输入消息',
  login: '请在普通 Chrome 原标签中手动登录，完成后保持窗口打开',
  challenge: '请在普通 Chrome 原标签中手动完成验证，再检查连接',
  forbidden: '官网拒绝访问（403），请在专用窗口核对访问权限',
  limited: '网站请求受限（429），请稍后再试',
  region: 'Gemini 官网提示当前地区暂不支持使用，请核对官网的可用地区说明。',
  network: '网页加载失败，请检查网络或证书后再试',
  missing: '未识别到可用的编辑器或会话，请检查官网页面',
  dialog: '页面上有弹窗，请先手动处理',
  appChoice: '请在 Gemini 窗口手动处理是否关联应用的提示，处理后请核对本次回复',
  draft: '有未发送的文字或附件，请先手动处理',
  busy: '网页仍在生成，请稍后再试',
  changed: '页面、会话或内容已变化，已停止操作',
  occupied: '页面仍有旧消息，请回到空白新会话',
  pendingThread: '等待 ChatGPT 建立正式会话超时，请在官网核对已提交的消息',
  waiting: '无法确认唯一可用的发送按钮，请检查编辑框',
  unpaired: '原会话有未配对的消息，请确认最后一条提问已有完整回复',
  roleMismatch: '原会话的提问和回复顺序不符，请检查是否选对了会话',
  noPrompt: '无法读取原会话中的提问，请检查官网消息是否已加载',
  noAnswer: '无法单独识别原会话的回复正文，请检查回答是否已完整显示',
  noActions: '未识别到最后一条回复的操作栏，请确认生成已结束且复制按钮已出现',
  error: '官网回复出错，请检查会话',
  timeout: '未在时限内确认完整回复，请在官网核对',
  closed: '页面已关闭或刷新，请检查连接',
};

const loginOrigins = {
  gemini: ['https://accounts.google.com'],
  chatgpt: ['https://auth.openai.com', 'https://auth.chatgpt.com', 'https://auth0.openai.com'],
  deepseek: ['https://auth.deepseek.com', 'https://accounts.deepseek.com'],
};

// Keep the last observed stage, never a partial answer or a raw page error.
const geminiWait = {
  busy: '页面仍显示正在生成',
  prompt: '未识别到本次提问的完整回显',
  response: '未识别到本次回复',
  actions: '未识别到回复完成操作栏',
  body: '未识别到回复正文',
  answer: '回复正文尚未稳定',
};

const draftNames = {text: '文字', file: '附件', both: '文字和附件'};

function report(status, kind) {
  if (status === 'timeout' && Object.hasOwn(geminiWait, kind))
    return {status, message: '已到等待时限，' + geminiWait[kind] + '，请在原标签核对'};
  if (status === 'draft' && Object.hasOwn(draftNames, kind))
    return {status, message: '输入框有未发送的' + draftNames[kind]};
  return {status, message: messages[status] || messages.changed};
}

export class WebError extends Error {}

function target(site, link) {
  if (site === 'gemini') {
    if (link !== undefined) throw new WebError('Gemini 只支持空白新对话');
    return '/app';
  }
  const {home, prefix} = providers[site];
  if (link === undefined) return '/';
  if (typeof link !== 'string' || !link.startsWith(home + prefix) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(link.slice(home.length + prefix.length)))
    throw new WebError('需要指定官网私人会话地址');
  return link.slice(home.length);
}

// Keep the same tab from manual login through preflight and the first submission.
// A later task must never submit a new topic to an already used conversation.
export class ChatTab {
  constructor(page, site, {existing = false} = {}) {
    this.page = page;
    this.site = site;
    this.provider = site === 'gemini' ? host : providers[site];
    this.phase = 'opening';
    this.requested = null;
    if (existing || page.document) return; // 恢复只绑定已有文档，不创建页面或重复安装导航监听。
    // Observe document changes even while the user is signing in or after
    // a timeout. Retain no response objects, URLs, login parameters or cookies.
    page.on('response', res => {
      if (!res.request().isNavigationRequest() || res.frame() !== page.mainFrame()) return;
      const status = res.status();
      const headers = status === 403 ? res.headers() : {};
      this.latest = {
        status, ok: res.ok(),
        plain: /^(application\/(?:[\w.-]+\+)?json|text\/plain)\b/i.test(headers['content-type']),
        challenge: headers['cf-mitigated'] === 'challenge',
      };
    });
    page.on('domcontentloaded', () => { this.loaded = this.latest; });
  }

  async navigateOnce(path) {
    if (this.requested !== null) return this.requested === path;
    this.requested = path;
    if (this.page.document) return true; // The extension selected an existing tab or opened this exact path.
    const response = await this.page.goto(this.provider.home + path, {
      waitUntil: 'commit', timeout: 25000,
    });
    return !!response;
  }

  async showLogin() {
    if (this.site === 'gemini' && !this.page.document) throw new WebError('请从设置页打开普通 Chrome 登录 Gemini');
    if (!await this.navigateOnce(target(this.site))) throw new WebError('请在专用窗口打开官网首页');
    const {origin} = new URL(this.page.url());
    if (origin !== this.provider.home && !loginOrigins[this.site].includes(origin))
      throw new WebError('标签页地址已变化，请先完成登录或关闭该标签页后重新打开官网');
    // No evaluation, filling or clicking on sign-in pages.
    await this.page.bringToFront();
  }

  async evaluate(command) {
    try {
      return await this.adapter.evaluate((perform, arg) => perform(arg), command);
    } catch {
      return {status: 'closed'};
    }
  }

  async attachHistory() {
    const {home,prefix} = this.provider;
    const url = new URL(this.page.url());
    if (url.origin !== home || url.username || url.password) this.fail('changed');
    const path = target(this.site, home + url.pathname.replace(/\/$/,''));
    this.adapter = await this.page.evaluateHandle(bindComposer, {site:this.site, home,prefix,path});
    const probe = await this.evaluate({op:'probe',history:true});
    if (probe.status !== 'ready') this.fail(probe.status, probe.kind);
    this.count = probe.count;
    // The answer can mount before its toolbar. Wait only on the same bound
    // document and row count. A draft, page change or other error still aborts.
    const deadline = Date.now() + 2000;
    let history = await this.evaluate({op:'history'});
    while (history.status === 'noActions' && Date.now() < deadline) {
      await wait(200);
      history = await this.evaluate({op:'history'});
    }
    if (history.status !== 'history') this.fail(history.status, history.kind);
    this.phase = 'ready';
    return history.turns;
  }

  async open(link, {verificationMs = 60000,
                    accountMs = 30000, onVerification} = {}) {
    const gemini = this.site === 'gemini';
    const {home, prefix} = this.provider;
    const path = target(this.site, link);
    const page = this.page;
    this.phase = 'opening';
    let bound;
    try {
      if (!await this.navigateOnce(path)) return report('changed');
      let deadline = Date.now() + 25000;
      let verificationEnd;
      let accountEnd;
      let pending = 'network';
      let stable = null;
      while (Date.now() < deadline) {
        if (page.isClosed()) return report('closed');
        if (page.document) {
          const info = await page.document();
          if (info.loading) { await wait(200); continue; }
          if (info.outside) return report('login');
          if (info.challenge) return report('challenge');
          if (info.status === 403) return report('forbidden');
          if (info.status === 429) return report('limited');
          if (!info.doc || info.status >= 400) return report('network');
          if (this.loaded?.doc !== info.doc) this.loaded = this.latest = {ok:true, doc:info.doc};
        }
        const address = new URL(page.url());
        if (address.origin !== home) {
          return report(loginOrigins[this.site].includes(address.origin) ? 'login' : 'changed');
        }
        if (!this.loaded || this.loaded !== this.latest) {
          await wait(100);
          continue;
        }
        const doc = this.loaded;
        if (doc.status === 429) return report('limited');
        let status, count, kind;
        if (doc.status === 403) {
          if (gemini) return report('forbidden');
          // The title can be empty for several seconds before the site shows
          // its verification UI. Never bind or operate the editor on a 403.
          if (doc.plain) return report('forbidden');
          const title = (await page.title().catch(() => '')).trim();
          if (doc !== this.latest) continue;
          const challenge = doc.challenge || /moment|请稍候|请稍等|verification|验证您是真人/i.test(title);
          if (title && !challenge) return report('forbidden');
          status = challenge ? 'challenge' : 'forbidden';
        } else {
          if (!doc.ok) return report('network');
          if (bound !== doc) {
            stable = null;
            await this.adapter?.dispose().catch(() => {});
            this.adapter = await page.evaluateHandle(gemini ? bindGemini : bindComposer,
              {site: this.site, home, prefix, path});
            bound = doc;
          }
          ({status, count, kind} = await this.evaluate({op: 'probe'}));
        }
        if (doc !== this.latest) continue;
        if (gemini && status === 'accountPending') {
          accountEnd ??= Date.now() + accountMs;
          if (Date.now() >= accountEnd) return report('login');
          pending = 'login';
          deadline = accountEnd;
          stable = null;
          await wait(400);
          continue;
        }
        if (status === 'challenge' || status === 'forbidden') {
          if (gemini || page.document) return report(status);
          // Once the wait expires, another check should only observe this page.
          // A successful document or a cleared in-page prompt still proceeds below.
          if (this.timedOutDocument === doc) return report(status);
          stable = null;
          pending = status;
          if (!verificationEnd) {
            verificationEnd = Date.now() + verificationMs;
            onVerification?.();
            await page.bringToFront();
          }
          deadline = verificationEnd;
          await wait(250);
          continue;
        }
        if (status === 'ready' && count === stable) {
          this.count = count;
          this.phase = 'ready';
          return report('ready');
        }
        if (!['ready','missing'].includes(status)) return report(status, kind);
        // A successful landing page gets its normal editor load budget.
        // A second verification prompt never resets the original time limit.
        if (pending !== 'missing') deadline = Date.now() + (gemini ? 35000 : 12000);
        pending = 'missing';
        stable = status === 'ready' ? count : null;
        await wait(350);
      }
      if (pending === 'challenge' || pending === 'forbidden') this.timedOutDocument = this.loaded;
      return report(pending);
    } catch {
      return report(page.isClosed() ? 'closed' : 'network');
    }
  }

  fail(status, kind) {
    this.phase = 'failed';
    throw new WebError(this.provider.title + ' · ' + report(status, kind).message + '。不会自动重发。');
  }

  async prepareNewChat() {
    if (this.site === 'gemini' || this.requested !== '/' || this.used) return report('changed');
    const result = await this.evaluate({op:'clearHome', until:Date.now()+1500});
    if (result.status === 'ready' && this.phase === 'ready') return report('ready');
    if (!['ready','cleared'].includes(result.status)) return report(result.status);
    // Only clear once. Let the site finish removing attachments, then make
    // sure the same empty editor remains stable before any prompt is sent.
    const deadline = Date.now()+2000;
    let empty = false;
    for (;;) {
      const probe = await this.evaluate({op:'probe'});
      if (probe.status === 'ready' && probe.count === 0) {
        if (empty) break;
        empty = true;
      } else if (empty || probe.status !== 'draft' || probe.kind !== 'file' || Date.now() >= deadline) {
        return report(probe.status === 'ready' ? 'changed' : probe.status,probe.kind);
      }
      await wait(empty ? 350 : 150);
    }
    this.phase = 'ready';
    this.count = 0;
    return {status:'ready', message:'已清空输入框，新会话已就绪'};
  }

  async confirmReady() {
    if (this.phase !== 'ready') this.fail('closed');
    const {status, count, kind} = await this.evaluate({op: 'probe'});
    if (status !== 'ready') this.fail(status, kind);
    if (count !== this.count) this.fail('changed');
  }

  async send(text) {
    if (this.phase !== 'ready' || !text?.trim()) this.fail('changed');
    this.phase = 'editing';
    const filled = await this.evaluate({op: 'fill', text, count: this.count});
    if (filled.status !== 'filled') this.fail(filled.status, filled.kind);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await wait(120);
      const {status, kind} = await this.evaluate({op: 'canSend'});
      if (status === 'waiting') continue;
      if (status !== 'enabled') this.fail(status, kind);
      // Only one click, even if the page reloads or never echoes this request.
      if (this.page.isClosed() || this.phase !== 'editing') this.fail('closed');
      const submitted = await this.evaluate({op: 'submit', until: Date.now() + 1500});
      if (submitted.status !== 'sent') this.fail(submitted.status, submitted.kind);
      this.phase = 'submitted';
      return;
    }
    this.fail('waiting');
  }

  async read(seconds, onAppChoice = () => {}) {
    if (this.phase !== 'submitted' || !Number.isFinite(seconds) || seconds <= 0) this.fail('changed');
    const deadline = Date.now() + seconds * 1000;
    let candidate = null;
    let waitingForChoice = false;
    let pendingThread = false;
    let lastStage;
    // A short final check is allowed for a complete message first seen within the budget.
    while (Date.now() <= deadline || (candidate && Date.now() < deadline + 1500)) {
      const {status, text, count, links, reason} = await this.evaluate({op: 'read'});
      if (this.site === 'gemini') lastStage = status === 'waiting' ? reason : status;
      pendingThread = status === 'pendingThread';
      if (waitingForChoice !== (status === 'appChoice')) {
        waitingForChoice = !waitingForChoice;
        onAppChoice(waitingForChoice);
      }
      if (status === 'answer') {
        if (text !== candidate?.text || count !== candidate.count) {
          if (Date.now() > deadline) break;
          candidate = {text, count, since: Date.now()};
        } else if (Date.now() - candidate.since >= 750) {
          this.count = count;
          this.links = links;
          this.phase = 'ready';
          return text;
        }
      } else if (status === 'busy' || status === 'waiting' || waitingForChoice || pendingThread) {
        candidate = null;
      } else {
        this.fail(status);
      }
      await wait(280);
    }
    this.fail(waitingForChoice ? 'appChoice' : pendingThread ? 'pendingThread' : 'timeout', lastStage);
  }
}
