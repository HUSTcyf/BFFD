import { test } from 'node:test';
import { createHash } from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import { assertSent, contextFor, open } from './fixtures.mjs';
import { threadKey } from '../resume.mjs';
import { workspace } from '../worker.mjs';
import {mountDeepSeekDraft} from './upload-fixture.mjs';

const guestPrompt = '【本轮主题】周末去哪？\n\n【本次对话约定】正文后换行，单独写〔建议结束-G1A2B〕。\n\n【对方发言】\n我想去读书。';

async function existingPair(t, {different=false, extra=false} = {}) {
  const local = await contextFor(t);
  const execute = workspace(local);
  const links = {deepseek:'https://chat.deepseek.com/a/chat/s/old',chatgpt:'https://chatgpt.com/c/old'};
  const pages = {};
  for (const [site,url] of Object.entries(links)) {
    const page = pages[site] = await local.newPage();
    await page.goto(url);
    const ds = site === 'deepseek';
    await page.locator(ds?'.ds-user-message':'.whitespace-pre-wrap').evaluate((el,text)=>el.textContent=text,
      ds?'【原题】周末去哪？':different?'无关消息':'我想去读书。');
    await page.locator(ds?'.ds-message > .ds-markdown':'[data-message-author-role=assistant] > .markdown')
      .evaluate((el,text)=>el.textContent=text,ds?'我想去读书。':'我选图书馆。');
  }
  const resume={op:'resume',topic:'周末去哪？',starter:'deepseek',turns:['我想去读书。']};
  const other = extra ? await local.newPage() : null;
  if (other) await other.goto('https://chatgpt.com/c/different');
  // 默认所有核对和恢复场景都不允许新开页或改地址。侧栏测试只放行指定导航。
  const navigations=[], expected=[];
  t.after(() => assert.deepEqual(navigations,expected));
  local.on('page',()=>navigations.push('new page'));
  local.on('request',r=>{if(r.isNavigationRequest())navigations.push(r.url());});
  async function openSidebar({restore=false} = {}) {
    expected.push('https://chatgpt.com/');
    if (restore) expected.push(links.chatgpt);
    await pages.chatgpt.goto('https://chatgpt.com/');
    await pages.chatgpt.evaluate(()=>document.body.insertAdjacentHTML('afterbegin',
      '<nav><a href="/c/old">周末去哪</a></nav>'));
  }
  return {local,pages,execute,resume,other,openSidebar};
}

test('智能斗图恢复只在发言端核对画面行，对端正文不含画面，核对保留收尾票',async t=>{
  const {pages,execute,resume}=await existingPair(t);
  const text='我想去读书。\n【表情：走起】';
  const scene='【画面：鳍耳收拢，鲸尾已经悄悄夹好厚厚的精装书。】';
  await pages.deepseek.locator('.ds-message > .ds-markdown').evaluate((el,msg)=>el.textContent=msg,text+'\n'+scene);
  await pages.chatgpt.locator('.whitespace-pre-wrap').evaluate((el,msg)=>el.textContent=msg,
    guestPrompt+'\n【表情：走起】');
  const answer='我选图书馆。\n【表情：借到了】\n【画面：龙翼展开护住借书证。】';
  await pages.chatgpt.locator('[data-message-author-role=assistant] > .markdown')
    .evaluate((el,msg)=>el.textContent=msg,answer+'\n〔建议结束-G1A2B〕');
  const plan={...resume,op:'sync',turns:[text],scenes:{0:scene}};
  const result=await execute(plan);
  assert.equal(result.extra,answer);
  assert.equal(result.suggestsEnd,true);
  await assert.rejects(execute({...plan,scenes:{0:'【画面：不一致】'}}),/不符/);
  for (const page of Object.values(pages)) await assertSent(page);
});

// DeepSeek uses the same Markdown class in an unlabelled reasoning block and
// in the public answer. The adjacent action row uses CSS icons, without SVG.
function modernDeepSeekReply({icons = 7, inBody = false, primary = true, wrappers = 0} = {}) {
  const row = document.querySelector('main section:last-child .ds-message');
  const answer = row.querySelector(':scope > .ds-markdown');
  row.parentElement.querySelector('button')?.remove();
  row.replaceChildren();
  row.innerHTML = '<div><div class="ds-markdown">不可转发的推理</div></div>';
  if (primary) answer.classList.add('ds-assistant-message-main-content');
  row.append(answer);
  const toolbar = document.createElement('div');
  toolbar.innerHTML = ('<div role="button" class="ds-button ds-button--iconLabelTertiary ' +
    'ds-button--icon ds-button--capsule ds-button--xs"><span></span></div>').repeat(icons);
  (inBody ? answer : row.parentElement).append(toolbar);
  for (let i=0; i<wrappers; i++) {
    const layer = document.createElement('div');
    row.replaceWith(layer);
    layer.append(row);
  }
}

test('保留 DeepSeek 的表情草稿，核对两站与旧约定，手动继续时复用图片且只发一次',async t=>{
  const {pages,execute,resume}=await existingPair(t);
  const ds=pages.deepseek, gpt=pages.chatgpt;
  await gpt.locator('.whitespace-pre-wrap').evaluate((el,text)=>el.textContent=text,guestPrompt);
  const threads={deepseek:threadKey('deepseek',ds.url()),chatgpt:threadKey('chatgpt',gpt.url())};
  const reply='我选图书馆。';
  const parts=['【恢复对话】\n\n【本轮主题】周末去哪？\n\n【本次对话约定】〔建议结束-D','〕\n\n【对方发言】\n'+reply];
  const file=caption=>({name:'bffd-chatgpt-2.png',type:'image/png',data:execFileSync(process.execPath,
    [fileURLToPath(new URL('../stickers.mjs',import.meta.url))],
    {input:JSON.stringify({speaker:'chatgpt',caption}),timeout:10000}).toString('base64')});
  const good=file('看书'), wrong=file('喝茶');
  const plan={...resume,turns:[...resume.turns,reply],threads,stagedSticker:{parts,file:good}};
  const text=parts.join('1A2B');
  const send={op:'send',site:'deepseek',text:parts.join('ABCD'),attachments:[good]};
  await ds.evaluate(mountDeepSeekDraft,{text,data:good.data});
  for (const diff of [{threads:{}},{stagedSticker:undefined},{stagedSticker:{parts,file:wrong}},
      {stagedSticker:{parts:[text+'改'],file:good}},{stagedSticker:{parts:[parts.join('0123')],file:good}}]) {
    await assert.rejects(execute({...plan,...diff}),/未发送|草稿|预览|不匹配/);
    await assertSent(ds);
  }
  const result=await execute({...plan,op:'sync'});
  assert.deepEqual(result,{threads,threadIds:{deepseek:ds.url().split('/').at(-1),chatgpt:gpt.url().split('/').at(-1)},
    extra:'',suggestsEnd:false});
  await assert.rejects(execute(send),/未就绪/);
  assert.equal(await ds.locator('textarea').inputValue(),text);
  assert.equal(await ds.evaluate(()=>window.fileChanges),0);
  await assertSent(ds);
  await execute(plan);
  await assert.rejects(execute({...send,attachments:[wrong]}),/附件|变化|草稿/);
  await execute(plan);
  await ds.locator('textarea').fill(text+'私有草稿');
  await assert.rejects(execute(send),/变化|草稿/);
  assert.equal(await ds.locator('textarea').inputValue(),text+'私有草稿');
  await ds.locator('textarea').fill(text);
  await execute(plan);
  await ds.locator('.strip img').evaluate(el=>el.after(el.cloneNode()));
  await assert.rejects(execute(send),/附件|预览|变化/);
  await ds.locator('.strip img').last().evaluate(el=>el.remove());
  await assertSent(ds);
  await execute(plan);
  await assertSent(ds);
  await execute(send);
  assert.equal((await execute({op:'read',site:'deepseek',timeout:6})).thread,threads.deepseek);
  assert.equal(await ds.evaluate(()=>window.fileChanges),0);
  await assertSent(ds,send.text);
  await assertSent(gpt);
});

test('同步只读当前两个原标签，不允许跳转、写草稿或启用发送', async t => {
  const {execute,pages,resume,openSidebar} = await existingPair(t);
  const sync = {...resume, op:'sync'};
  await pages.deepseek.evaluate(modernDeepSeekReply);
  const result = await execute(sync);
  assert.equal(result.extra, '我选图书馆。');
  assert.match(result.threads.chatgpt,/^[0-9a-f]{64}$/);
  await assert.rejects(execute({op:'send',site:'deepseek',text:'不要发送'}),/未就绪/);
  assert.equal(await pages.deepseek.locator('textarea').inputValue(),'');
  await assertSent(pages.chatgpt);
  await openSidebar();
  await assert.rejects(execute({...sync,threads:result.threads}),/ChatGPT.*原会话/);
});

for (const starter of ['deepseek','chatgpt']) {
  test('首轮核对 · '+starter+' 未落盘时只补回原站，确认后绑定空白后手且不动旧会话', async t=>{
    const other=starter==='deepseek'?'chatgpt':'deepseek';
    const local=await contextFor(t);
    const execute=workspace(local);
    const origins={deepseek:'https://chat.deepseek.com/',chatgpt:'https://chatgpt.com/'};
    const first=await local.newPage(),old=await local.newPage(),peer=await local.newPage();
    await first.goto(origins[starter]+(starter==='deepseek'?'a/chat/s/first':'c/first'));
    await old.goto(origins[other]+(other==='deepseek'?'a/chat/s/other':'c/other'));
    await peer.goto(origins[other]);
    const side=starter==='deepseek'?'D':'G';
    const topic='猫的性格？';
    const prompt='【说话风格】温柔\n\n【本轮主题】'+topic+'\n\n请基于以上记忆，接着这个主题聊。'+
      '\n\n【本次对话约定】正文后换行，单独写〔建议结束-'+side+'1A2B〕。';
    const answer='结论：爱晒太阳。';
    await first.locator('.ds-user-message,.whitespace-pre-wrap').evaluate((el,v)=>el.textContent=v,prompt);
    await first.locator('.ds-message > .ds-markdown,[data-message-author-role=assistant] > .markdown')
      .evaluate((el,v)=>el.textContent=v,answer+'\n〔建议结束-'+side+'1A2B〕\n角色|小猫|测试记忆');
    if (starter==='deepseek') await first.evaluate(modernDeepSeekReply,{wrappers:2});
    const opening={topic,starter,turns:[],threads:{},firstOnly:true};
    const nav=[];
    local.on('request',r=>{if(r.isNavigationRequest())nav.push(r.url());});
    local.on('page',()=>nav.push('new'));
    await assert.rejects(execute({...opening,op:'resume'}),/首轮/);
    const found=await execute({...opening,op:'sync'});
    assert.deepEqual(found,{extra:answer,threads:{[starter]:threadKey(starter,first.url())},
      threadIds:{[starter]:'first'},suggestsEnd:true});
    await assert.rejects(execute({op:'send',site:other,text:'不得偷跑'}),/未就绪/);
    const ready={...opening,threads:found.threads,turns:[answer]};
    assert.equal((await execute({...ready,op:'sync'})).extra,'');
    const editor=peer.locator('textarea,[contenteditable]');
    await editor.fill('我还在写');
    await assert.rejects(execute({...ready,op:'resume'}),/草稿|未发送/);
    assert.equal(await editor.evaluate(el=>el.value || el.innerText),'我还在写');
    await editor.fill('');
    await execute({...ready,op:'resume'});
    await assert.rejects(execute({op:'send',site:starter,text:topic}),/发言方/);
    await execute({...ready,op:'resume'});
    await execute({op:'send',site:other,text:answer});
    const reply=await execute({op:'read',site:other,timeout:5});
    assert.equal(reply.thread,threadKey(other,peer.url()));
    await execute({op:'send',site:starter,text:reply.text});
    await assertSent(peer,answer);
    await assertSent(first,reply.text);
    await assertSent(old);
    assert.deepEqual(nav,[]);
  });
}

test('首轮核对 · 同站多个候选须指定原页，题目、会话、轮数或正文不符时拒绝', async t=>{
  const {pages,resume,execute,other}=await existingPair(t,{extra:true});
  const page=pages.chatgpt;
  const plan={...resume,op:'sync',firstOnly:true,starter:'chatgpt',turns:[]};
  await page.locator('.whitespace-pre-wrap').evaluate((el,t)=>el.textContent=t,resume.topic);
  await assert.rejects(execute(plan),/多个.*链接/);
  const threads={chatgpt:threadKey('chatgpt',page.url())};
  const cmd={...plan,threads};
  await assert.rejects(execute({...cmd,topic:'周末'}),/不匹配/);
  await assert.rejects(execute({...cmd,threads:{chatgpt:'a'.repeat(64)}}),/原会话/);
  await assert.rejects(execute({...cmd,op:'resume',turns:['他人的发言']}),/不符/);
  assert.equal((await execute(cmd)).extra,'我选图书馆。');
  await page.evaluate(()=>{const main=document.querySelector('main');main.innerHTML+=main.innerHTML;});
  await assert.rejects(execute(cmd),/首轮|进度/);
  for(const tab of [other,...Object.values(pages)]) await assertSent(tab);
});

test('首轮核对 · 后手没有空白页时只在确认继续后新开，拒绝已变化的首轮', async t=>{
  const local=await contextFor(t);
  const execute=workspace(local);
  const first=await local.newPage(), unrelated=await local.newPage();
  await first.goto('https://chat.deepseek.com/a/chat/s/first');
  await unrelated.goto('https://chatgpt.com/c/other');
  const cmd={op:'sync',starter:'deepseek',topic:'先前对话',turns:[],firstOnly:true};
  const {extra,threads}=await execute(cmd);
  assert.equal(local.pages().length,2);
  const ready={...cmd,op:'resume',turns:[extra],threads};
  await execute(ready);
  assert.equal(local.pages().length,3);
  const blank=local.pages().find(p=>p.url()==='https://chatgpt.com/');
  assert.ok(blank);
  await first.locator('.ds-message > .ds-markdown').evaluate(el=>el.textContent='重新生成的回答');
  await assert.rejects(execute({op:'send',site:'chatgpt',text:extra}),/变化/);
  for(const page of local.pages()) await assertSent(page);
});

test('首轮核对 · 新局同题不同提问不能补回，恢复后第 2 轮再中断按实际转发的内容核对', async t=>{
  const {execute,resume,pages}=await existingPair(t);
  const digest=text=>createHash('sha256').update(text.normalize('NFKC').replace(/\s+/gu,'')).digest('hex');
  const original=resume.topic+'\n\n【本次对话约定】单独写〔建议结束-D1234〕。';
  const other=guestPrompt.replace('G1A2B','G5678');
  await pages.deepseek.locator('.ds-user-message').evaluate((el,s)=>el.textContent=s,original);
  await pages.chatgpt.locator('.whitespace-pre-wrap').evaluate((el,s)=>el.textContent=s,other);
  const sync={...resume,op:'sync',turns:[],firstOnly:true};
  await assert.rejects(execute({...sync,pendingPrompt:digest(original.replace('D1234','D9999'))}),/不匹配/);
  const {threads}=await execute({...sync,pendingPrompt:digest(original)});
  const retry={...resume,op:'sync',threads};
  await assert.rejects(execute({...retry,pendingPrompt:digest(guestPrompt)}),/不匹配/);
  const second=await execute({...retry,pendingPrompt:digest(other)});
  assert.equal(second.extra,'我选图书馆。');
  for(const page of Object.values(pages)) await assertSent(page);
});

test('第 2 轮未落盘时，凭首站会话和同局的主题、收尾标记、完整回显唯一定位后手标签', async t => {
  const {local,pages,execute,resume,other}=await existingPair(t,{extra:true});
  const first='周末去哪？\n\n【本次对话约定】正文后换行，单独写〔建议结束-D1A2B〕。';
  const second = guestPrompt;
  const setPrompt=(page,text)=>page.locator('.whitespace-pre-wrap,.ds-user-message').first()
    .evaluate((el,s)=>el.textContent=s,text);
  await setPrompt(pages.deepseek,first);
  await setPrompt(pages.chatgpt,second);
  await setPrompt(other,second.replace('G1A2B','GFFFF'));
  const threads={deepseek:threadKey('deepseek',pages.deepseek.url())};
  const cmd={...resume,op:'sync',threads};
  await assert.rejects(execute({...cmd,threads:{}}),/多个候选/);
  const result=await execute(cmd);
  assert.equal(result.extra,'我选图书馆。');
  assert.equal(result.threads.chatgpt,threadKey('chatgpt',pages.chatgpt.url()));
  await assert.rejects(execute({op:'send',site:'deepseek',text:'不要发送'}),/未就绪/);
  const restored=await execute({...cmd,op:'resume'});
  assert.deepEqual(restored.threads,result.threads);
  await setPrompt(other,second);
  await assert.rejects(execute(cmd),/多个候选/);
  await setPrompt(other,second.replace('周末去哪？','其他主题'));
  await setPrompt(pages.chatgpt,second+'多一句话');
  await assert.rejects(execute(cmd),/多个候选|不匹配/);
  for (const page of local.pages()) await assertSent(page);
  // 即使只剩一个候选，仍须核对同一局的主题和独立收尾标记。
  await other.close();
  for (const wrong of [second.replace('周末去哪？','其他主题'), second.replace('G1A2B','GFFFF')]) {
    await setPrompt(pages.chatgpt,wrong);
    await assert.rejects(execute(cmd),/ChatGPT.*不匹配/);
  }
});

test('同步拒绝同主题下其他会话的发言、正在生成的回答和未发的草稿', async t => {
  const {execute,pages,resume} = await existingPair(t,{different:true});
  const sync = {...resume,op:'sync'};
  await assert.rejects(execute(sync),/ChatGPT.*不匹配/);
  await pages.deepseek.locator('textarea').fill('留下原草稿');
  await assert.rejects(execute(sync),/草稿|未发送/);
  assert.equal(await pages.deepseek.locator('textarea').inputValue(),'留下原草稿');
  await pages.deepseek.locator('textarea').fill('');
  await pages.deepseek.evaluate(()=>document.querySelector('[data-testid=stop-button]').hidden=false);
  await assert.rejects(execute(sync),/仍在生成/);
});

test('补回的收尾建议必须是当前一方的独立标记；记忆、标记及其他会话信息均不外传', async t => {
  const {execute,pages,resume}=await existingPair(t);
  await pages.chatgpt.locator('.whitespace-pre-wrap').evaluate((el,text)=>el.textContent=text,guestPrompt);
  const answer=pages.chatgpt.locator('[data-message-author-role=assistant] > .markdown');
  for (const [footer,vote] of [
    ['〔建议结束-G1A2B〕\n事件|图书馆|仅测试的记忆',true],
    ['〔建议结束-D1A2B〕',false],['〔建议结束-GFFFF〕',false],
    ['〔轮末记忆-G1A2B〕',false],['〔建议结束-G1A2B〕\n正文还没写完',false],
  ]) {
    await answer.evaluate((el,s)=>el.textContent='我选图书馆。\n'+s,footer);
    const result=await execute({...resume,op:'sync'});
    assert.equal(result.extra,'我选图书馆。');
    assert.equal(result.suggestsEnd,vote);
    assert.doesNotMatch(JSON.stringify(result),/仅测试的记忆|建议结束-|轮末记忆-|chatgpt\.com|deepseek\.com/);
  }
  await assertSent(pages.chatgpt);
});

test('同步和恢复不能靠包含题目或后缀相同来认定两条原会话', async t => {
  const {execute,pages,resume} = await existingPair(t);
  const first = pages.deepseek.locator('.ds-user-message');
  const reply = pages.deepseek.locator('.ds-message > .ds-markdown');
  const second = pages.chatgpt.locator('.whitespace-pre-wrap');
  const set = (loc,value)=>loc.evaluate((el,v)=>el.textContent=v,value);
  const cmd = {...resume,op:'sync',turns:['同意']};
  await set(reply,'同意');
  await set(second,'不同意');
  await assert.rejects(execute(cmd),/ChatGPT.*不匹配/);
  for (const prefix of ['无关正文', '【本轮主题】今晚去看电影？', '【恢复对话】沿用旧会话【本轮主题】别的题目']) {
    await set(second,prefix + '\n\n【对方发言】\n同意');
    await assert.rejects(execute(cmd),/ChatGPT.*不匹配/);
  }
  await set(second,'【本轮主题】周末去哪？\n\n【对方发言】\n同意');
  await set(first,'以前聊过周末去哪？现在说说别的。');
  await assert.rejects(execute({...cmd,op:'resume'}),/DeepSeek.*不匹配/);
  await set(first,'【说话风格】简洁\n\n【本轮主题】周末去哪？\n\n请基于以上记忆，接着这个主题聊。');
  assert.equal((await execute(cmd)).extra,'我选图书馆。');
  await set(first,'周末去哪？\n\n【本次对话约定】你和另一位讨论者轮流发言。');
  assert.equal((await execute(cmd)).extra,'我选图书馆。');
});

test('恢复能识别 DeepSeek 无 SVG 的回答操作栏，并只核对公开正文', async t => {
  const {execute,pages,resume} = await existingPair(t);
  await pages.deepseek.evaluate(modernDeepSeekReply);
  const result = await execute(resume);
  assert.equal(result.extra, '我选图书馆。');
  for (const page of Object.values(pages)) await assertSent(page);
});

test('DeepSeek 普通转发也只读最终回答，不能把同一行的思考拼进正文', async t => {
  const tab = await open(t,'deepseek');
  await tab.send('等待停止');
  await tab.page.evaluate(modernDeepSeekReply);
  assert.equal((await tab.evaluate({op:'read'})).status,'busy');
  await tab.page.evaluate(() => {
    document.querySelector('[data-testid="stop-button"]').hidden = true;
    document.querySelector('.ds-assistant-message-main-content').textContent = '公开回答';
  });
  assert.equal(await tab.read(3),'公开回答');
});

test('DeepSeek 正文外多层容器时仍能读到本轮操作栏，转发和核对取同一份公开回答', async t => {
  const tab = await open(t,'deepseek');
  await tab.send('等待停止');
  await tab.page.evaluate(modernDeepSeekReply, {wrappers:2});
  await tab.page.evaluate(() => {
    document.querySelector('[data-testid="stop-button"]').hidden = true;
    document.querySelector('.ds-assistant-message-main-content').textContent = '这一轮的结论';
  });
  assert.equal((await tab.evaluate({op:'read'})).status,'answer');
  assert.equal(await tab.read(3),'这一轮的结论');
  await assertSent(tab.page,'等待停止');
  const {execute,pages,resume} = await existingPair(t);
  await pages.deepseek.evaluate(modernDeepSeekReply,{wrappers:1});
  assert.equal((await execute({...resume,op:'sync'})).extra,'我选图书馆。');
  await assertSent(pages.deepseek);
});

test('DeepSeek 嵌套区不借用旧轮、输入框、代码、思考区、隐藏或正文之前的复制操作', async t => {
  const tab = await open(t,'deepseek',true);
  await tab.send('等待停止');
  await tab.page.evaluate(modernDeepSeekReply,{wrappers:2,icons:0});
  await tab.page.evaluate(() => {
    document.querySelector('[data-testid="stop-button"]').hidden=true;
    const row = document.querySelector('section:last-child .ds-message');
    const turn = row.closest('section');
    const copy = '<button aria-label="复制"></button>';
    row.querySelector('.ds-assistant-message-main-content').innerHTML = '<p>公开结论</p><pre>'+copy+'</pre>';
    row.insertAdjacentHTML('beforebegin',copy);
    turn.insertAdjacentHTML('beforeend','<details>'+copy+'</details><div hidden>'+copy+'</div>');
    turn.parentElement.insertAdjacentHTML('beforeend',copy);
    document.querySelector('form').insertAdjacentHTML('beforeend',copy);
  });
  assert.equal((await tab.evaluate({op:'read'})).status,'waiting');
  await tab.page.evaluate(() => {
    document.querySelector('main > button').remove();
    document.querySelector('main section:last-child').insertAdjacentHTML('beforeend',
      '<div role="group"><button aria-label="复制答案"></button></div>');
  });
  assert.equal(await tab.read(3),'公开结论');
  await assertSent(tab.page,'等待停止');
});

test('DeepSeek 回复只有正文内图标、零散图标或多个不明正文时禁止恢复', async t => {
  for (const options of [{inBody:true},{icons:2},{primary:false}]) {
    const {execute,pages,resume} = await existingPair(t);
    await pages.deepseek.evaluate(modernDeepSeekReply,options);
    await assert.rejects(execute(resume), options.primary === false ? /正文/ : /操作栏/);
    await assert.rejects(execute({op:'send',site:'deepseek',text:'不能发送'}),/未就绪/);
    await assertSent(pages.deepseek);
  }
});

test('DeepSeek 明确的最终正文暂时隐藏时不把旁边的推理当成答案', async t => {
  const tab = await open(t,'deepseek');
  await tab.send('等待停止');
  await tab.page.evaluate(modernDeepSeekReply);
  await tab.page.evaluate(()=>{
    document.querySelector('[data-testid="stop-button"]').hidden = true;
    document.querySelector('.ds-assistant-message-main-content').hidden = true;
  });
  assert.equal((await tab.evaluate({op:'read'})).status,'waiting');
});

test('DeepSeek 已标明的公开正文不依赖 Markdown 样式，隐藏或不唯一时继续等待', async t => {
  const tab = await open(t,'deepseek');
  await tab.send('等待停止');
  await tab.page.evaluate(modernDeepSeekReply);
  await tab.page.evaluate(()=>{
    document.querySelector('[data-testid="stop-button"]').hidden = true;
    const answer=document.querySelector('.ds-assistant-message-main-content');
    answer.classList.remove('ds-markdown');
    answer.innerHTML='<p>公开第一行</p><p>公开第二行</p>';
    answer.style.display='none';
  });
  const result=()=>tab.evaluate({op:'read'});
  assert.equal((await result()).status,'waiting');
  await tab.page.evaluate(()=>{
    const answer=document.querySelector('.ds-assistant-message-main-content');
    answer.style.display='';
    answer.after(answer.cloneNode(true));
  });
  assert.equal((await result()).status,'waiting');
  await tab.page.evaluate(()=>{
    document.querySelectorAll('.ds-assistant-message-main-content')[1].remove();
    document.querySelector('section:last-child .ds-message').firstElementChild.remove();
  });
  assert.equal((await result()).text,'公开第一行\n公开第二行');
  assert.equal(await tab.read(3),'公开第一行\n公开第二行');
  await assertSent(tab.page,'等待停止');
});

test('DeepSeek 同组图标按钮换形状仍可读回，分散按钮和无关图标不足以确认完成', async t=>{
  const tab=await open(t,'deepseek');
  await tab.send('等待停止');
  await tab.page.evaluate(modernDeepSeekReply,{wrappers:1,icons:3});
  await tab.page.evaluate(()=>{
    document.querySelector('[data-testid="stop-button"]').hidden=true;
    document.querySelector('.ds-assistant-message-main-content').textContent='结论';
    const buttons=document.querySelectorAll('section:last-child .ds-button');
    for(const el of buttons) el.classList.replace('ds-button--capsule','ds-button--square');
    const another=document.createElement('div');
    buttons[2].closest('section').append(another);
    another.append(buttons[2]);
  });
  assert.equal((await tab.evaluate({op:'read'})).status,'waiting');
  await tab.page.evaluate(()=>{
    const buttons=document.querySelectorAll('section:last-child .ds-button');
    buttons[0].parentElement.append(buttons[2]);
  });
  assert.equal((await tab.evaluate({op:'read'})).text,'结论');
  assert.equal(await tab.read(3),'结论');
});

test('原会话最后一条回复操作栏稍晚出现时只等待原页，不新开、不发送', async t => {
  const {execute,pages,resume} = await existingPair(t);
  await pages.deepseek.evaluate(modernDeepSeekReply);
  await pages.deepseek.evaluate(()=>{
    const bar = document.querySelector('section:last-child > :last-child');
    bar.hidden = true;
    setTimeout(()=>bar.hidden=false, 350);
  });
  const result = await execute(resume);
  assert.equal(result.extra,'我选图书馆。');
  await assertSent(pages.deepseek);
});

// ChatGPT may keep two complete pairs even though one old pair disappeared
// and one new pair arrived. Every earlier public answer must still be visible
// in the opposite thread, with its topic and exact forwarded text.
async function clippedChatGpt(t) {
  const {execute,pages,resume}=await existingPair(t);
  const threads=Object.fromEntries(Object.entries(pages).map(([site,page])=>[site,threadKey(site,page.url())]));
  const topic=resume.topic;
  const turns=['先定地点。','去图书馆。','好，周六呢？','周六开门。'];
  const opening='【本轮主题】'+topic+'\n\n【本次对话约定】〔建议结束-DABCD〕\n\n【对方发言】\n'+turns[0];
  const fifth='【恢复对话】\n\n【本轮主题】'+topic+'\n\n【本次对话约定】〔建议结束-GCD12〕\n\n【对方发言】\n'+turns[3];
  const extra='那就周六去。';
  for (const [site,items] of Object.entries({
    deepseek:[[opening,turns[1]],[turns[2],turns[3]]],
    chatgpt:[[turns[1],turns[2]],[fifth,extra]],
  })) {
    await pages[site].evaluate(items=>{
      const main=document.querySelector('main');
      main.innerHTML+=main.innerHTML;
      items.forEach(([q,a],i)=>{
        main.children[i*2].querySelector('.ds-user-message,.whitespace-pre-wrap').textContent=q;
        main.children[i*2+1].querySelector('.ds-message > .ds-markdown,[data-message-author-role] > .markdown').textContent=a;
      });
    },items);
  }
  return {execute,pages,extra,plan:{op:'sync',starter:'chatgpt',threads,topic,turns}};
}

test('最新问答同时匹配上一轮和新一轮时不补回、不重发',async t=>{
  const {execute,pages,resume}=await existingPair(t);
  const threads = Object.fromEntries(Object.entries(pages).map(([site,page])=>[site,threadKey(site,page.url())]));
  await pages.deepseek.locator('.ds-user-message').evaluate((el,q)=>el.textContent=q,resume.topic);
  await pages.chatgpt.locator('[data-message-author-role=assistant] > .markdown')
    .evaluate((el,a)=>el.textContent=a,resume.topic);
  const cmd = {...resume,threads,latest:true,turns:[...resume.turns,resume.topic]};
  await assert.rejects(execute(cmd),/无法确认是否有新回答/);
  for (const page of Object.values(pages)) await assertSent(page);
});

test('已绑定的原会话按本地轮次核对最新问答，双站都只剩尾部仍补回第 7 轮',async t=>{
  const {execute,pages,plan,extra}=await clippedChatGpt(t);
  const sixth='第六轮完整正文',seventh='第七轮完整正文';
  plan.turns.push(extra,sixth);
  const prompt='【恢复对话】\n【本轮主题】'+plan.topic+'\n【本次对话约定】〔建议结束-G1234〕\n【对方发言】\n'+sixth;
  for(const [site,q,a] of [['deepseek',extra,sixth],['chatgpt',prompt,seventh]]) {
    await pages[site].evaluate(({q,a})=>{
      const main=document.querySelector('main');
      const [user,assistant]=Array.from(main.children).slice(-2).map(el=>el.cloneNode(true));
      user.querySelector('.ds-user-message,.whitespace-pre-wrap').textContent=q;
      assistant.querySelector('.ds-message > .ds-markdown,[data-message-author-role] > .markdown').textContent=a;
      main.append(user,assistant);
      if (document.querySelector('textarea')) while(main.childElementCount>3) main.firstElementChild.remove();
    },{q,a});
  }
  const verified={...plan,latest:true,awaitingReply:true};
  assert.equal((await execute(verified)).extra,seventh);
  const saved={...plan,latest:true,turns:[...plan.turns,seventh]};
  assert.equal((await execute(saved)).extra,'');
  await assert.rejects(execute({...saved,op:'resume',awaitingReply:true}),/已提交/);
  await assert.rejects(execute({...verified,pendingPrompt:'0'.repeat(64)}),/不匹配/);
  await assert.rejects(execute({...verified,turns:[...plan.turns.slice(0,-1),'别的内容']}),/不匹配|不符/);
  await assert.rejects(execute({...verified,threads:{chatgpt:plan.threads.chatgpt}}));
  await assert.rejects(execute({op:'send',site:'deepseek',text:'不能重复'}),/未就绪/);
  assert.equal((await execute({...saved,op:'resume'})).extra,'');
  await execute({op:'send',site:'deepseek',text:seventh});
  assert.match((await execute({op:'read',site:'deepseek',timeout:4})).text,/完整回复/);
  await assertSent(pages.chatgpt);
  await assertSent(pages.deepseek,seventh);
});

test('聊天历史仅剩第 3、5 轮，双站原页唯一匹配才补第 5 轮，复核不重复',async t=>{
  const {execute,pages,plan,extra}=await clippedChatGpt(t);
  assert.equal((await execute(plan)).extra,extra);
  const saved={...plan,turns:[...plan.turns,extra]};
  assert.equal((await execute(saved)).extra,'');
  assert.equal((await execute({...saved,op:'resume'})).extra,'');
  for (const page of Object.values(pages)) await assertSent(page);
  await execute({op:'send',site:'deepseek',text:extra});
  await assertSent(pages.deepseek,extra);
  await assertSent(pages.chatgpt);
});

test('聊天历史缺前缀时拒绝缺少原页标识、原题冲突、旧回答或转发正文不符',async t=>{
  const {execute,pages,plan}=await clippedChatGpt(t);
  await assert.rejects(execute({...plan,threads:{}}));
  await assert.rejects(execute({...plan,threads:{chatgpt:plan.threads.chatgpt}}));
  await assert.rejects(execute({...plan,topic:'另一场'}));
  for (const i of [0,1,2,3]) {
    const turns=plan.turns.slice();
    turns[i]='内容已变';
    await assert.rejects(execute({...plan,turns}));
  }
  await pages.deepseek.locator('.ds-user-message').first().evaluate((el,text)=>el.textContent=text,plan.turns[0]);
  await assert.rejects(execute(plan));
  for (const page of Object.values(pages)) await assertSent(page);
});

async function clippedHistory(t, mode) {
  const {execute,pages,resume}=await existingPair(t);
  const threads=Object.fromEntries(Object.entries(pages).map(([site,page])=>[site,threadKey(site,page.url())]));
  await pages.deepseek.evaluate(mode=>{
    const main=document.querySelector('main');
    const first=main.firstElementChild;
    const question=first.cloneNode(true), answer=main.lastElementChild.cloneNode(true);
    question.querySelector('.ds-user-message').textContent='我选图书馆。';
    answer.querySelector('.ds-message > .ds-markdown').textContent='那就去图书馆。';
    main.append(question,answer);
    first.remove();
    main.style.cssText='height:100px;overflow-y:auto;overflow-anchor:none';
    for (const el of main.children) el.style.minHeight='120px';
    main.scrollTop=main.scrollHeight;
    const start=main.scrollTop;
    window.moves=0;
    main.addEventListener('scroll',()=>{
      if (main.scrollTop>=start) return;
      window.moves++;
      if (mode==='stuck') return;
      main.prepend(first);
      if (mode==='changed') answer.querySelector('.ds-message > .ds-markdown').textContent='改过的正文';
    });
  },mode);
  const plan={...resume,op:'sync',threads,turns:[...resume.turns,'我选图书馆。']};
  return {execute,pages,plan};
}

test('核对已锁定的 DeepSeek 原页时只向上加载一次，完整核对后只补缺失的一轮',async t=>{
  const {execute,pages,plan}=await clippedHistory(t);
  await assert.rejects(execute({...plan,threads:{}}),/未配对/);
  assert.equal(await pages.deepseek.evaluate(()=>window.moves),0);
  const {extra}=await execute(plan);
  assert.equal(extra,'那就去图书馆。');
  assert.equal((await execute({...plan,op:'resume',turns:[...plan.turns,extra]})).extra,'');
  assert.equal(await pages.deepseek.evaluate(()=>window.moves),1);
  for (const page of Object.values(pages)) await assertSent(page);
});

test('DeepSeek 加载前文后末轮被替换或仍不完整，禁止补回或继续',async t=>{
  for (const mode of ['changed','stuck']) {
    const {execute,pages,plan}=await clippedHistory(t,mode);
    await assert.rejects(execute(plan),mode==='changed'?/变化/:/向上滚动/);
    assert.equal(await pages.deepseek.evaluate(()=>window.moves),1);
    await assert.rejects(execute({op:'send',site:'chatgpt',text:'不要发'}));
    for (const page of Object.values(pages)) await assertSent(page);
  }
});

test('恢复区分缺失的回复、空的提问和官网报错，提示中不含原文', async t => {
  for (const [change,why] of [
    [()=>document.querySelector('main section:last-child').after(
      document.querySelector('main section:first-child').cloneNode(true)),/未配对|单数/],
    [()=>document.querySelector('.ds-user-message').replaceChildren(),/提问/],
    [()=>document.querySelector('main section:last-child .ds-message')
      .insertAdjacentHTML('beforeend','<div role="alert">错误隐私文字</div>'),/官网回复出错/],
  ]) {
    const {execute,pages,resume} = await existingPair(t);
    await pages.deepseek.evaluate(change);
    await assert.rejects(execute(resume), err => {
      assert.match(err.message,why);
      assert.doesNotMatch(err.message,/错误隐私文字|周末去哪|去读书/);
      return true;
    });
    await assertSent(pages.deepseek);
  }
});

test('恢复沿用原两个官网页面，读回已有第 2 轮，下一次只发给第 3 轮一方', async t => {
  const {execute,pages,resume} = await existingPair(t);
  const result = await execute(resume);
  assert.equal(result.extra,'我选图书馆。');
  assert.match(result.threads.deepseek,/^[a-f0-9]{64}$/);
  assert.match(result.threads.chatgpt,/^[a-f0-9]{64}$/);
  await assertSent(pages.chatgpt);
  await execute({op:'send',site:'deepseek',text:'我选图书馆。'});
  await assertSent(pages.deepseek, '我选图书馆。');
});

test('恢复不会创建页面、覆盖草稿、复用错误会话或重复采纳已保存的回复', async t => {
  const {execute,pages,resume,local} = await existingPair(t);
  const known = {...resume,turns:[...resume.turns,'我选图书馆。']};
  const r=await execute(known);
  assert.equal(r.extra,'');
  await assert.rejects(execute({...known,threads:{chatgpt:'a'.repeat(64)}}),/ChatGPT/);
  await assert.rejects(execute({...resume,topic:'错误主题'}),/DeepSeek/);
  await assert.rejects(execute({...resume,turns:['别的回复']}),/DeepSeek/);
  await pages.chatgpt.locator('[contenteditable]').fill('不可覆盖的文字');
  await assert.rejects(execute(resume),/草稿|未发送/);
  assert.equal(await pages.chatgpt.locator('[contenteditable]').textContent(),'不可覆盖的文字');
  await pages.chatgpt.close();
  await assert.rejects(execute(resume),/ChatGPT/);
  await assert.rejects(execute({op:'send',site:'deepseek',text:'不可发送'}),/未就绪/);
  assert.equal(local.pages().length,1);
  await assertSent(pages.deepseek);
});

test('恢复拒绝第二方输入与上一条发言不符，以及超出本地进度一轮以上的官网历史', async t => {
  const {execute,pages,resume}=await existingPair(t,{different:true});
  await assert.rejects(execute(resume),/ChatGPT/);
  await pages.chatgpt.locator('.whitespace-pre-wrap').evaluate(el=>el.textContent='我想去读书。');
  await pages.deepseek.evaluate(()=>{const main=document.querySelector('main');main.innerHTML+=main.innerHTML;});
  await assert.rejects(execute(resume),/进度/);
});

test('恢复可从空白页进入侧栏唯一匹配项，首条回复相同时仍须核对本局标记', async t => {
  const {execute,pages,resume,openSidebar} = await existingPair(t);
  await openSidebar({restore:true});
  // 模拟侧栏里同题的另一局，同样以“先前对话”开场，但没有本局的收尾约定。
  await pages.deepseek.locator('.ds-user-message').evaluate(el=>el.textContent='周末去哪？【本次对话约定】〔建议结束-D1A2B〕');
  await pages.deepseek.locator('.ds-message > .ds-markdown').evaluate(el=>el.textContent='先前对话');
  const threads={deepseek:threadKey('deepseek',pages.deepseek.url())};
  await assert.rejects(execute({...resume,threads,turns:['先前对话']}),/ChatGPT.*不匹配/);
  await assertSent(pages.chatgpt);
});

test('恢复核对后同一地址下正文改变，首条也不发送', async t => {
  const {execute,pages,resume}=await existingPair(t);
  await execute(resume);
  await pages.chatgpt.locator('[data-message-author-role=assistant] > .markdown')
    .evaluate(n=>n.textContent='在官网改写的答案');
  await assert.rejects(execute({op:'send',site:'deepseek',text:'禁止转发'}),/变化/);
  await assertSent(pages.deepseek);
});

test('首轮核对 · ChatGPT 连续 Markdown 网址自动包装后仍校验整个提问指纹',async t=>{
  const {pages,execute}=await existingPair(t);
  const topic='[榜单](https://a.example/)、[评分](https://b.example/)。';
  const echo=String.raw`[榜单]\([https://a.example/)、\[评分\]](https://a.example/\)、[评分])\([https://b.example/)。](https://b.example/\)。)`;
  const seed=t=>'【说话风格】简短\n【本轮主题】'+t+'\n请基于以上记忆，接着这个主题聊。\n【本次对话约定】〔建议结束-G1234〕';
  const digest=s=>createHash('sha256').update(s.normalize('NFKC').replace(/\s+/gu,'')).digest('hex');
  const cmd={op:'sync',starter:'chatgpt',topic,firstOnly:true,turns:[],pendingPrompt:digest(seed(topic))};
  await pages.chatgpt.locator('.whitespace-pre-wrap').evaluate((el,text)=>el.textContent=text,
    seed(echo).replace('简短','简\u200b\n短\ufeff').replace('G1234','G１２３４'));
  await assert.rejects(execute({...cmd,pendingPrompt:digest(seed(topic)+'改动')}),/不匹配/);
  const result=await execute(cmd);
  assert.equal(result.extra,'我选图书馆。');
  await assertSent(pages.chatgpt);
});
