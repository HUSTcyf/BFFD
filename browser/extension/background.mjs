import {bindComposer} from './composer.mjs';
import {bindGemini} from './gemini.mjs';
import {installUploads} from './uploads.mjs';
import {installRenderer} from './render.mjs';

// The local process can request fixed operations, never arbitrary script or a URL outside these sites.
const sites = {
  deepseek: ['https://chat.deepseek.com', '/a/chat/s/'],
  chatgpt: ['https://chatgpt.com', '/c/'],
  gemini: ['https://gemini.google.com', '/app/'],
};
const targets = Object.values(sites).map(([origin])=>origin+'/*');
const allowed = new Set(['probe','history','matchOpening','fill','fillFiles','verifyPngDraft','resumePngDraft',
  'canSend','submit','read','layout']);
let session;

function address(tab) {
  const url=tab.pendingUrl || tab.url;
  if (!url) return null;
  const {origin,pathname,username,password} = new URL(url);
  if (username || password || !targets.includes(origin+'/*')) return null;
  return {id:tab.id, url:origin+pathname};
}

function target(site, path) {
  if (!Object.hasOwn(sites,site) || typeof path !== 'string') throw Error();
  const [home, prefix] = sites[site];
  if (site === 'gemini' ? !/^\/(?:u\/\d+\/)?app(?:\/[A-Za-z0-9_-]{1,128})?$/.test(path) : path !== '/' &&
      !(path.startsWith(prefix) && /^[a-zA-Z0-9_-]{1,128}$/.test(path.slice(prefix.length)))) throw Error();
  return home+path;
}

// Recheck the same document and editor immediately before leaving a conversation.
// No draft text, attachment names or message contents cross this boundary.
async function idle(tab,site) {
  const [home,prefix]=sites[site];
  if (tab.incognito || tab.discarded || tab.pendingUrl || tab.status!=='complete' || tab.audible) return false;
  let path=new URL(tab.url).pathname.replace(/\/$/,'') || '/';
  if (site==='deepseek' && path==='/a/chat') path='/';
  target(site,path);
  const run=async (func,args=[],doc)=>{
    const [result]=await chrome.scripting.executeScript({
      target:doc ? {tabId:tab.id,documentIds:[doc]} : {tabId:tab.id,frameIds:[0]},
      world:'ISOLATED',injectImmediately:true,func,args});
    if (!result?.documentId || result.frameId!==0) throw Error();
    return result;
  };
  const {documentId}=await run(installUploads);
  const check=await run(site==='gemini' ? bindGemini : bindComposer,
    [{site,home,path,prefix,leaving:true}],documentId);
  const latest=await chrome.tabs.get(tab.id);
  return check.result===true && latest.windowId===tab.windowId && latest.url===tab.url &&
    !latest.pendingUrl && latest.status==='complete' && latest.active===tab.active &&
    latest.pinned===tab.pinned && latest.lastAccessed===tab.lastAccessed;
}

async function providerTabs(windowId,site) {
  return chrome.tabs.query({windowId,url:sites[site][0]+'/*'});
}

// Explicit local maintenance request only. Never prune as part of a normal run.
async function tidy(windowId) {
  const counts={};
  for (const site of Object.keys(sites)) {
    const tabs=await providerTabs(windowId,site);
    tabs.sort((a,b)=>Number(b.active)-Number(a.active) || b.lastAccessed-a.lastAccessed);
    let closed=0;
    for (const tab of tabs.slice(1)) {
      if (tab.pinned || tab.active || tab.groupId>=0 || !await idle(tab,site).catch(()=>false)) continue;
      const keeper=await chrome.tabs.get(tabs[0].id).catch(()=>null);
      if (keeper?.windowId!==windowId || !address(keeper)?.url.startsWith(sites[site][0]+'/')) break;
      await chrome.tabs.remove(tab.id);
      closed++;
    }
    counts[site]={before:tabs.length,closed,after:(await providerTabs(windowId,site)).length};
  }
  return counts;
}

// One temporary emulation per relay. Never attach to manual login or
// accept arbitrary debugging commands, script sources or external URLs.
async function releaseFocus(channel) {
  const lease=channel?.focus;
  if (!lease) return;
  channel.focus=null;
  await chrome.debugger.detach({tabId:lease.id}).catch(()=>{});
}

async function emulateFocus(channel,tab,site) {
  if (channel.focus?.id===tab.id) return true;
  await releaseFocus(channel);
  if (!chrome.debugger || channel.cancelled || tab.discarded || tab.pendingUrl ||
      !tab.active || tab.windowId!==channel.windowId || tab.incognito ||
      !address(tab)?.url.startsWith(sites[site][0]+'/')) return false;
  const target={tabId:tab.id};
  try {
    await chrome.debugger.attach(target,'1.3');
    channel.focus={id:tab.id,site};
    const now=await chrome.tabs.get(tab.id);
    if (now.windowId!==channel.windowId || now.pendingUrl || !now.active ||
        !address(now)?.url.startsWith(sites[site][0]+'/')) throw Error();
    await chrome.debugger.sendCommand(target,'Emulation.setFocusEmulationEnabled',{enabled:true});
    return true;
  } catch {
    await releaseFocus(channel);
    return false;
  }
}
chrome.debugger?.onDetach.addListener(({tabId},reason)=>{
  if (session?.focus?.id!==tabId) return;
  session.focus=null;
  if (reason==='canceled_by_user') session.cancelled=true;
});
chrome.tabs.onUpdated.addListener((id,change,tab)=>{
  const focus=session?.focus;
  if (focus?.id===id && (tab.windowId!==session.windowId ||
      !address(tab)?.url.startsWith(sites[focus.site][0]+'/'))) void releaseFocus(session);
});
chrome.tabs.onDetached.addListener(id=>{
  if (session?.focus?.id===id) void releaseFocus(session);
});

async function operate(channel, request) {
  const {windowId} = channel;
  const {op,id,site,path,binding,doc,command} = request;
  if (op==='releaseFocus') {await releaseFocus(channel);return {};}
  if (op === 'list') {
    const tabs = await chrome.tabs.query({windowId,url:targets});
    return tabs.flatMap(tab=>{
      const item=address(tab);
      if (!item) return [];
      return [{...item,active:tab.active,frozen:tab.frozen??null,discarded:tab.discarded}];
    });
  }
  if (op==='tidy') return tidy(windowId);
  if (op==='ensure') {
    let url=target(site,path);
    const active=request.active===true;
    const tabs=await providerTabs(windowId,site);
    if (tabs.length>1) return {blocked:'multiple'};
    let tab=tabs[0];
    const select=active || (site==='gemini' && request.select===true);
    if (!tab) {
      tab=await chrome.tabs.create({windowId,url,active:select});
    } else {
      if (select && !tab.active && tab.frozen && !tab.discarded)
        tab=await chrome.tabs.update(tab.id,{active:true});
      if (!await idle(tab,site).catch(()=>false)) return {blocked:'occupied'};
      if (site==='gemini') {
        const account=new URL(tab.url).pathname.match(/^\/u\/\d+(?=\/app)/)?.[0];
        if (account && path.startsWith('/app')) url=sites[site][0]+account+path;
      }
      await chrome.tabs.update(tab.id,{url,...(select && {active:true})});
    }
    if (active) await chrome.windows.update(windowId,{focused:true}).catch(()=>{});
    return {id:tab.id,url};
  }
  if (!Number.isInteger(id) || !Object.hasOwn(sites,site)) throw Error();
  const tab = await chrome.tabs.get(id);
  if (tab.windowId !== windowId || tab.incognito) throw Error();
  const [home,prefix] = sites[site];
  const interactive=op==='document' && site==='gemini' && request.preview===true;
  if (op === 'document' && (tab.status === 'loading' && !interactive || tab.pendingUrl)) return {loading:true};
  if (tab.pendingUrl && (op !== 'focus' || doc)) throw Error();
  const current = address(tab);
  if (!current?.url.startsWith(home+'/')) {
    if (op === 'document') return {outside:true};
    throw Error();
  }
  const inject = async (func,args=[]) => {
    const [reply] = await chrome.scripting.executeScript({
      target:doc ? {tabId:id,documentIds:[doc]} : {tabId:id,frameIds:[0]},
      world:'ISOLATED', injectImmediately:true, func,args,
    });
    if (!reply || reply.frameId !== 0 || (doc && reply.documentId !== doc)) throw Error();
    return reply;
  };
  if (op==='archive' && doc && target(site,path)===current.url.replace(/\/$/,'') && path!=='/') {
    if (!command.move) await inject(installRenderer);
    const result=await inject(site==='gemini' ? bindGemini : bindComposer,[{site,home,prefix,path,archive:command}]);
    return result.result;
  }
  if (op==='stickerDraft' && site==='gemini' && doc && target(site,path)===current.url.replace(/\/$/,'')) {
    await inject(installUploads);
    return (await inject(bindGemini,[{home,path,cleanup:command}])).result;
  }
  if (op==='stickerResult' && site==='gemini' && doc && target(site,path)===current.url.replace(/\/$/,'')) {
    return (await inject(bindGemini,[{home,path,sticker:command}])).result;
  }
  if (op === 'focus') {
    // Login may not have a document yet. A turn always keeps its original
    // document ID, even after a same-URL reload of the tab.
    if (site==='gemini' && tab.frozen && !tab.active && !tab.discarded)
      await chrome.tabs.update(id,{active:true});
    if (doc) await inject(()=>true);
    if (!tab.active) await chrome.tabs.update(id,{active:true});
    // Selecting an automated turn must not bring the provider window over
    // the local console. Only a user-initiated login may focus the window.
    if (request.foreground === true) await chrome.windows.update(windowId,{focused:true}).catch(()=>{});
    const selected = await chrome.tabs.get(id);
    if (!selected.active || selected.windowId !== windowId || selected.incognito ||
        !address(selected)?.url.startsWith(home+'/')) throw Error();
    if (request.emulate===true && request.foreground!==true)
      return {emulated:await emulateFocus(channel,selected,site)};
    return {};
  }
  if (op === 'document') {
    const {documentId,result}=await inject(()=>({
      parsing:document.readyState==='loading',
      status:performance.getEntriesByType('navigation')[0]?.responseStatus || 0,
      challenge:/just a moment|请稍候|请稍等|security verification|验证您是真人|checking your browser/i.test(document.title)
        || !!document.querySelector('#challenge-running,#challenge-stage,#challenge-form'),
      path:location.pathname,
    }));
    if (interactive && result.parsing) return {loading:true};
    return {...result,doc:documentId,url:home+result.path,version:chrome.runtime.getManifest().version};
  }
  if (op === 'follow' && site !== 'gemini') {
    const url=target(site,path);
    if (path==='/' || ![home+'/',home+'/a/chat',home+'/a/chat/'].includes(current.url)) throw Error();
    await chrome.tabs.update(id,{url});
    return {};
  }
  if (op==='sidebar' && site==='gemini' && typeof request.topic==='string' && request.topic.length>=4) {
    return (await inject((origin,topic)=>[...document.querySelectorAll('a[href]')].filter(a=>
      a.origin===origin && /^\/(?:u\/\d+\/)?app\/[A-Za-z0-9_-]{1,128}$/.test(a.pathname) &&
      !a.closest('main,user-query,model-response') && a.innerText.includes(topic))
      .map(a=>a.origin+a.pathname),[home,request.topic])).result;
  }
  if (op === 'sidebar' && site !== 'gemini') {
    return (await inject((origin,start)=>[...document.querySelectorAll('a[href]')].filter(a=>
      a.origin===origin && a.pathname.startsWith(start) &&
      !a.closest('main,.ds-message,.markdown,[data-message-author-role]'))
      .map(a=>[a.origin+a.pathname,a.innerText.trim()]),[home,prefix])).result;
  }
  if (!doc || typeof binding !== 'string') throw Error();
  if (op === 'bind') {
    if (target(site,path) !== current.url.replace(/\/$/,'') &&
        !(path==='/' && (current.url===home+'/' || site==='deepseek' && /^\/a\/chat\/?$/.test(current.url.slice(home.length)))) &&
        !(site==='gemini' && /^\/(?:u\/\d+\/)?(?:app\/?)?$/.test(current.url.slice(home.length)))) throw Error();
    await inject(installUploads);
    await inject(installRenderer);
    const result = await inject(site==='gemini' ? bindGemini : bindComposer,[{site,home,prefix,path,binding}]);
    if (!result.result) throw Error();
    return {};
  }
  if (op === 'evaluate' && allowed.has(command?.op)) {
    const reading=site==='gemini' && command.op==='read';
    if (reading && tab.discarded) return {value:{status:'closed'}};
    // A frozen renderer cannot service an injection. Select only this tab
    // inside the paired window, then still require the original document ID.
    if (reading && tab.frozen && !tab.active)
      await chrome.tabs.update(id,{active:true});
    const result=(await inject(async (binding,command)=>{
      const state = globalThis.__bffd;
      if (!state || state.binding !== binding) return {value:{status:'closed'}};
      const value = await state.perform(command);
      if (state !== globalThis.__bffd) return {value:{status:'closed'}};
      return {value,path:location.pathname};
    },[binding,command])).result;
    if (reading) result.value.frozen=tab.frozen??null;
    return result;
  }
  if (op === 'dispose') {
    await inject(key=>{if(globalThis.__bffd?.binding===key)delete globalThis.__bffd;},[binding]);
    return {};
  }
  throw Error();
}

// One outstanding request per window. Losing any result ends this connection, including during a send.
async function exchange(channel, ready) {
  const {base,token,signal} = channel;
  const send = async (path,body) => {
    const res=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',
      'Authorization':'Bearer '+token},body:JSON.stringify(body),credentials:'omit',redirect:'error',cache:'no-store',signal});
    if (!res.ok) throw Error();
    return res.json();
  };
  let connected=false;
  try {
    const hello=await send('/connect',{version:1});
    if (hello.ok!==true) throw Error();
    connected=true;
    ready('connected');
    // Remove only the short-lived local handoff page, never a provider tab or the last tab.
    const tabs=await chrome.tabs.query({windowId:channel.windowId});
    if (tabs.length>1 && tabs.some(t=>t.id===channel.tab && t.url===base+'/bffd-connect')) {
      await chrome.tabs.remove(channel.tab).catch(()=>{});
    }
    let reply={};
    while (!signal.aborted) {
      const job=await send('/poll',reply);
      reply={};
      if (job.end) break;
      if (!job.seq) {
        // Only while the user has a live local session. A fetch by itself does not reset
        // Chrome's service worker idle timer. Verify the window without listing any tabs.
        const win=await chrome.windows.get(channel.windowId,{populate:false});
        if (win.incognito || win.type!=='normal') break;
        continue;
      }
      try {
        reply={seq:job.seq, result:await operate(channel,job.request)};
      } catch {
        reply={seq:job.seq, failed:true};
      }
    }
  } catch {
    if (!connected) ready('expired');
  } finally {
    await releaseFocus(channel);
    if (session===channel) session=null;
  }
}

chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if (sender.id!==chrome.runtime.id || sender.frameId!==0 || !sender.tab || sender.tab.incognito ||
      !/^http:\/\/127\.0\.0\.1:\d+\/bffd-connect(?:#[a-f0-9]{64})?$/.test(sender.url) ||
      !/^[a-f0-9]{64}$/.test(message?.token)) return;
  if (session) {reply('busy');return;}
  const controller=new AbortController();
  session={base:new URL(sender.url).origin,token:message.token,windowId:sender.tab.windowId,
    tab:sender.tab.id,controller,signal:controller.signal};
  exchange(session,reply);
  return true;
});

chrome.windows.onRemoved.addListener(id=>{
  if (session?.windowId===id) session.controller.abort();
});
