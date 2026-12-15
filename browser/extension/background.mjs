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
  'canSend','submit','clearHome','read','layout']);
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

async function operate(channel, request) {
  const {windowId} = channel;
  const {op,id,site,path,binding,doc,command} = request;
  if (op === 'list') {
    const tabs = await chrome.tabs.query({windowId,url:targets});
    return tabs.map(address).filter(Boolean);
  }
  if (op === 'create') {
    const url = target(site,path);
    const active=request.active===true;
    const tab = await chrome.tabs.create({windowId,url,active});
    if (request.archive===true && !active && !tab.active && path!=='/' && !path.endsWith('/app'))
      channel.temporary.set(tab.id,{url,access:tab.lastAccessed});
    if (active) await chrome.windows.update(windowId,{focused:true}).catch(()=>{});
    return {id:tab.id,url};
  }
  if (!Number.isInteger(id) || !Object.hasOwn(sites,site)) throw Error();
  const tab = await chrome.tabs.get(id);
  if (tab.windowId !== windowId || tab.incognito) throw Error();
  const [home,prefix] = sites[site];
  if (op === 'document' && (tab.status === 'loading' || tab.pendingUrl)) return {loading:true};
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
  if (op==='release') {
    // Only tabs created in the background by this lookup. Keep every
    // pre-existing tab and any tab the user has visited or changed.
    const saved=channel.temporary.get(id);
    channel.temporary.delete(id);
    if (!saved || !doc || saved.url!==current.url || tab.active || tab.pinned) return {};
    const idle=await inject(()=>![...document.querySelectorAll('textarea,[contenteditable=true],input[type=file]')]
      .some(el=>el.files?.length || (el.value || el.textContent || '').trim() || el.querySelector('img,video,audio')));
    const latest=await chrome.tabs.get(id);
    if (idle.result && !latest.active && !latest.pinned && !latest.pendingUrl && latest.windowId===windowId &&
        latest.lastAccessed===saved.access && latest.url===saved.url) await chrome.tabs.remove(id);
    return {};
  }
  if (op==='archive' && doc && target(site,path)===current.url.replace(/\/$/,'') && path!=='/') {
    if (!command.move) await inject(installRenderer);
    const result=await inject(site==='gemini' ? bindGemini : bindComposer,[{site,home,prefix,path,archive:command}]);
    return result.result;
  }
  if (op === 'focus') {
    // Login may not have a document yet. A turn always keeps its original
    // document ID, even after a same-URL reload of the tab.
    if (doc) await inject(()=>true);
    if (!tab.active) await chrome.tabs.update(id,{active:true});
    // Selecting an automated turn must not bring the provider window over
    // the local console. Only a user-initiated login may focus the window.
    if (request.foreground === true) await chrome.windows.update(windowId,{focused:true}).catch(()=>{});
    const selected = await chrome.tabs.get(id);
    if (!selected.active || selected.windowId !== windowId || selected.incognito ||
        !address(selected)?.url.startsWith(home+'/')) throw Error();
    return {};
  }
  if (op === 'document') {
    const {documentId,result}=await inject(()=>({
      status:performance.getEntriesByType('navigation')[0]?.responseStatus || 0,
      challenge:/just a moment|请稍候|请稍等|security verification|验证您是真人|checking your browser/i.test(document.title)
        || !!document.querySelector('#challenge-running,#challenge-stage,#challenge-form'),
      path:location.pathname,
    }));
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
    return (await inject(async (binding,command)=>{
      const state = globalThis.__bffd;
      if (!state || state.binding !== binding) return {value:{status:'closed'}};
      const value = await state.perform(command);
      if (state !== globalThis.__bffd) return {value:{status:'closed'}};
      return {value,path:location.pathname};
    },[binding,command])).result;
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
    if (session===channel) session=null;
  }
}

chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if (sender.id!==chrome.runtime.id || sender.frameId!==0 || !sender.tab || sender.tab.incognito ||
      !/^http:\/\/127\.0\.0\.1:\d+\/bffd-connect(?:#[a-f0-9]{64})?$/.test(sender.url) ||
      !/^[a-f0-9]{64}$/.test(message?.token)) return;
  if (session) {reply('busy');return;}
  const controller=new AbortController();
  session={base:new URL(sender.url).origin,token:message.token,windowId:sender.tab.windowId,temporary:new Map(),
    tab:sender.tab.id,controller,signal:controller.signal};
  exchange(session,reply);
  return true;
});

chrome.windows.onRemoved.addListener(id=>{
  if (session?.windowId===id) session.controller.abort();
});
