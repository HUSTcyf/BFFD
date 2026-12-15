import {createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {ChatTab, checkFiles, providers, WebError} from './driver.mjs';
import {bindComposer} from './extension/composer.mjs';

const normalize = s => s.normalize('NFKC').replace(/[\s\u200b\ufeff]+/gu, '');
const fingerprint = s => createHash('sha256').update(s).digest('hex');
const cleanTitle = s => normalize(s).replace(/[？?。!！]+$/u, '');

export function threadURL(site, raw) {
  const url = new URL(raw);
  const path = url.pathname.replace(/\/$/,'');
  if (site==='gemini') {
    return url.origin==='https://gemini.google.com' && !url.username && !url.password &&
      /^\/(?:u\/\d+\/)?app\/[a-zA-Z0-9_-]{1,128}$/.test(path) ? url.origin+path : '';
  }
  const {home,prefix} = providers[site];
  if (url.origin !== home || url.username || url.password || !path.startsWith(prefix) ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(path.slice(prefix.length))) return '';
  return home + path;
}

export function threadId(site, raw) {
  return threadURL(site,raw).split('/').at(-1);
}

export function threadKey(site, raw) {
  const link = threadURL(site, raw);
  return link && fingerprint(link);
}

function fail(site, reason) {
  throw new WebError(providers[site].title + ' · ' + reason + '。未发送，也没有新建对话。');
}

async function matchOpening(page, site, opening) {
  const {home,prefix} = providers[site];
  const path = new URL(page.url()).pathname.replace(/\/$/,'');
  const check = await page.evaluateHandle(bindComposer,{home,prefix,path,site});
  try {
    const result = await check.evaluate((perform,args)=>perform(args),{op:'matchOpening',...opening});
    return result.status === 'matched' && threadURL(site,page.url()) === home + path;
  } finally {
    await check.dispose();
  }
}

function isHome(page, site) {
  if (page.isClosed()) return false;
  const {origin,pathname}=new URL(page.url());
  return origin === providers[site].home &&
    (pathname === '/' || (site === 'deepseek' && /^\/a\/chat\/?$/.test(pathname)));
}

async function locate(context, site, {topic,threads={},threadIds={},op,firstOnly}, opening) {
  const {home,prefix} = providers[site];
  const expected = threads[site];
  const pages = context.pages().filter(p => !p.isClosed() && p.url().startsWith(home + '/'));
  const chats = pages.filter(p => threadURL(site,p.url()));
  const candidates = chats.filter(p => !expected || threadKey(site,p.url()) === expected);
  // Only an explicit continue may reopen a closed page. Sync stays local
  // to the already open tabs, and the normal Q/A checks still follow.
  if (!candidates.length && op==='resume' && expected && threadIds[site] && context.sitePage) {
    const link=home+prefix+threadIds[site];
    if (threadKey(site,link)!==expected) fail(site,'原会话 ID 与记录不一致');
    const page=await context.sitePage(site,link);
    await page.waitForSelector();
    candidates.push(page);
  }
  if (firstOnly) {
    if (!candidates.length) fail(site,'请在已连接的 Chrome 窗口打开这次提问的原会话');
    if (candidates.length > 1) fail(site,expected ? '原会话重复打开，请只保留一个副本' :
      '有多个会话标签，请粘贴原会话链接后重新核对首轮');
    return candidates[0];
  }
  if (!candidates.length && op === 'resume' && (!chats.length || expected)) {
    candidates.push(await fromSidebar(pages,site,topic,expected));
  }
  // A single open tab can belong to a different run with the same first reply.
  if (candidates.length && opening) {
    const matches = [];
    for (const page of candidates) {
      if (await matchOpening(page,site,opening)) matches.push(page);
    }
    if (matches.length === 1) return matches[0];
    if (candidates.length === 1) fail(site,'原题、收尾约定或上一轮发言不匹配');
  }
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) fail(site,'有多个候选，请在专用窗口中只保留对应的原会话标签');
  fail(site,'请在专用窗口选中原会话，再点左侧历史核对');
}

// Round 1 was recovered before any relay attempt. Only an explicit resume may
// bind a blank recipient. Never edit another thread or clear a restored draft.
async function preparePeer(context, site, tabs) {
  const homes = context.pages().filter(p => isHome(p,site));
  if (homes.length > 1) fail(site,'有多个新会话标签，请只保留一个空白新会话');
  const page = homes[0] || await (context.sitePage ? context.sitePage(site) : context.newPage());
  const tab = new ChatTab(page,site,{existing:!!homes.length});
  tabs.set(site,tab);
  if (homes.length) return tab.attachExisting({blank:true});
  const status = await tab.open();
  if (status.status !== 'ready') throw new WebError(providers[site].title+' · '+status.message+'。未发送。');
  if (tab.count !== 0) tab.fail('occupied');
}

async function fromSidebar(pages, site, topic, expected) {
  const {home,prefix} = providers[site];
  // A known conversation can be selected from the sidebar of an idle home
  // tab. Never navigate away from someone's open thread or nonempty editor.
  const homes = pages.filter(p => isHome(p,site));
  if (homes.length !== 1) fail(site,'请在专用窗口中选中当时的原会话，再点「继续对话」');
  const page = homes[0];
  const links = page.sidebar ? await page.sidebar(site) : await page.evaluate(({home,prefix}) => {
    const links = document.querySelectorAll('a[href]');
    return [...links].filter(a => a.origin === home && a.pathname.startsWith(prefix) &&
      !a.closest('main,.ds-message,.markdown,[data-message-author-role]'))
      .map(a => [a.href, a.innerText.trim()]);
  },{home,prefix});
  const matches = new Set(links.filter(([href,title]) => threadURL(site,href) &&
    (expected ? threadKey(site,href) === expected : cleanTitle(title) === cleanTitle(topic)))
    .map(([href]) => threadURL(site,href)));
  if (matches.size !== 1) fail(site,'请在专用窗口中选中当时的原会话，再点「继续对话」');
  const [target] = matches;
  const landing = new ChatTab(page,site,{existing:true});
  // A URL label is a navigation hint only. Recheck the actual turns below.
  const check = await page.evaluateHandle(bindComposer,{home,prefix,path:'/',site});
  landing.adapter = check;
  const ok = await landing.evaluate({op:'probe'});
  await check.dispose();
  if (ok.status !== 'ready') landing.fail(ok.status, ok.kind);
  const result = await page.goto(target,{waitUntil:'domcontentloaded',timeout:25000});
  if (!result?.ok() || threadURL(site,page.url()) !== target) fail(site,'无法打开原会话');
  await page.waitForSelector(site === 'deepseek' ? '.ds-markdown' :
    '.markdown,[data-markdown-text-style="assistant-message"]',{timeout:12000});
  return page;
}

function publicPart(text) {
  return text.replace(/\n〔(?:建议结束|轮末记忆)-[A-Za-z0-9]+〕\s*[\s\S]*$/u,'').trim();
}

const side = site => site === 'deepseek' ? 'D' : 'G';

function ruleToken(site, pairs) {
  const rules = pairs.findLast((pair,i)=>!i || pair.prompt.startsWith('【恢复对话】'));
  const header = rules.prompt.split('【对方发言】')[0];
  const start = header.lastIndexOf('【本次对话约定】');
  if (start < 0) return '';
  const marker = header.slice(start).match(/〔建议结束-([DG])([A-F0-9]{4})〕/);
  return marker?.[1] === side(site) ? marker[2] : '';
}

// Only the exact next recipient in a pinned pair may keep a single, explicitly
// unsent BFFD sticker. Rebuild the old prompt without reading any draft text.
function stagedDraft(cmd, sender, pairs) {
  const {file,parts}=cmd.stagedSticker;
  const count=cmd.turns.length;
  if (!Array.isArray(parts) || !parts.length || parts.length>3 || !parts.every(s=>typeof s==='string') ||
      file?.type!=='image/png' || file.name!=='bffd-'+sender+'-'+count+'.png') return;
  checkFiles([file],1,1);
  const token=ruleToken(sender,pairs);
  if (parts.length>1 && !token) return;
  const text=parts.join(token);
  const reply=cmd.turns.at(-1);
  if (text!==reply && !text.endsWith('【对方发言】\n'+reply)) return;
  return {file,text,reply,count:2*Math.floor(count/2)};
}

// A recovered message can be the second vote. Keep only the vote, never
// export the private notes or the token. Match the latest rules for this side.
function recoveredVote(site, pairs, extra) {
  const token = ruleToken(site, pairs);
  if (!token) return false;
  const footer = pairs.at(-1).answer.slice(extra.length).trim();
  const [marker,...notes] = footer.split('\n');
  if (marker.trim() !== '〔建议结束-' + side(site) + token + '〕') return false;
  return notes.every(line => !line.trim() ||
    /^(?:(?:[-*•]|\d{1,2}[.、)）])\s*)?(?:角色|设定|风格|事件)\s*[|｜丨][^|｜丨]+[|｜丨].+$/.test(line.trim()));
}

// Only the wrappers written by BFFD may surround the expected text. A
// different prompt can end with the same words (e.g. 不同意 vs 同意).
function matchesPrompt(cmd,pair,index) {
  return matchesText(cmd,pair.prompt,index) || !!pair.echo && matchesText(cmd,pair.echo,index);
}

function matchesText({topic,turns,pendingPrompt}, text, index) {
  const prompt = normalize(text);
  if (index===turns.length && pendingPrompt && fingerprint(prompt)!==pendingPrompt) return false;
  const expected = normalize(index ? turns[index-1] : topic);
  if (prompt === expected) return true;
  const rules = '【本次对话约定】';
  if (index) {
    const suffix = '【对方发言】' + expected;
    if (!prompt.endsWith(suffix)) return false;
    const header = prompt.slice(0, -suffix.length);
    const reminder = '【对方建议收尾】';
    const resume = header.startsWith('【恢复对话】');
    const start = header.indexOf('【本轮主题】');
    if (start < 0) return resume || header.startsWith(rules) || header.startsWith(reminder);
    if (start && !resume) return false;
    const context = header.slice(start);
    const title = '【本轮主题】' + normalize(topic);
    return context === title || context.startsWith(title + rules) || context.startsWith(title + reminder);
  }
  if (prompt === '【原题】' + expected || prompt.startsWith(expected + rules)) return true;
  const seed = '【本轮主题】' + expected + normalize('请基于以上记忆，接着这个主题聊。');
  return prompt.endsWith(seed) || prompt.includes(seed + rules);
}

function matchesAnswer(cmd,pair,index) {
  // Only the source reply contains the visual direction. The next prompt
  // must still match the public text exactly, without this suffix.
  const expected=normalize(cmd.turns[index]+(cmd.scenes?.[index] || ''));
  return [pair.answer,pair.legacyAnswer].some(text=>text && normalize(publicPart(text))===expected);
}

function matchesSaved(cmd, pair, index) {
  return matchesPrompt(cmd,pair,index) && matchesAnswer(cmd,pair,index);
}

// With a virtual list, a new pair can replace an old one without changing
// the DOM row count. Only two pinned threads can prove a missing prefix.
// The first visible pair must match one unique, already saved Q/A position.
function historyOffsets(cmd, snapshots, other) {
  const {starter,topic,turns,threads={}} = cmd;
  const offsets = {deepseek:0,chatgpt:0};
  if (cmd.firstOnly || cmd.pendingPrompt || cmd.stagedSticker || !threads[starter] || !threads[other])
    return offsets;
  for (const site of [starter,other]) {
    const first = snapshots[site][0];
    const matches = [];
    for (let i=site===starter ? 0 : 1; i<turns.length; i+=2) {
      if (matchesSaved(cmd,first,i)) matches.push(Math.floor(i/2));
    }
    if (matches.length === 1) offsets[site] = matches[0];
  }
  // Every omitted public answer must be checked below as the other site's
  // full input. Never skip a gap in the middle, or trust two partial lists.
  if (offsets[starter] && offsets[other]) fail(starter,'两边都缺少前文，请向上滚动加载原会话');
  if (offsets[starter]) {
    const opening = snapshots[other][0];
    const start=normalize('【本轮主题】'+topic+'【本次对话约定】');
    if (![opening.prompt,opening.echo].some(text=>text && normalize(text).startsWith(start)))
      fail(other,'原题和开场约定未能核对，请加载原会话前文');
  }
  return offsets;
}

// The run counter already identifies the two possible positions of the
// recipient. Never derive the round number from the size of a virtual list.
function checkLatest(cmd, snapshots, sender, recipient) {
  const {turns,pendingPrompt,awaitingReply}=cmd;
  const n=turns.length;
  const [source]=snapshots[sender], [target]=snapshots[recipient];
  if (!matchesSaved(cmd,source,n-1)) fail(sender,'最新问答与本地末轮不匹配');
  const previous=matchesSaved(cmd,target,n-2);
  if (matchesPrompt(cmd,target,n)) {
    if (previous) fail(recipient,'末轮与上一条问答相同，无法确认是否有新回答');
    return target;
  }
  if (!previous) fail(recipient,'最新提问或回答与本轮不匹配');
  if (awaitingReply || pendingPrompt) fail(recipient,'本轮已提交或提交结果待确认，仍只看到上一条回答，请核对原页底部');
}

function checkHistory(cmd, snapshots, other) {
  const {starter,turns}=cmd;
  const offsets = historyOffsets(cmd,snapshots,other);
  const count = Object.keys(snapshots).reduce((n,site)=>n+offsets[site]+snapshots[site].length,0);
  if (cmd.firstOnly===true && count !== 1) fail(starter,'首轮核对要求原会话只有一条提问和一条完整回复');
  if (count < turns.length || count > turns.length+1) throw new WebError('官网进度与本地记录不符。未发送。');
  for (let i=0; i<count; i++) {
    const site = i%2 ? other : starter;
    const index = Math.floor(i/2)-offsets[site];
    if (index < 0) {
      // The following iteration verifies the forwarded text against turns[i].
      if (i>=turns.length || i+1>=count) fail(site,'缺失的前文无法由另一方核对');
      continue;
    }
    const pair = snapshots[site][index];
    if (!pair) fail(site,'官网轮次不匹配');
    if (!matchesPrompt(cmd,pair,i)) fail(site,'原题或上一轮发言不匹配，请选中对应的原会话');
    if (i===turns.length) return pair;
    if (!matchesAnswer(cmd,pair,i)) fail(site,'官网回复与本地记录不符');
  }
}

// This function receives only public local messages. The website's prompts,
// memory and unrelated turns never leave the worker or enter logs.
export async function resumeExisting(context, cmd) {
  const tabs = new Map();
  let keep = false;
  try {
    const result = await verifyPair(context, cmd, tabs);
    keep = cmd.op !== 'sync';
    const {extra,threads,threadIds,suggestsEnd} = result;
    return keep ? result : {extra,threads,threadIds,suggestsEnd};
  } finally {
    if (!keep) {
      for (const tab of tabs.values()) await tab.adapter?.dispose().catch(()=>{});
    }
  }
}

async function verifyPair(context, cmd, tabs) {
  const {topic,starter,turns,threads={}} = cmd;
  const sites = Object.keys(providers);
  const firstOnly = cmd.firstOnly === true;
  if (!sites.includes(starter) || !Array.isArray(turns) || (!turns.length && !firstOnly) ||
      ![topic,...turns].every(s=>typeof s === 'string' && normalize(s))) throw new WebError('恢复记录无效');
  const snapshots = {};
  const keys = {};
  const other = sites.find(s=>s!==starter);
  if (firstOnly && (turns.length > 1 || threads[other] || (turns.length && !threads[starter]) ||
      (!turns.length && cmd.op !== 'sync'))) throw new WebError('请先核对首轮，确认后再继续对话');
  const recipient = turns.length%2 ? other : starter;
  const sender = recipient===starter ? other : starter;
  const pinned = !firstOnly && turns.length>=2 && sites.every(site=>/^[0-9a-f]{64}$/.test(threads[site]));
  const staged = pinned && cmd.stagedSticker;
  const latest = pinned && !staged && cmd.latest===true;
  if (cmd.latest && !latest && !staged) throw new WebError('核对最新回答需要两个已绑定的原会话。未发送。');
  // Read the previous speaker first so the original agreement is available.
  const checking = firstOnly ? [starter] : staged ? [sender,recipient] : [starter,other];
  let opening;
  for (const site of checking) {
    const page = await locate(context,site,cmd,opening);
    const tab = new ChatTab(page,site,{existing:true});
    tabs.set(site,tab);
    keys[site] = threadKey(site,page.url());
    if (!keys[site] || (threads[site] && keys[site] !== threads[site])) fail(site,'原会话地址不符');
    const draft=staged && site===recipient && snapshots[sender].length===Math.ceil(turns.length/2)
      ? stagedDraft(cmd,sender,snapshots[sender]) : undefined;
    // Only the already identified DeepSeek document may reveal missing history.
    const minRows = !latest && site === 'deepseek' && threads[site]
      ? 2 * Math.floor((turns.length + Number(site === starter)) / 2) : 0;
    snapshots[site] = await tab.attachExisting({draft,minRows,latest});
    // Round 2 may already be on the site when the reader fails. Only an
    // identified first thread with the exact public turn can identify its peer.
    if (!firstOnly && !cmd.pendingPrompt && site === starter && threads[starter] &&
        !threads[other] && turns.length === 1 && snapshots[starter].length === 1) {
      if (!matchesSaved(cmd,snapshots[starter][0],0)) fail(site,'原题或官网回复与本地记录不符');
      const token = ruleToken(starter,snapshots[starter]);
      if (token) opening = {topic,reply:turns[0],marker:'〔建议结束-' + side(other) + token + '〕'};
    }
  }
  const pair = latest ? checkLatest(cmd,snapshots,sender,recipient) : checkHistory(cmd,snapshots,other);
  const extra = pair ? publicPart(pair.answer) : '';
  if (pair && (!extra || /〔(?:轮末记忆|建议结束)-|(?:角色|设定|事件|风格)\s*[|｜丨].+[|｜丨]/.test(extra)))
    fail(recipient,'最后一条回复含无法分离的记忆或控制标记');
  const suggestsEnd = !!pair && recoveredVote(recipient,snapshots[recipient],extra);
  await wait(800);
  for (const [site,tab] of tabs) {
    const second = await tab.evaluate({op:'history'});
    if (second.status !== 'history' || JSON.stringify(second.turns) !== JSON.stringify(snapshots[site]) ||
        threadKey(site,tab.page.url()) !== keys[site]) fail(site,'核对期间页面或消息发生变化');
  }
  const threadIds=Object.fromEntries([...tabs].map(([site,tab])=>[site,threadId(site,tab.page.url())]));
  if (firstOnly && cmd.op === 'resume') await preparePeer(context,other,tabs);
  return {tabs,extra,suggestsEnd,threads:keys,threadIds,next:pair ? sender : recipient};
}
