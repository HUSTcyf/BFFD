// Chrome for Testing only. No personal profile, login data or live provider requests.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {spawn,execFileSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {createHash} from 'node:crypto';
import {chromium} from 'playwright-core';
import {offline,catHome,fakeGemini} from './offline.mjs';
import {installChatGptPickers,installMockUploads,mockGeminiArt,mountDeepSeekDraft} from './upload-fixture.mjs';

const executablePath = process.env.BFFD_EXTENSION_CHROME;
const dir = fileURLToPath(new URL('../extension', import.meta.url));
const home = 'https://chatgpt.com/';

async function connectedWindow(t) {
  const ctx = await chromium.launchPersistentContext('', {executablePath, headless:true, chromiumSandbox:true,
    args:['--proxy-server=http://127.0.0.1:1','--disable-extensions-except='+dir, '--load-extension='+dir, '--disable-background-mode']});
  t.after(()=>ctx.close());
  await offline(ctx);
  // Allow only the loopback connector. All other requests still hit the mock above.
  await ctx.setOffline(false);
  await ctx.route(/^http:\/\/127\.0\.0\.1:\d+\/(?:bffd-connect|connect|poll)/, r=>r.continue());
  const tab = ctx.pages()[0] || await ctx.newPage();
  await tab.goto(home);
  await (await ctx.newPage()).goto('https://chat.deepseek.com/');
  await tab.evaluate(()=>window.keepMe=true);
  const proc=spawn(process.execPath,[fileURLToPath(new URL('../relay.mjs',import.meta.url))],
    {stdio:['pipe','pipe','inherit']});
  t.after(()=>proc.kill());
  const lines=createInterface({input:proc.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  const next=async()=>{
    const line=await lines.next();
    assert.equal(line.done,false,'驱动应保持连接');
    return JSON.parse(line.value);
  };
  async function cmd(op,args={},expectOk=true,events=[]) {
    proc.stdin.write(JSON.stringify({op,...args})+'\n');
    let result=await next();
    if (result.connect) {
      assert.match(result.connect,/^http:\/\/127\.0\.0\.1:\d+\/bffd-connect#/);
      const page=await ctx.newPage();
      await page.goto(result.connect).catch(e=>{ if(!page.isClosed())throw e; });
      result=await next();
    }
    while(result.progress) {
      events.push(result.progress);
      result=await next();
    }
    assert.equal(result.ok,expectOk,[result.error || op,...events.map(e=>e.stage)].join(' '));
    return result;
  }
  const sites=(await cmd('open')).sites;
  assert.deepEqual([sites.deepseek.status,sites.chatgpt.status],['ready','ready']);
  assert.equal(await tab.evaluate(()=>window.keepMe),true);
  const whale=ctx.pages().find(p=>p.url().startsWith('https://chat.deepseek.com/'));
  const worker=ctx.serviceWorkers().find(sw=>sw.url().startsWith('chrome-extension://'));
  const active=()=>worker.evaluate(async ()=>{
    const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
    return tab?.url && new URL(tab.url).hostname;
  });
  return {ctx,tab,whale,proc,cmd,active,worker};
}

test('真实扩展 · 自动轮次只切内部标签，最小化时能读到新问答，读不到也不弹出窗口或重发', {
  skip:!executablePath,timeout:30000,
},async t=>{
  const {tab,whale,worker,cmd,active}=await connectedWindow(t);
  const changeWindow=state=>worker.evaluate(async state=>{
    const {id}=await chrome.windows.getLastFocused();
    if (state) await chrome.windows.update(id,{state});
    return (await chrome.windows.get(id)).state;
  },state);
  const site='chatgpt';
  const first='后台能直接读到', second='页面尚未渲染';
  await worker.evaluate(()=>{
    const update=chrome.windows.update.bind(chrome.windows);
    globalThis.focusAttempts=0;
    globalThis.focusReleases=0;
    const release=chrome.debugger.detach.bind(chrome.debugger);
    chrome.debugger.detach=(...args)=>{globalThis.focusReleases++;return release(...args);};
    chrome.windows.update=(id,options,...args)=>{
      if (options.focused || options.state==='normal') globalThis.focusAttempts++;
      return update(id,options,...args);
    };
  });
  assert.equal(await changeWindow('minimized'),'minimized');
  await cmd('send',{site,text:first});
  await tab.evaluate(()=>{
    const question=document.querySelector('.whitespace-pre-wrap');
    const original=question.textContent;
    question.textContent='暂时只展示半句';
    setTimeout(()=>question.textContent=original.slice(0,2)+'\u200b\n'+original.slice(2),1800);
  });
  const echoStages=[];
  assert.equal((await cmd('read',{site,timeout:7,reportStage:true},true,echoStages)).text,'第1条完整回复，来自ChatGPT');
  assert.ok(echoStages.some(e=>e.stage==='echoRetry' && !e.threadId));
  assert.ok(echoStages.every(e=>e.emulated && !e.hidden),JSON.stringify(echoStages));
  assert.equal(await worker.evaluate(()=>globalThis.focusReleases),1);
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[first]);
  assert.equal(await active(),'chatgpt.com');
  assert.equal(await changeWindow(),'minimized');
  await cmd('send',{site:'deepseek',text:'后台标签接力'});
  await whale.evaluate(()=>{
    const main=document.querySelector('main');
    const pair=[...main.children];
    main.style.cssText='height:180px;overflow:auto';
    main.replaceChildren();
    main.addEventListener('scroll',()=>main.append(...pair),{once:true});
  });
  const stages=[];
  assert.equal((await cmd('read',{site:'deepseek',timeout:10,reportStage:true},true,stages)).text,
    '第1条完整回复，来自DeepSeek');
  assert.ok(stages.some(e=>e.stage==='emptyList' && e.hasThread===true && !e.threadId));
  assert.equal(stages.at(-1).stage,'answer');
  assert.deepEqual(await whale.evaluate(()=>window.submitted),['后台标签接力']);
  assert.equal(await active(),'chat.deepseek.com');
  assert.equal(await changeWindow(),'minimized');
  await cmd('send',{site,text:second});
  // Headless Chrome exposes the window state, but does not hide its document.
  // Model a site that defers rendering the new pair until the window is shown.
  await tab.evaluate(()=>{
    for (const row of document.querySelectorAll('main article:nth-last-child(-n+2)')) row.hidden=true;
  });
  const stopped=await cmd('read',{site,timeout:2},false);
  assert.match(stopped.error,/时限.*不会自动重发/);
  assert.equal(await changeWindow(),'minimized');
  assert.equal(await active(),'chatgpt.com');
  assert.equal(await worker.evaluate(()=>globalThis.focusAttempts),0);
  assert.equal(await worker.evaluate(()=>globalThis.focusReleases),3);
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[first,second]);
});

test('真实扩展 · 旧消息停在视口，滚到底部后按本地轮次自动复制并防止重复提交', {
  skip:!executablePath,timeout:35000,
},async t=>{
  const {tab,whale,worker,cmd,active}=await connectedWindow(t);
  const topic='短句测试',site='chatgpt';
  const send=async (site,text)=>{
    await cmd('send',{site,text});
    return cmd('read',{site,timeout:5});
  };
  const first=await send('chatgpt',topic);
  const second=await send('deepseek',first.text);
  const plan={starter:site,threads:{chatgpt:first.thread,deepseek:second.thread},
    topic,turns:[first.text,second.text],latest:true};
  const win=await worker.evaluate(async()=>{
    const {id}=await chrome.windows.getLastFocused();
    await chrome.windows.update(id,{state:'minimized'});
    return id;
  });
  const submitting=[];
  await cmd('send',{site,text:second.text,reportSubmit:true},true,submitting);
  assert.deepEqual(submitting,[{stage:'submitting'}]);
  await tab.evaluate(()=>{
    const main=document.querySelector('main');
    const tail=[...main.children].slice(-2);
    for(const el of tail) el.remove();
    main.style.cssText='height:180px;overflow-y:auto;overflow-anchor:none';
    for (const row of main.children) row.style.height='400px';
    main.addEventListener('scroll',()=>{
      if (main.scrollTop+main.clientHeight>=main.scrollHeight-1) main.append(...tail);
    },{once:true});
  });
  const events=[];
  const third=await cmd('read',{site,timeout:6,reportStage:true},true,events);
  assert.equal(third.text,'第2条完整回复，来自ChatGPT');
  assert.ok(events.some(e=>e.followed && e.stage==='previous'));
  assert.equal(events.at(-1).stage,'answer');
  assert.doesNotMatch(JSON.stringify(events),/完整回复|短句测试/);
  assert.equal(await active(),'chatgpt.com');
  assert.equal(await worker.evaluate(async id=>(await chrome.windows.get(id)).state,win),'minimized');
  // Only the pair at the end survives. Sync once, then check a stale view.
  await tab.evaluate(()=>document.querySelector('main article:first-child').remove());
  assert.equal((await cmd('sync',{...plan,awaitingReply:true})).extra,third.text);
  const saved={...plan,turns:[...plan.turns,third.text]};
  assert.match((await cmd('resume',{...saved,awaitingReply:true},false)).error,/已提交/);
  assert.equal((await cmd('resume',saved)).extra,'');
  assert.match((await send('deepseek',third.text)).text,/第2条完整回复/);
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[topic,second.text]);
  assert.deepEqual(await whale.evaluate(()=>window.submitted),[first.text,third.text]);
});

test('真实扩展 · 旧正文多出空白时，来源编号仍精确映射，原页和草稿保持不变', {
  skip:!executablePath,timeout:20000,
},async t=>{
  const {whale,cmd,ctx}=await connectedWindow(t);
  const link='https://chat.deepseek.com/a/chat/s/old';
  await whale.goto(link);
  await whale.locator('textarea').fill('保留的草稿');
  await whale.locator('main .ds-markdown:not(details *)').evaluate(el=>{
    el.innerHTML='🐟参考<a class="ds-markdown-cite" href="https://example.org/ref">-4</a>。';
  });
  const text='🐟参考 \n-4  。';
  const key=createHash('sha256').update(link).digest('hex');
  const result=await cmd('archive',{threads:{deepseek:key},texts:{deepseek:[text]}});
  assert.deepEqual(result.threadIds,{deepseek:'old'});
  assert.equal(result.displays.deepseek.length,1);
  const {layout}=result.displays.deepseek[0];
  assert.deepEqual(layout,[['cite',text.indexOf('-4'),text.indexOf('-4')+2,'https://example.org/ref','']]);
  assert.equal(await whale.locator('textarea').inputValue(),'保留的草稿');
  assert.deepEqual(await whale.evaluate(()=>window.submitted),[]);
  assert.equal(ctx.pages().length,2);
});

test('真实扩展 · 只对点击前确认的附件拦截返回未发送标记，不包含草稿或文件', {
  skip:!executablePath,timeout:25000
},async t=>{
  const {tab,cmd}=await connectedWindow(t);
  await tab.evaluate(installMockUploads);
  await tab.locator('input[type=file]').evaluate(el=>el.after(el.cloneNode()));
  const file={name:'private-sticker.png',type:'image/png',data:'iVBORw0KGgo='};
  const events=[];
  const result=await cmd('send',{site:'chatgpt',attachments:[file],text:'私有正文',reportSubmit:true},false,events);
  assert.deepEqual(events,[]);
  assert.equal(result.uploadBlocked,true);
  assert.match(result.error,/多个.*附件入口/);
  assert.doesNotMatch(JSON.stringify(result),/private-sticker|私有正文|iVBOR/);
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[]);
  assert.equal(await tab.locator('#prompt-textarea').textContent(),'');
});

test('真实扩展 · ChatGPT 多入口只接收一次本地 PNG，正文与图片同时提交并读回', {
  skip:!executablePath,timeout:30000
},async t=>{
  const {tab,cmd}=await connectedWindow(t);
  await tab.evaluate(installMockUploads,'image-only');
  await tab.evaluate(installChatGptPickers);
  const bytes=execFileSync(process.execPath,[fileURLToPath(new URL('../stickers.mjs',import.meta.url))],
    {input:JSON.stringify({speaker:'deepseek',caption:'抬头看'}),timeout:10000});
  const sticker={name:'bffd-deepseek-1.png',type:'image/png',data:bytes.toString('base64')};
  const text='请只回复图片里的文字';
  assert.equal((await cmd('send',{site:'chatgpt',text,attachments:[sticker]})).uploaded,1);
  assert.equal((await cmd('read',{site:'chatgpt',timeout:6})).text,'第1条完整回复，来自ChatGPT');
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[text]);
  assert.deepEqual(await tab.evaluate(()=>window.pickerChanges),['image']);
  assert.deepEqual(await tab.evaluate(()=>window.uploads),[{busy:false,items:[{
    name:sticker.name,type:sticker.type,size:bytes.length,bytes:Array.from(bytes.subarray(0,16))}]}]);
});

test('真实扩展 · 智能斗图独立生图、配字和接力只用各自的标签和附件', {
  skip:!executablePath,timeout:50000
},async t=>{
  const {ctx,tab,whale,cmd,active,worker}=await connectedWindow(t);
  await ctx.route(catHome,r=>r.fulfill({contentType:'text/html; charset=utf-8',
    body:fakeGemini+'<script>('+installMockUploads+')();('+mockGeminiArt+')()</script>'}));
  await tab.evaluate(installMockUploads,'image-only');
  await tab.evaluate(installChatGptPickers);
  const topic='摸鱼被抓包';
  await cmd('send',{site:'deepseek',text:topic});
  const reply=await cmd('read',{site:'deepseek',timeout:6});
  const action='鲸尾悄悄卷起半块饼干';
  const file={name:'whale_full.png',type:'image/png',data:'iVBORw0KGgo='};
  const progress=[];
  // An extension-created tab's initial navigation precedes the offline route.
  // Hold its creation response until Playwright has mounted the local fixture.
  await worker.evaluate(home=>{
    const create=chrome.tabs.create.bind(chrome.tabs);
    const ready=new Promise(resolve=>{ globalThis.fixtureMounted=resolve; });
    chrome.tabs.create=async options=>{
      const page=await create(options);
      if (options.url===home) await ready;
      return page;
    };
  },catHome);
  const added=ctx.waitForEvent('page');
  const pending=cmd('gemini',{action:'sticker',text:action,attachments:[file],timeout:30},true,progress);
  const gemini=await added;
  await gemini.goto(catHome);
  await worker.evaluate(()=>globalThis.fixtureMounted());
  const result=await pending;
  assert.equal(progress.filter(e=>e.stage==='submitting').length,1);
  assert.equal(result.status,'image');
  assert.equal(result.width,512);
  assert.equal(await active(),'gemini.google.com');
  assert.deepEqual(await gemini.evaluate(()=>window.submitted),[action]);
  assert.deepEqual(await gemini.evaluate(()=>window.uploads[0].items.map(f=>f.name)),[file.name]);
  const again=await cmd('gemini',{action:'sticker',text:'第二次配图',attachments:[file],timeout:30});
  assert.equal(again.status,'image');
  assert.equal(ctx.pages().length,3);
  assert.deepEqual(await gemini.evaluate(()=>window.submitted),['第二次配图']);
  const image=execFileSync(process.execPath,[fileURLToPath(new URL('../stickers.mjs',import.meta.url)),'--preview'],
    {input:JSON.stringify({speaker:'deepseek',caption:'工作需要',base:result.png}),timeout:10000});
  assert.equal(image.readUInt32BE(16),500);
  const sticker={name:'bffd-deepseek-1.png',type:'image/png',data:image.toString('base64')};
  assert.equal((await cmd('send',{site:'chatgpt',text:reply.text,attachments:[sticker]})).uploaded,1);
  assert.match((await cmd('read',{site:'chatgpt',timeout:6})).text,/完整回复/);
  assert.equal(await active(),'chatgpt.com');
  assert.deepEqual(await tab.evaluate(()=>window.uploads[0].items.map(f=>f.name)),[sticker.name]);
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[reply.text]);
  assert.deepEqual(await whale.evaluate(()=>window.submitted),[topic]);
});

test('真实扩展 · 第三轮恢复只核对原图，DeepSeek 识图占位结束后读回，下一轮正常切换', {
  skip:!executablePath,timeout:38000
},async t=>{
  const {tab,whale,cmd,active}=await connectedWindow(t);
  const topic='午休去哪？';
  await cmd('send',{site:'deepseek',text:topic});
  const first=await cmd('read',{site:'deepseek',timeout:6});
  const opening='【本轮主题】'+topic+'\n\n【本次对话约定】〔建议结束-G1234〕\n\n【对方发言】\n'+first.text;
  await cmd('send',{site:'chatgpt',text:opening});
  const peer=await cmd('read',{site:'chatgpt',timeout:6});
  const reply=peer.text.split('\n〔建议结束-')[0];
  const parts=['【恢复对话】\n\n【本轮主题】'+topic+'\n\n【本次对话约定】〔建议结束-D','〕\n\n【对方发言】\n'+reply];
  const bytes=execFileSync(process.execPath,[fileURLToPath(new URL('../stickers.mjs',import.meta.url))],
    {input:JSON.stringify({speaker:'chatgpt',caption:'看书'}),timeout:10000});
  const file={name:'bffd-chatgpt-2.png',type:'image/png',data:bytes.toString('base64')};
  await whale.evaluate(mountDeepSeekDraft,{text:parts.join('1234'),data:file.data});
  const plan={topic,starter:'deepseek',turns:[first.text,reply],
    threads:{deepseek:first.thread,chatgpt:peer.thread},stagedSticker:{parts,file}};
  assert.equal((await cmd('sync',plan)).extra,'');
  assert.equal(await whale.locator('textarea').inputValue(),parts.join('1234'));
  assert.deepEqual(await whale.evaluate(()=>window.submitted),[topic]);
  assert.equal((await cmd('resume',plan)).extra,'');
  assert.deepEqual(await whale.evaluate(()=>window.submitted),[topic]);
  await cmd('send',{site:'deepseek',text:parts.join('4321'),attachments:[file]});
  assert.equal(await active(),'chat.deepseek.com');
  await whale.evaluate(()=>{
    const reply=document.querySelector('main section:last-child .ds-message');
    const content=Array.from(reply.children);
    reply.textContent='正在识别图片';
    document.querySelector('[data-testid="stop-button"]').hidden=true;
    const box=document.querySelector('textarea');
    box.readOnly=true;
    setTimeout(()=>{box.readOnly=false;},650);
    setTimeout(()=>reply.replaceChildren(...content),1600);
  });
  const third=await cmd('read',{site:'deepseek',timeout:6});
  assert.equal(third.text,'第2条完整回复，来自DeepSeek');
  assert.equal(third.thread,first.thread);
  assert.equal(await whale.evaluate(()=>window.fileChanges),0);
  assert.deepEqual(await whale.evaluate(()=>window.submitted),[topic,parts.join('4321')]);
  await cmd('send',{site:'chatgpt',text:third.text});
  assert.equal(await active(),'chatgpt.com');
  assert.equal((await cmd('read',{site:'chatgpt',timeout:6})).text,'第2条完整回复，来自ChatGPT');
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[opening,third.text]);
});

for (const starter of ['deepseek','chatgpt']) {
  test('真实扩展 · '+starter+' 先手交替 10 轮，每次激活对应标签，只读当轮全文且只发一次', {
    skip:!executablePath, timeout:90000,
  }, async t=>{
    const {ctx,tab,whale,cmd,active}=await connectedWindow(t);
    const pages={chatgpt:tab,deepseek:whale};
    const names={deepseek:'DeepSeek',chatgpt:'ChatGPT'};
    const hosts={deepseek:'chat.deepseek.com',chatgpt:'chatgpt.com'};
    const other=site=>site==='deepseek'?'chatgpt':'deepseek';
    await pages[other(starter)].bringToFront();
    assert.equal(await active(),hosts[other(starter)]);
    await cmd('open',{newRun:true});
    assert.equal(await active(),hosts[other(starter)],'检查两站不能抢走焦点');
    const sent={chatgpt:[],deepseek:[]};
    let text='接力测试', site=starter;
    for(let turn=1;turn<=10;turn++){
      const peer=other(site);
      if (site==='deepseek' && turn===10) {
        // Older history mounts again between the last read and the next send.
        await whale.evaluate(()=>document.querySelector('main').prepend(...window.earlier));
      }
      sent[site].push(text);
      await cmd('send',{site,text});
      assert.equal(await active(),hosts[site],'第 '+turn+' 轮提交时应激活发言方');
      if (site==='deepseek') {
        await whale.evaluate(turn=>{
          const reply=document.querySelector('main section:last-child .ds-message');
          const wrapper=document.createElement('div');
          reply.replaceWith(wrapper);
          wrapper.append(reply);
          // With ChatGPT as starter, reproduce 4 -> 3 rows on turn 4, then
          // virtualize the same list again as more replies arrive.
          if ([4,6,8].includes(turn)) {
            const main=document.querySelector('main');
            window.earlier ??= [];
            while (main.childElementCount > (turn===6 ? 2 : 3)) {
              window.earlier.push(main.firstElementChild);
              main.firstElementChild.remove();
            }
          }
        },turn);
      } else if (turn>=5) {
        // ChatGPT can keep exactly two pairs while mounting the newest one.
        await tab.evaluate(()=>{
          const main=document.querySelector('main');
          while (main.childElementCount>4) main.firstElementChild.remove();
        });
        assert.equal(await tab.locator('main article').count(),4);
      }
      if (turn===2 || turn===5) {
        await pages[peer].bringToFront();
        assert.equal(await active(),hosts[peer]);
      }
      const reply=await cmd('read',{site,timeout:6});
      assert.equal(await active(),hosts[site],'第 '+turn+' 轮读回时应回到发言方');
      assert.equal(reply.text,'第'+Math.ceil(turn/2)+'条完整回复，来自'+names[site]);
      assert.deepEqual(await pages[site].evaluate(()=>window.submitted),sent[site]);
      assert.deepEqual(await pages[peer].evaluate(()=>window.submitted),sent[peer]);
      text=reply.text;
      site=peer;
    }
    assert.equal(ctx.pages().length,2);
  });
}

test('真实扩展 · 三站预检、文档与表情转发、原会话恢复、刷新中止、独立出题、断开保留网页', {
  skip:!executablePath, timeout:125000
}, async t => {
  const {ctx,tab,whale,proc,cmd,active}=await connectedWindow(t);
  if (process.env.BFFD_EXTENSION_IDLE === '1') {
    // Longer than Chrome's normal extension service worker idle period.
    await new Promise(resolve=>setTimeout(resolve,36000));
    assert.equal(proc.exitCode,null,'空闲时扩展连接不应退出');
    assert.equal((await cmd('open')).sites.chatgpt.status,'ready');
    assert.equal(await tab.evaluate(()=>window.keepMe),true);
  }
  // Missing site: the extension must open and focus it even when the first load is still pending.
  const added=ctx.waitForEvent('page');
  await cmd('login',{site:'gemini'});
  const gemini=await added;
  await gemini.goto(catHome);
  await cmd('login',{site:'gemini'});
  assert.equal((await cmd('gemini',{action:'check'})).site.status,'ready');
  assert.equal(ctx.pages().filter(p=>p.url()===catHome).length,1);
  assert.equal(ctx.pages().filter(p=>p.url()===home).length,1);
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[]);
  // A second candidate appearing after the first check must not be bypassed by a cached tab.
  const duplicate=await ctx.newPage();
  await duplicate.goto(home);
  await duplicate.locator('#prompt-textarea').fill('另一个标签的草稿');
  assert.match((await cmd('open',{newRun:true},false)).error,/多个候选/);
  assert.equal(await duplicate.locator('#prompt-textarea').innerText(),'另一个标签的草稿');
  await duplicate.close();
  const topic='长文';
  await tab.evaluate(installMockUploads);
  await whale.evaluate(installMockUploads);
  await gemini.evaluate(installMockUploads,'drop');
  const pdf = {name:'课件.pdf',type:'application/pdf',data:'JVBERgAB/w=='};
  const id = '20261214-123456-000001';
  await cmd('stage',{id,sites:['chatgpt','deepseek'],attachments:[pdf]});
  await cmd('open',{newRun:true,uploadKey:id});
  await cmd('send',{site:'chatgpt',text:topic});
  const reply=await cmd('read',{site:'chatgpt',timeout:7});
  assert.equal(reply.text,'白鹭🌊 & <字面量>\n'.repeat(1800)+'完卷');
  assert.match(reply.thread,/^[a-f0-9]{64}$/);
  const png = execFileSync(process.execPath,[fileURLToPath(new URL('../stickers.mjs',import.meta.url))],
    {input:JSON.stringify({speaker:'chatgpt',caption:'好长啊'}),timeout:10000});
  const sticker = {name:'表情.png',type:'image/png',data:png.toString('base64')};
  await cmd('send',{site:'deepseek',text:reply.text,attachments:[sticker]});
  const peer=await cmd('read',{site:'deepseek',timeout:7});
  assert.match(peer.text,/完整回复，来自DeepSeek/);
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[topic]);
  assert.deepEqual(await whale.evaluate(()=>window.submitted),[reply.text]);
  const doc = {name:pdf.name,type:pdf.type,bytes:Array.from(Buffer.from(pdf.data,'base64'))};
  assert.deepEqual(await tab.evaluate(()=>window.uploads),[{busy:false,items:[doc]}]);
  assert.deepEqual(await whale.evaluate(()=>window.uploads),[{busy:false,items:[doc,{
    name:sticker.name,type:sticker.type,size:png.length,bytes:Array.from(png.subarray(0,16))}]}]);
  const record={topic,starter:'chatgpt',turns:[reply.text],threads:{chatgpt:reply.thread,deepseek:peer.thread}};
  assert.equal((await cmd('sync',record)).extra,peer.text);
  assert.equal((await cmd('resume',record)).extra,peer.text);
  await cmd('send',{site:'chatgpt',text:peer.text});
  assert.equal(await active(),'chatgpt.com');
  const resumed=await cmd('read',{site:'chatgpt',timeout:7});
  assert.equal(resumed.thread,reply.thread);
  assert.equal(resumed.text,'第2条完整回复，来自ChatGPT');
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[topic,peer.text]);
  assert.deepEqual(await tab.evaluate(()=>window.uploads[1].items),[]);
  const large = Buffer.alloc(12*1024*1024-Buffer.byteLength(pdf.data,'base64'));
  for (let i=0;i<large.length;i++) large[i]=(i*157+11)%256;
  const binary = {name:'资料.bin', type:'application/octet-stream',data:large.toString('base64')};
  const draft=await cmd('gemini',{action:'ask',text:'测试出题',timeout:8,attachments:[pdf,binary]});
  assert.ok(draft.text);
  assert.deepEqual(await gemini.evaluate(()=>window.uploads),[{busy:false,items:[doc,{
    name:binary.name,type:binary.type,bytes:Array.from(large.subarray(0,16)),size:large.length,
    sha256:createHash('sha256').update(large).digest('hex')}]}]);
  assert.equal(ctx.pages().length,3);
  // A same-URL reload of either tab invalidates the preflight before filling the peer.
  const nextSites=(await cmd('open',{newRun:true})).sites;
  assert.deepEqual([nextSites.chatgpt.status,nextSites.deepseek.status],['ready','ready']);
  assert.equal(ctx.pages().length,3);
  assert.equal(tab.url(),home);
  await whale.locator('textarea').fill('保留草稿');
  assert.equal((await cmd('open',{newRun:true})).sites.deepseek.status,'draft');
  assert.equal(await whale.locator('textarea').inputValue(),'保留草稿');
  await whale.locator('textarea').fill('');
  await cmd('open',{newRun:true});
  await tab.reload();
  const failed=await cmd('send',{site:'deepseek',text:'页面变化后不得提交'},false);
  assert.match(failed.error,/刷新|已变化|关闭/);
  assert.deepEqual(await whale.evaluate(()=>window.submitted),[]);
  proc.stdin.end();
  await new Promise(resolve=>proc.once('exit',resolve));
  assert.equal(tab.isClosed(),false);
});

test('真实扩展 · 发送后原标签被刷新，读回必须停止，不能激活替换后的文档或重发', {
  skip:!executablePath, timeout:25000,
}, async t=>{
  const {tab,whale,cmd,active}=await connectedWindow(t);
  await cmd('send',{site:'deepseek',text:'等待停止'});
  assert.equal(await active(),'chat.deepseek.com');
  await tab.bringToFront();
  await whale.reload();
  assert.equal(await active(),'chatgpt.com');
  const failed=await cmd('read',{site:'deepseek',timeout:3},false);
  assert.match(failed.error,/关闭|刷新|变化/);
  assert.equal(await active(),'chatgpt.com','刷新后不应再激活失去绑定的标签');
  assert.deepEqual(await whale.evaluate(()=>window.submitted),[]);
  assert.deepEqual(await tab.evaluate(()=>window.submitted),[]);
});

test('真实扩展 · 首轮超时后只读补回，在后手新页继续第 2 轮，保留无关会话和草稿', {
  skip:!executablePath,timeout:45000,
},async t=>{
  const {ctx,tab:blank,whale,cmd,active}=await connectedWindow(t);
  const topic='猫为什么喜欢晒太阳？';
  await cmd('send',{site:'deepseek',text:topic});
  assert.match((await cmd('read',{site:'deepseek',timeout:.03},false)).error,/时限/);
  await whale.locator('.ds-message > .ds-markdown').filter({hasText:'完整回复'}).waitFor();
  const tab=await ctx.newPage();
  await tab.goto('https://chatgpt.com/c/unrelated');
  await tab.locator('#prompt-textarea').fill('原草稿');
  const unrelated=await ctx.newPage();
  await unrelated.goto('https://chat.deepseek.com/a/chat/s/unrelated');
  const record={starter:'deepseek',topic,turns:[],firstOnly:true};
  assert.match((await cmd('sync',record,false)).error,/多个.*链接/);
  record.threads={deepseek:createHash('sha256').update(whale.url()).digest('hex')};
  const one=await cmd('sync',record);
  assert.equal(one.extra,'第1条完整回复，来自DeepSeek');
  assert.deepEqual(one.threads,record.threads);
  assert.equal(ctx.pages().length,4);
  await cmd('send',{site:'chatgpt',text:one.extra},false);
  const verified={...record,turns:[one.extra]};
  const result=await cmd('resume',verified);
  assert.equal(result.extra,'');
  assert.equal(ctx.pages().length,4);
  assert.equal(blank.url(),home);
  await cmd('send',{site:'chatgpt',text:one.extra});
  assert.equal(await active(),'chatgpt.com');
  const peer=await cmd('read',{site:'chatgpt',timeout:6});
  assert.equal(peer.text,'第1条完整回复，来自ChatGPT');
  await cmd('send',{site:'deepseek',text:peer.text});
  assert.equal(await active(),'chat.deepseek.com');
  assert.equal((await cmd('read',{site:'deepseek',timeout:6})).text,'第2条完整回复，来自DeepSeek');
  assert.deepEqual(await whale.evaluate(()=>window.submitted),[topic,peer.text]);
  assert.deepEqual(await blank.evaluate(()=>window.submitted),[one.extra]);
  assert.equal(await tab.locator('#prompt-textarea').textContent(),'原草稿');
  for (const page of [tab,unrelated]) assert.deepEqual(await page.evaluate(()=>window.submitted),[]);
});

test('固定标签 · 清理只关闭空闲副本，保护草稿、生成中的页面及固定标签', {
  skip:!executablePath,timeout:30000
},async t=>{
  const {ctx,tab,cmd,worker}=await connectedWindow(t);
  const add=async id=>{
    const page=await ctx.newPage();
    await page.goto(home+'c/'+id);
    return page;
  };
  const draft=await add('draft');
  await draft.locator('#prompt-textarea').fill('待发');
  const busy=await add('busy');
  await busy.evaluate(()=>document.body.insertAdjacentHTML('beforeend','<button data-testid="stop-button">Stop</button>'));
  const pinned=await add('pinned');
  await worker.evaluate(async url=>{
    const [tab]=await chrome.tabs.query({url});
    await chrome.tabs.update(tab.id,{pinned:true});
  },pinned.url());
  const keeper=await add('keeper');
  await keeper.bringToFront();
  const {counts}=await cmd('tidy');
  assert.deepEqual(counts.chatgpt,{before:5,closed:1,after:4});
  assert.ok(tab.isClosed());
  for (const page of [draft,busy,pinned,keeper]) assert.ok(!page.isClosed());
  assert.equal(await draft.locator('#prompt-textarea').innerText(),'待发');
  await busy.close();
  await pinned.close();
  await keeper.close();
  assert.match((await cmd('open',{newRun:true},false)).error,/草稿/);
  assert.equal(ctx.pages().length,2);
  await draft.locator('#prompt-textarea').fill('');
  await cmd('viewThread',{site:'chatgpt',id:'saved'});
  await draft.waitForURL(home+'c/saved');
  assert.equal(ctx.pages().length,2);
});

test('Gemini 后台点评 · 生成结束后无工具栏，稳定正文才可读回，停顿不能当完成', {
  skip:!executablePath,timeout:35000,
},async t=>{
  const {ctx,worker,cmd,tab}=await connectedWindow(t);
  const cat=await ctx.newPage();
  await cat.goto(catHome);
  await cat.evaluate(()=>{
    const send=document.querySelector('.send-button');
    send.addEventListener('click',()=>{
      document.querySelector('message-actions').remove();
      setTimeout(()=>document.querySelector('message-content .markdown').textContent='完整终稿，不能读回前面短暂停留的半截正文。',1900);
    });
  });
  await tab.bringToFront();
  await worker.evaluate(async ()=>{
    const {id}=await chrome.windows.getLastFocused();
    await chrome.windows.update(id,{state:'minimized'});
  });
  const events=[],text='担任特邀点评员';
  const result=await cmd('gemini',{action:'ask',text,timeout:12},true,events);
  assert.match(result.text,/完整终稿/);
  assert.deepEqual(await cat.evaluate(()=>window.submitted),[text]);
  assert.ok(events.some(e=>e.stage==='clicked'));
  const hidden=await cat.evaluate(()=>document.hidden);
  assert.ok(events.some(e=>e.stage==='settling' && e.echo && e.hidden===hidden && 'frozen' in e));
  assert.equal(await worker.evaluate(async ()=>(await chrome.windows.getLastFocused()).state),'minimized');
  await cat.route(catHome,route=>route.fulfill({contentType:'text/html; charset=utf-8',body:fakeGemini+'<script>('+function(){
    document.querySelector('.send-button').onclick=()=>{
      window.submitted.push(1);
      document.querySelector('main').innerHTML='<user-query><div class="query-text">未完成</div></user-query>'+
        '<model-response><message-content><div class="markdown">稳定的半截正文</div></message-content></model-response>';
    };
  }+')()</script>'}));
  const failed=await cmd('gemini',{action:'ask',text:'未完成',timeout:6},false);
  assert.match(failed.error,/完成操作栏/);
  assert.deepEqual(await cat.evaluate(()=>window.submitted),[1]);
});
