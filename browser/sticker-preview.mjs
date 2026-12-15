import {setTimeout as wait} from 'node:timers/promises';
import {ChatTab,WebError,checkFiles} from './driver.mjs';
import {threadId} from './resume.mjs';

// Local comparison only. No website navigation or submit, and no draft text
// returned from the extension. Recheck the same document before removal.
export async function clearStickerDraft(page,doc,text,file,report) {
  if (!doc || !file || !text.startsWith('请直接生成一张正方形的无字聊天梗图，只输出这一张图。')) return;
  const info=await page.document();
  if (info.doc!==doc || info.challenge || info.status>=400) return;
  const path=new URL(page.url()).pathname.replace(/\/$/,'');
  if (!/^\/(?:u\/\d+\/)?app$/.test(path)) return;
  const probe=clear=>page.call('stickerDraft',{doc,path,command:{text,file,clear,until:Date.now()+5000}});
  const state=await probe(false);
  if (state.status!=='verified') {
    report({stage:'preserved'});
    return;
  }
  await wait(750);
  const result=await probe(true);
  report({stage:result.status==='removed' ? 'removed' : 'preserved'});
}

export async function generateSticker(context,cmd,notify) {
  const {text,tabId,attachments,timeout}=cmd;
  if (!Number.isFinite(timeout) || timeout<30 || timeout>900 || tabId!==undefined)
    throw new WebError('生图等待时间无效');
  if (typeof text!=='string' || !text.trim() || text.length>1500)
    throw new WebError('缺少有效的生图描述');
  let page,tab;
  const report=progress=>notify({progress:{...progress,tabId:page.id}});
  checkFiles(attachments,1,3);
  if (attachments.length!==1 || attachments[0].type!=='image/png')
    throw new WebError('生图需要一张角色 PNG');
  page=await context.ensurePage('gemini','/app');
  page.preview=true;
  report({stage:'opening'});
  await page.bringToFront();
  const loadEnd=Date.now()+35000;
  while ((await page.document()).loading && Date.now()<loadEnd) await wait(750);
  tab=new ChatTab(page,'gemini');
  const site=await tab.open();
  if (site.status!=='ready') throw new WebError('Gemini · '+site.message+'。未发送。');
  const probe=await tab.evaluate({op:'probe',sticker:true});
  if (probe.status!=='preview') throw new WebError('请重新加载 BFFD 1.1.27 或更新版本。未发送。');
  report({stage:'ready',route:probe.route});
  try {
    await tab.send(text,attachments,()=>report({stage:'submitting'}));
  } catch (err) {
    if (tab.phase!=='submitted') {
      const check=await tab.evaluate({op:'probe',sticker:true});
      if (check.counts) report({stage:'check',counts:check.counts});
    }
    await clearStickerDraft(page,page.doc,text,attachments[0],report).catch(()=>report({stage:'preserved'}));
    throw err;
  }
  report({stage:'sent',emulated:page.emulated});
  // The live run has one reply budget including the wait for a thread URL.
  const end=Date.now()+timeout*1000;
  let last,ready,pinned,noImageSince,doc=page.doc;
  let nextReport=0;
  const update=stage=>{
    if (stage!==last || Date.now()>=nextReport) {
      report({stage});
      nextReport=Date.now()+15000;
    }
    last=stage;
  };
  while (Date.now()<end) {
    const info=await page.document();
    if (info.loading) {update('loading');await wait(500);continue;}
    if (!info.doc || info.challenge || info.status>=400 || doc && doc!==info.doc)
      throw new WebError('Gemini 生图页已变化，请保留原页。未重发。');
    doc=info.doc;
    const id=threadId('gemini',page.url());
    if (pinned && pinned!==id) throw new WebError('生图会话发生变化，已停止');
    pinned=id;
    const path=new URL(page.url()).pathname.replace(/\/$/,'');
    // Gemini may still be on /app. Only the original submitted adapter can
    // read there, using its bound document and exact prompt, never a new page.
    const read=options=>id ? page.call('stickerResult',{doc,path,command:{text,...options}})
      : tab.evaluate({op:'read',image:options});
    const sample=await read({});
    const state=sample.reason || sample.status;
    update(!id && state==='prompt' ? 'thread' : state);
    if (state==='noImage') {
      noImageSince??=Date.now();
      if (Date.now()-noImageSince>8000) throw new WebError('Gemini 回复已结束，未找到生成图。');
    } else noImageSince=undefined;
    if (sample.status==='ready') {
      const {width,height}=sample;
      if (ready?.width===width && ready.height===height) {
        const result=await read({capture:true,width,height});
        if (result.status==='image') return result;
        if (result.status!=='waiting') throw new WebError('图片不可直接读回，请保留 Gemini 生图页。未重发。');
      }
      ready=sample;
    } else {
      ready=null;
      if (!['busy','waiting','appChoice'].includes(sample.status))
        throw new WebError('Gemini 生图停止，状态 '+sample.status+'。请保留原页。未重发。');
    }
    await wait(1100);
  }
  if (!pinned)
    await clearStickerDraft(page,doc,text,attachments[0],report).catch(()=>report({stage:'preserved'}));
  throw new WebError('Gemini 生图等待超时。未重发。');
}
