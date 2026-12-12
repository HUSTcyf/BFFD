import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSent, contextFor, open } from './fixtures.mjs';
import { threadKey } from '../resume.mjs';
import { workspace } from '../worker.mjs';

const guestPrompt = '【本轮主题】周末去哪？\n\n【本次对话约定】正文后换行，单独写〔建议结束-G1A2B〕。\n\n【对方发言】\n我想去读书。';

async function existingPair(t, {different=false, extra=false} = {}) {
  const local = await contextFor(t);
  const execute = workspace(local, false);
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

// DeepSeek uses the same Markdown class in an unlabelled reasoning block and
// in the public answer. The adjacent action row uses CSS icons, without SVG.
function modernDeepSeekReply({icons = 7, inBody = false, primary = true} = {}) {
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
}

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
