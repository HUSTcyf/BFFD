import {setTimeout as wait} from 'node:timers/promises';
import {providers, WebError} from './driver.mjs';
import {threadId, threadKey, threadURL} from './resume.mjs';

// An old run has a one-way digest. Only an exact URL match can recover its
// ID. In particular, two runs with identical topics remain independent.
async function locate(context,site,key,id) {
  const {home,prefix}=providers[site];
  if (id && threadKey(site,home+prefix+id)===key) return home+prefix+id;
  const pages=context.pages().filter(p=>p.site===site);
  for (const page of pages) if (threadKey(site,page.url())===key) return threadURL(site,page.url());
  for (const page of pages) {
    const links=await page.sidebar().catch(()=>[]);
    for (const [url] of links) if (threadKey(site,url)===key) return threadURL(site,url);
  }
}

// Legacy copies can differ in line breaks. Map UTF-16 offsets back onto
// the saved text only when every non-whitespace character still matches.
function align({body,layout,frames},text) {
  if (!body || body===text) return {layout,frames};
  const blank=/[\s\u200b\ufeff]/u;
  // Extra whitespace between adjacent spans belongs to neither one.
  // A shared boundary would turn e.g. "-4" into "-4  " and lose its link.
  const starts=[], ends=[0];
  let j=0;
  for (let i=0;i<body.length;i++) {
    if (!blank.test(body[i])) {
      while (j<text.length && blank.test(text[j])) j++;
      if (body[i]!==text[j]) return;
    }
    starts.push(j);
    if (!blank.test(body[i]) || (j<text.length && blank.test(text[j]))) j++;
    ends.push(j);
  }
  if (text.slice(j).replace(/[\s\u200b\ufeff]/gu,'')) return;
  function map(node) {
    if (node[0]==='text') {
      node[1]=starts[node[1]];
      node[2]=ends[node[2]];
      return node[1]<node[2];
    }
    if (node[0]!=='svg') node[2]=node[2].filter(map);
    return true;
  }
  for (const frame of frames) {
    frame.start=starts[frame.start];
    frame.end=ends[frame.end];
    map(frame.tree);
  }
  return {layout:layout.map(([tag,a,b,...rest])=>[tag,a===b ? ends[a] : starts[a],ends[b],
    ...(tag==='math' || tag==='math-block' ? [starts[rest[0]],ends[rest[1]]] : rest)]),frames};
}

async function inspect(context,site,link,read) {
  const path=new URL(link).pathname;
  const open=context.pages().find(p=>p.site===site && threadURL(site,p.url())===link);
  const {id}=open || await context.call({op:'create',site,path,active:false,archive:true});
  const call=(op,args)=>context.call({op,id,site,...args});
  let doc;
  try {
    const deadline=Date.now()+12000;
    let info=await call('document');
    while (info.loading && Date.now()<deadline) {
      await wait(240);
      info=await call('document');
    }
    doc=info.doc;
    if (!doc || info.challenge || info.status>=400 || threadURL(site,info.url)!==link) return;
    const result=await read(command=>call('archive',{path,doc,command}),
      ()=>call('focus',{doc,foreground:false}));
    const last=await call('document');
    if (last.doc===doc && threadURL(site,last.url)===link) return result;
  } finally {
    if (!open && doc) await call('release',{doc}).catch(()=>{});
  }
}

async function readTurns(scan,texts,select) {
  const found=new Map();
  const revealed=new Set();
  let top,selected=false;
  const start=Date.now();
  try {
    // Try what's mounted first, then walk the conversation's virtual list
    // from the bottom upwards. Never navigate or type into an existing tab.
    let steps=0;
    while (Date.now()-start<16000 && steps<40) {
      const sample=await scan({texts});
      if (sample.status==='loading') {
        if (!selected && select && Date.now()-start>=750) {
          await select();
          selected=true;
        }
        if (!steps && Date.now()-start>=6000) break;
        await wait(250);
        continue;
      }
      if (sample.status!=='archive') break;
      if (!steps && !sample.items.length && Date.now()-start<2200) {
        await wait(250);
        continue;
      }
      let reveal;
      for (const item of sample.items) {
        const value=align(item,texts[item.index]);
        if (!value) continue;
        const prev=found.get(item.index);
        if (!prev || value.frames.length>prev.frames.length ||
            (value.frames.length===prev.frames.length && value.layout.length>=prev.layout.length))
          found.set(item.index,value);
        if (!revealed.has(item.index) && value.layout.some(([tag,a])=>tag==='bar' &&
            !value.frames.some(f=>a>=f.start && a<=f.end))) reveal??=item.index;
      }
      // A virtualized widget can expose tracks before mounting its shell.
      // Retry once in view, only after matching the exact public answer.
      if (reveal!==undefined) {
        revealed.add(reveal);
        const pos=await scan({texts,reveal});
        if (pos.status==='moved') {
          top??=pos.before;
          await wait(450);
          continue;
        }
      }
      if (found.size===texts.length) break;
      const move=steps++ ? 'up' : 'bottom';
      const position=await scan({move});
      if (position.status!=='moved') break;
      top??=position.before;
      if (move==='up' && !position.changed) break;
      await wait(300);
    }
  } finally {
    if (top!==undefined) await scan({move:'restore',top}).catch(()=>{});
  }
  return [...found].map(([index,visual])=>({index,...visual}));
}

export async function verifyReview(context,link,review) {
  if (!link || !review.topic || !review.review || threadURL('gemini',link)!==link) return;
  // Match the JSON field in the submitted prompt, including its boundaries
  // and escaping. A short topic can also appear inside a different dialogue.
  const expected={topic:'"主题": '+JSON.stringify(review.topic),review:review.review};
  const status=await inspect(context,'gemini',link,async (scan,select)=>{
    for (let i=0;i<35;i++) {
      const {status}=await scan(expected);
      if (status!=='loading' && !(status==='different' && i<2)) return status;
      if (i===5) await select();
      await wait(300);
    }
  });
  if (status==='matched') return threadId('gemini',link);
}

async function reviewId(context,review) {
  const pages=context.pages().filter(p=>p.site==='gemini');
  const candidates=new Set(pages.map(p=>threadURL('gemini',p.url())).filter(Boolean));
  for (const p of pages) {
    const links=await p.call('sidebar',{topic:review.topic}).catch(()=>[]);
    for (const url of links) if (threadURL('gemini',url)) candidates.add(threadURL('gemini',url));
    if (links.length) break;
  }
  const matches=new Set(),deadline=Date.now()+26000;
  for (const link of candidates) {
    if (Date.now()>deadline || matches.size>1) return;
    const id=await verifyReview(context,link,review).catch(()=>null);
    if (id) matches.add(id);
  }
  if (matches.size===1) return [...matches][0];
}

export async function archive(context,{threads,threadIds={},texts,review}) {
  const ids={}, displays={};
  let version;
  for (const page of context.pages()) {
    version=(await page.document().catch(()=>null))?.version;
    if (version) break;
  }
  if (!version && !Object.keys(threadIds).length) throw new WebError('请先在专用窗口打开官网原会话。');
  const supported=!version || version.localeCompare('1.1.16','en',{numeric:true})>=0;
  for (const site of Object.keys(providers)) {
    if (!threads[site]) continue;
    const link=await locate(context,site,threads[site],threadIds[site]);
    if (!link) continue;
    ids[site]=threadId(site,link);
    if (supported && texts[site]?.length) {
      const items=await inspect(context,site,link,(scan,select)=>
        readTurns(scan,texts[site],site==='deepseek' ? select : undefined)).catch(()=>null);
      if (items) displays[site]=items;
    }
  }
  if (supported && review && !threadIds.gemini) {
    const id=await reviewId(context,review);
    if (id) ids.gemini=id;
  }
  return {threadIds:ids,displays,supported};
}
