import { ChatTab, WebError, checkFiles, providers } from './driver.mjs';
import { resumeExisting, threadId, threadKey } from './resume.mjs';
import { archive } from './archive.mjs';
import { generateSticker } from './sticker-preview.mjs';

// Reuse a unique matching page in the paired Chrome window.
// A new task may navigate an idle provider tab, never reuse an old document binding.
export function workspace(context, notify = () => {}) {
  const homes = new Map();
  const histories = new Map();
  let tabs = homes;
  let blank = context.pages().find(p => p.url() === 'about:blank');
  let prepared = false;
  let firstSend = true;
  let resumeNext = null;
  let host;
  // Between the panel and its child process the connection is handed off
  // without writing the files to disk or putting them on a command line.
  let staged, opening, expiry;
  const expire = () => { staged = null; };

  async function selectTab(site, previous, link, newRun = false) {
    let page;
    if (context.sitePage) {
      // Recheck uniqueness even when the previous tab still exists. Only an
      // explicit history lookup may reuse a page we already submitted to.
      page = await context.sitePage(site, link, previous?.used && !link ? previous.page : null);
      if (page === previous?.page && !previous.used && previous.link === link) return previous;
    } else {
      // Offline fixtures navigate their own pages, without access to the user's profile.
      if (previous && !previous.used && !previous.page.isClosed() && previous.link === link &&
          !(newRun && threadKey(site, previous.page.url()))) return previous;
      const empty = blank && !blank.isClosed() && blank.url() === 'about:blank' ? blank : null;
      blank = null;
      page = empty || await context.newPage();
    }
    const tab = new ChatTab(page, site);
    tab.link = link;
    return tab;
  }

  async function getTab(site, link, newRun = false) {
    if (!Object.hasOwn(providers, site)) throw new WebError('未知官网');
    const group = link ? histories : homes;
    const tab = await selectTab(site, group.get(site), link, newRun);
    group.set(site, tab);
    return tab;
  }

  async function execute(cmd) {
    const batch = staged;
    staged = null;
    clearTimeout(expiry);
    if (!['send','read'].includes(cmd.op)) opening = null;
    if (cmd.op==='tidy') {
      prepared=false;
      return {counts:await context.call({op:'tidy'})};
    }
    if (cmd.op==='archive') {
      prepared=false;
      return archive(context,cmd);
    }
    if (cmd.op==='viewThread') {
      prepared=false;
      const prefix=cmd.site==='gemini' ? '/app/' : providers[cmd.site]?.prefix;
      if (!prefix || !/^[A-Za-z0-9_-]{1,128}$/.test(cmd.id)) throw new WebError('官网会话 ID 无效');
      const page=context.pages().find(p=>p.site===cmd.site && threadId(cmd.site,p.url())===cmd.id);
      if (page) {
        const info=await page.document();
        if (!info.doc || threadId(cmd.site,info.url)!==cmd.id)
          throw new WebError('原会话页面正在变化，请稍后再打开。');
        await page.call('focus',{doc:info.doc,foreground:true});
      } else await context.ensurePage(cmd.site,prefix+cmd.id,true);
      return {};
    }
    if (cmd.op === 'stage') {
      prepared = false;
      checkFiles(cmd.attachments,5,12);
      if (!cmd.attachments.length || !/^\d{8}-\d{6}(?:-\d{6})?$/.test(cmd.id) ||
          !Array.isArray(cmd.sites) || !cmd.sites.length || cmd.sites.length>2 ||
          !cmd.sites.every(site=>Object.hasOwn(providers,site))) throw new WebError('附件接收方无效');
      staged = {id:cmd.id,sites:new Set(cmd.sites),files:cmd.attachments};
      // An aborted process start must not keep a batch alive indefinitely.
      expiry = setTimeout(expire,60000);
      expiry.unref();
      return {};
    }
    if (cmd.op === 'resume' || cmd.op === 'sync') {
      prepared = false;
      resumeNext = null;
      const restored = await resumeExisting(context,cmd);
      if (cmd.op === 'sync') return restored;
      tabs = restored.tabs;
      resumeNext = restored.next;
      for (const [site,tab] of homes)
        if (tab.page === tabs.get(site).page) tab.used = true;
      prepared = firstSend = true;
      return {extra:restored.extra,threads:restored.threads,threadIds:restored.threadIds,suggestsEnd:restored.suggestsEnd};
    }
    if (cmd.op === 'gemini' || cmd.op === 'login' && cmd.site === 'gemini' && context.sitePage) {
      const login = cmd.op === 'login';
      if (login) prepared = false;
      if (!login && !['check','ask'].includes(cmd.action)) throw new WebError('Gemini 登录请使用普通 Chrome');
      if (cmd.action === 'ask' && (typeof cmd.text !== 'string' || !cmd.text.trim() || cmd.text.length > 12000))
        throw new WebError('Gemini 提示为空或超出长度限制');
      host = await selectTab('gemini', host);
      if (login) {await host.showLogin();return {};}
      if (cmd.action==='ask' && context.sitePage) await host.activateTurn();
      const site = await host.open();
      if (site.status === 'login') site.message = '请返回设置，点击「手动登录 Gemini」使用普通 Chrome';
      if (cmd.action === 'check') return {site};
      if (site.status !== 'ready') throw new WebError('Gemini · ' + site.message + '。未发送。');
      await host.confirmReady();
      host.used = true;
      await host.send(cmd.text,cmd.attachments);
      notify({progress:{stage:'clicked'}});
      const text = await host.read(cmd.timeout, appChoice => notify({progress: {appChoice}}),
        progress=>notify({progress}));
      return {text,links:host.links || [],threadId:threadId('gemini',host.page.url())};
    }
    if (cmd.op === 'login') {
      prepared = false;
      await (await getTab(cmd.site)).showLogin();
      return {};
    }
    if (cmd.op === 'open') {
      prepared = false;
      if (cmd.uploadKey || batch) {
        if (!batch || batch.id!==cmd.uploadKey || cmd.newRun!==true || cmd.histories)
          throw new WebError('本局开场附件已失效，未发送');
        opening = batch;
      }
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
          onVerification() {
            sites[site] = {status:'verifying', message:'请在 Chrome 中按官网提示完成验证，最多等待 60 秒'};
            progress();
          },
        };
        const tab = await getTab(site, link, newRun);
        sites[site] = await tab.open(link, options);
        // Some clients still show the home URL while rendering past messages.
        // Return to the homepage once in the same idle tab.
        if (newRun && sites[site].status === 'occupied') {
          tab.used = true;
          const fresh = await getTab(site);
          sites[site] = await fresh.open(undefined, options);
        }
        if (link && sites[site].status === 'draft') sites[site].history = true;
        progress();
      }));
      prepared = Object.values(sites).every(info => info.status === 'ready');
      if (!prepared) opening = null;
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
      const files = opening?.sites.delete(cmd.site)
        ? [...opening.files,...(cmd.attachments || [])] : cmd.attachments;
      if (!opening?.sites.size) opening = null;
      await tab.send(cmd.text,files,cmd.reportSubmit===true ?
        () => notify({progress:{stage:'submitting'}}) : undefined);
      return files?.length ? {uploaded:files.length} : {};
    }
    if (cmd.op === 'read') {
      const address=()=>({thread:threadKey(cmd.site,tab.page.url()),threadId:threadId(cmd.site,tab.page.url())});
      let pinned;
      // An echoed question proves the destination even if the answer later
      // times out. A provisional URL or a previous answer cannot pin it.
      const text = await tab.read(cmd.timeout, undefined, cmd.reportStage===true ? progress=>{
        progress.hasThread=!!threadId(cmd.site,tab.page.url());
        if (['response','actions','answer'].includes(progress.stage)) {
          const current=address();
          if (current.threadId) pinned??=current;
          Object.assign(progress,pinned);
        }
        notify({progress});
      } : undefined);
      if (pinned && pinned.thread!==address().thread)
        throw new WebError('读回时原会话地址已变化，请核对本轮回复。不会自动重发。');
      if (resumeNext) resumeNext = cmd.site === 'deepseek' ? 'chatgpt' : 'deepseek';
      return {text,...address(),
        ...(tab.layout && {layout:tab.layout}),
        ...(tab.frames && {frames:tab.frames})};
    }
    throw new WebError('未知的网页操作');
  }
  return async cmd => {
    // Image requests use the shared Gemini tab. Even a rejected request
    // must preserve the relay's prepared pages, next speaker and opening files.
    if (cmd.op==='gemini' && cmd.action==='sticker')
      return generateSticker(context,cmd,notify);
    try {
      return await execute(cmd);
    } catch (err) {
      prepared = false;
      opening = null;
      throw err;
    }
  };
}
