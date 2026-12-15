import { setTimeout as wait } from 'node:timers/promises';
import { bindComposer } from './extension/composer.mjs';
import { bindGemini } from './extension/gemini.mjs';
import { installUploads } from './extension/uploads.mjs';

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
  uploadVersion: '当前扩展不支持附件，请在 chrome://extensions 重新加载 BFFD 后再连接',
  uploadAmbiguous: '有多个可用的附件入口，无法确定使用哪一个。未填写正文或发送',
  uploadUnavailable: '当前编辑器的附件入口不可用。未填写正文或发送',
  uploadUnsupported: '当前附件入口不接受这批文件的类型或数量。未填写正文或发送',
  uploadExpired: '附件准备已超时。未填写正文或发送',
  uploadStart: '填写正文后编辑器有变化，或页面未接收附件。未点击发送，请核对草稿',
  uploadRejected: '官网提示附件上传失败。未点击发送，请核对草稿',
  uploadPreviewMissing: '没有等到完整的附件预览。未点击发送，请核对草稿',
  uploadPreviewChanged: '附件或预览在核对时发生变化。未点击发送，请核对草稿',
  uploadPreviewMismatch: '附件预览与本次文件不符。未点击发送，请核对草稿',
  uploadButton: '附件已就绪，但未确认唯一可用的发送按钮。未点击发送，请核对草稿',
  uploadFailed: '附件未被接受、预览不符或上传失败。未点击发送，请在官网核对草稿',
  uploading: '等待附件上传超时。未点击发送，请在官网核对草稿',
  busy: '网页仍在生成，请稍后再试',
  changed: '页面、会话或内容已变化，已停止操作',
  threadChanged: '原会话地址已变化，请核对当前标签',
  messageChanged: '本轮消息 ID 已变化或与旧消息重复，已停止读回',
  echoMismatch: '多次核对后本轮提问回显仍与发送内容不匹配，请核对原页',
  previousMismatch: '本轮提问前的回答与上一轮不匹配',
  extraMessages: '原会话的新增消息超过本轮的一问一答，已停止读回，请核对官网',
  occupied: '页面仍有旧消息，请回到空白新会话',
  pendingThread: '等待 ChatGPT 建立正式会话超时，请在官网核对已提交的消息',
  waiting: '无法确认唯一可用的发送按钮，请检查编辑框',
  unpaired: '原会话有未配对的消息，请确认最后一条提问已有完整回复',
  historyWindow: '原会话只显示了部分历史，请向上滚动，待前文和末轮同时显示后再核对',
  roleMismatch: '原会话的提问和回复顺序不符，请检查是否选对了会话',
  noPrompt: '无法读取原会话中的提问，请检查官网消息是否已加载',
  noAnswer: '无法单独识别原会话的回复正文，请检查回答是否已完整显示',
  noActions: '未识别到最后一条回复的操作栏，请确认生成已结束且复制按钮已出现',
  error: '官网回复出错，请检查会话',
  timeout: '未在时限内确认完整回复，请在官网核对',
  focus: '无法激活本轮的原标签，标签可能已关闭、刷新或移到其他窗口，请核对官网',
  closed: '页面已关闭或刷新，请检查连接',
};

const loginOrigins = {
  gemini: ['https://accounts.google.com'],
  chatgpt: ['https://auth.openai.com', 'https://auth.chatgpt.com', 'https://auth0.openai.com'],
  deepseek: ['https://auth.deepseek.com', 'https://accounts.deepseek.com'],
};

// Keep the last observed stage, never a partial answer or a raw page error.
const replyWait = {
  busy: '页面仍显示正在生成',
  previous: '页面仍停在上一条回答，未看到本轮提问，请滚到对话底部',
  prompt: '未识别到本次提问的完整回显',
  noThread: '官网尚未显示正式会话地址',
  noViewport: '未找到可安全滚动的聊天区域',
  emptyList: '已尝试滚到底部，消息列表仍为空',
  unmatchedRows: '页面已有正文或消息标记，但未识别出对话行',
  rebound: '重新定位原页后仍未看到消息',
  alignment: '本次提问回显或回复顺序仍未匹配',
  echoRetry: '本轮提问回显复核尚未匹配',
  window: '当前显示的消息无法唯一匹配本轮提问，请向上滚动加载前一轮',
  response: '未识别到本次回复',
  actions: '未识别到回复完成操作栏',
  settling: '生成已停止，正文仍在核对',
  body: '未识别到回复正文',
  answer: '回复正文尚未稳定',
};

const draftNames = {text: '文字', file: '附件', both: '文字和附件'};

// ChatGPT can expose the copy action and the score heading before it mounts
// the rows. Only this incomplete shape gets extra time, within the read budget.
function pendingScore(text, layout) {
  return !!layout?.some(([tag,a,b]) => tag==='h2' && /\d\s*%$/.test(text.slice(a,b).trim())) &&
    layout.some(([tag,a,b]) => tag==='h1' && /\d\s*\/\s*\d/.test(text.slice(a,b))) &&
    !layout.some(([tag]) => tag==='bar');
}

function report(status, kind, hidden = false) {
  if (status === 'timeout' && Object.hasOwn(replyWait, kind))
    return {status, message: '已到等待时限，' + replyWait[kind] +
      (hidden ? '。最后检查时网页在后台' : '') + '，请在原标签核对'};
  if (status === 'draft' && Object.hasOwn(draftNames, kind))
    return {status, message: '输入框有未发送的' + draftNames[kind]};
  return {status, message: messages[status] || messages.changed};
}

export class WebError extends Error {}

// Send only our fixed error messages. A lost click acknowledgement must never
// be downgraded to a safe-to-resume upload failure.
export function failureReport(err,fallback) {
  if (!(err instanceof WebError)) return {ok:false,error:fallback};
  return {ok:false,error:err.message,...(err.uploadBlocked===true && {uploadBlocked:true})};
}

// Five user files (12 MiB total) and at most one locally rendered image.
export function checkFiles(files, maxFiles = 6, maxMiB = 13) {
  const invalid = () => { throw new WebError('附件格式不正确或超过大小限制'); };
  if (!Array.isArray(files) || files.length > maxFiles) invalid();
  let left = maxMiB * 1024 * 1024;
  const names = new Set();
  for (const file of files) {
    if (!file || Object.keys(file).sort().join(',') !== 'data,name,type') invalid();
    const {name,type,data} = file;
    if (typeof name !== 'string' || !name.trim() || name!==name.trim() || /^\.\.?$/.test(name) ||
        /[\\/:*\x00-\x1f\x7f]/.test(name) || Buffer.byteLength(name)>255 || names.has(name) ||
        typeof type !== 'string' || !/^[\w.+-]{1,64}\/[\w.+-]{1,128}$/.test(type) ||
        typeof data !== 'string' || !data.length || data.length>Math.ceil(left/3)*4) invalid();
    names.add(name);
    const raw = Buffer.from(data,'base64');
    left -= raw.length;
    if (left<0 || raw.toString('base64')!==data) invalid();
  }
}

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
  constructor(page, site, {existing = false, uploadTimeoutMs = 60000} = {}) {
    this.page = page;
    this.site = site;
    this.provider = site === 'gemini' ? host : providers[site];
    this.phase = 'opening';
    this.requested = null;
    this.uploadTimeoutMs = uploadTimeoutMs;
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

  async attachExisting({blank = false, draft, minRows = 0, latest = false} = {}) {
    const {home,prefix} = this.provider;
    const url = new URL(this.page.url());
    if (url.origin !== home || url.username || url.password) this.fail('changed');
    const path = blank ? '/' : target(this.site, home + url.pathname.replace(/\/$/,''));
    if (!this.page.document) await this.page.evaluate(installUploads);
    this.adapter = await this.page.evaluateHandle(bindComposer, {site:this.site, home,prefix,path});
    const check = {op:'probe',history:!blank,minRows,latest};
    let probe = await this.evaluate(check);
    const revealEnd = Date.now() + 2000;
    while (probe.status === 'loadingHistory') {
      if (Date.now() >= revealEnd) this.fail('historyWindow');
      await wait(200);
      probe = await this.evaluate(check);
    }
    if (!blank && draft && probe.status==='draft' && probe.kind==='both') {
      const result=await this.evaluate({op:'verifyPngDraft',history:true,text:draft.text,
        count:draft.count,attachments:[draft.file],until:Date.now()+12000});
      if (result.status!=='filled') this.fail(result.status,result.kind);
      // A read-only sync cannot change the draft or arm the submit action.
      // Wait for decoding and the same stability check as a fresh upload.
      const end=Date.now()+this.uploadTimeoutMs;
      do {
        probe=await this.evaluate({op:'probe',history:true});
        if (!['uploading','waitingPreview'].includes(probe.status)) break;
        if (Date.now()>=end) this.fail(probe.status==='uploading'?'uploading':'uploadPreviewMissing');
        await wait(220);
      } while (true);
      if (probe.count!==draft.count && probe.status==='ready') this.fail('changed');
      this.stagedDraft=draft;
    }
    if (probe.status !== 'ready') this.fail(probe.status, probe.kind);
    if (latest && !probe.latest) throw new WebError('请在扩展管理页重新加载 BFFD 1.1.9 或更新版本，再核对原会话。未发送。');
    this.count = probe.count;
    if (blank) {
      if (this.count !== 0) this.fail('occupied');
      this.phase = 'ready';
      await wait(350);
      await this.confirmReady();
      return;
    }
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
            if (!page.document) await page.evaluate(installUploads);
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

  fail(status, kind, hidden = false) {
    const error = new WebError(this.provider.title + ' · ' + report(status, kind, hidden).message + '。不会自动重发。');
    if (this.phase==='editing' && Object.hasOwn(messages,status) && status.startsWith('upload'))
      error.uploadBlocked=true;
    this.phase = 'failed';
    throw error;
  }

  async confirmReady() {
    if (this.phase !== 'ready') this.fail('closed');
    const {status, count, kind} = await this.evaluate({op: 'probe'});
    if (status !== 'ready') this.fail(status, kind);
    if (count !== this.count) this.fail('changed');
  }

  async activateTurn() {
    // Select the provider tab before filling and reading. The extension
    // leaves the window in the background, even if the tab changes.
    try {
      await this.page.bringToFront();
    } catch {
      this.fail('focus');
    }
  }

  async send(text, attachments = [], onSubmitting) {
    if (this.phase !== 'ready' || !text?.trim()) this.fail('changed');
    checkFiles(attachments);
    await this.activateTurn();
    const files = attachments.length > 0;
    if (files) {
      const probe = await this.evaluate({op:'probe',forUpload:true});
      if (probe.status !== 'ready') this.fail(probe.status,probe.kind);
      if (!probe.uploads) this.fail('uploadVersion');
      if (probe.count !== this.count) this.fail('changed');
    }
    this.phase = 'editing';
    let filled;
    if (this.stagedDraft) {
      const {file,reply}=this.stagedDraft;
      const same=attachments.length===1 && ['type','name','data'].every(k=>file[k]===attachments[0][k]);
      if (!same || !text.startsWith('【恢复对话】') || !text.endsWith('【对方发言】\n'+reply))
        this.fail('uploadPreviewMismatch');
      this.stagedDraft=null;
      filled=await this.evaluate({op:'resumePngDraft',count:this.count,text,until:Date.now()+3000});
    } else {
      filled = await this.evaluate({text, count: this.count, ...(files
        ? {op:'fillFiles',attachments,until:Date.now()+12000} : {op:'fill'})});
    }
    if (filled.status !== 'filled') this.fail(filled.status, filled.kind);
    // One budget for late preview mounts, upload progress, decoding and
    // button readiness. A state change never restarts the clock or the upload.
    const deadline = Date.now() + (files ? this.uploadTimeoutMs : 8000);
    let timeout = files ? 'uploading' : 'waiting';
    while (Date.now() < deadline) {
      await wait(Math.min(files ? 220 : 120,deadline-Date.now()));
      if (Date.now() >= deadline) break;
      const {status, kind} = await this.evaluate({op: 'canSend'});
      if (status === 'waiting' || status === 'uploading' || status === 'waitingPreview') {
        if (files) timeout = status==='waitingPreview' ? 'uploadPreviewMissing' :
          status==='waiting' ? 'uploadButton' : 'uploading';
        continue;
      }
      if (status !== 'enabled') this.fail(status, kind);
      if (Date.now() >= deadline) break;
      // Only one click, even if the page reloads or never echoes this request.
      if (this.page.isClosed() || this.phase !== 'editing') this.fail('closed');
      this.phase = 'submitting';
      onSubmitting?.();
      const submitted = await this.evaluate({op: 'submit', until: Date.now() + 1500});
      if (submitted.status !== 'sent') this.fail(submitted.status, submitted.kind);
      this.phase = 'submitted';
      return;
    }
    this.fail(timeout);
  }

  async readSample(watchMs = 0) {
    const sample = await this.evaluate({op:'read',watchMs});
    if (sample.status !== 'changed' || this.site !== 'deepseek') return sample;
    // In 1.1.6 a nonempty placeholder before the assistant Markdown mounts
    // looks like a second user message. A partial prompt echo also reports
    // "changed". Recheck the same bound document and pinned path. Only the
    // forUpload probe leaves the pre-send message cursor untouched.
    const probe = await this.evaluate({op:'probe', forUpload:true});
    if (probe.status === 'busy') return {...probe,hidden:sample.hidden};
    if (probe.status === 'ready') {
      if (!probe.uploads || !Number.isInteger(probe.count) || probe.count < this.count) return sample;
      if (probe.count > this.count + 2) return {status:'extraMessages'};
    } else if (probe.status !== 'missing') return probe;
    // An editor may be disabled while streaming. No probe can supply an
    // answer. Only a subsequent read with the exact echo and toolbar can.
    return {status:'waiting', reason:'alignment',hidden:sample.hidden};
  }

  async read(seconds, onAppChoice = () => {}, onStage = () => {}) {
    if (this.phase !== 'submitted' || !Number.isFinite(seconds) || seconds <= 0) this.fail('changed');
    await this.activateTurn();
    const deadline = Date.now() + seconds * 1000;
    let candidate = null, echoSince;
    let waitingForChoice = false;
    let pendingThread = false;
    let lastStage, lastHidden, lastFollowed, lastEcho, lastFrozen, nextReport=0;
    // A short final check is allowed for a complete message first seen within the budget.
    while (Date.now() <= deadline || (candidate && Date.now() < deadline + 1500)) {
      let sample = await this.readSample(280);
      // Re-read the same bound document, including on a hidden page with
      // throttled timers. Never re-submit or relax a thread/identity failure.
      if (this.site==='chatgpt' && sample.status==='echoMismatch') {
        echoSince ??= Date.now();
        if (Date.now()-echoSince < 4000)
          sample = {status:'waiting',reason:'echoRetry',hidden:sample.hidden};
      } else {
        echoSince = undefined;
      }
      const {status, text, count, links, layout, reason, observed, hidden, followed, echo, frozen} = sample;
      const stage = status === 'waiting' ? reason : status;
      if (Object.hasOwn(replyWait,stage) &&
          (stage!==lastStage || lastEcho!==echo || lastFrozen!==frozen || lastHidden!==(hidden===true) || lastFollowed!==(followed===true) ||
           Date.now()>=nextReport)) {
        nextReport=Date.now()+15000;
        onStage({stage,hidden:hidden===true,followed:followed===true,
          ...(typeof this.page.emulated==='boolean' ? {emulated:this.page.emulated} : {}),
          ...(this.site==='gemini' ? {echo:echo===true,frozen:frozen??null} : {})});
      }
      lastEcho=echo;
      lastFrozen=frozen;
      lastHidden = hidden === true;
      lastStage = stage;
      lastFollowed = followed === true;
      pendingThread = status === 'pendingThread';
      if (waitingForChoice !== (status === 'appChoice')) {
        waitingForChoice = !waitingForChoice;
        onAppChoice(waitingForChoice);
      }
      if (status === 'answer') {
        const now = Date.now();
        const shape = JSON.stringify(layout);
        if (text !== candidate?.text || count !== candidate.count) {
          if (now > deadline) break;
          candidate = {text, count, since:now, shape, changed:now};
        } else if (candidate.shape !== shape) {
          candidate.shape = shape;
          candidate.changed = now;
        }
        const loading = this.site==='chatgpt' && pendingScore(text,layout);
        const stable = !loading && now - candidate.changed >= 750;
        // A missing or animated widget must never prevent text fallback.
        if (now - candidate.since >= 750 &&
            (stable || now >= Math.min(deadline, candidate.since + (loading ? 6000 : 2000)))) {
          let frames;
          if (layout?.some(([kind,,,url])=>kind==='card' || kind==='table' || kind==='cite' && !url)) {
            const snapshot=await this.evaluate({op:'layout'});
            // A hover-only source can take several seconds to resolve. Keep
            // the original deadline and cursor if the answer changed meanwhile.
            const latest=await this.readSample();
            if (!['answer','waiting','busy'].includes(latest.status)) this.fail(latest.status,latest.kind);
            if (latest.status!=='answer' || latest.text!==text || latest.count!==count) {
              candidate=null;
              continue;
            }
            if (snapshot.status==='snapshot' && snapshot.text===text) {
              if (snapshot.frames?.length) frames=snapshot.frames;
              for (const cite of snapshot.cites || []) {
                const slot=layout.find(h=>h[0]==='cite' && h[1]===cite[1] && h[2]===cite[2]);
                if (slot && cite[3]) slot.splice(3,2,cite[3],cite[4]);
              }
            }
          }
          this.count = count;
          this.links = links;
          this.layout = layout;
          this.frames = frames;
          this.phase = 'ready';
          return text;
        }
      } else if (status === 'busy' || status === 'waiting' || waitingForChoice || pendingThread) {
        candidate = null;
      } else {
        this.fail(status);
      }
      // Keep polling outside Chrome when the page is hidden. Visible chat
      // documents can instead wake on a DOM change during the next sample.
      if (!observed) await wait(280);
    }
    this.fail(waitingForChoice ? 'appChoice' : pendingThread ? 'pendingThread' : 'timeout', lastStage, lastHidden);
  }
}
