import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSent, contextFor, open, pageFor } from './fixtures.mjs';
import { catHome, fakeGemini } from './offline.mjs';
import { ChatTab, providers } from '../driver.mjs';
import { workspace } from '../worker.mjs';

test('Gemini 独立预检、只点一次、不混入主对话或思考、每次新标签', async t => {
  const local = await contextFor(t);
  const run = workspace(local);
  await assert.rejects(run({op:'gemini', action:'login'}), /普通 Chrome/);
  assert.equal((await run({op:'gemini', action:'check'})).site.status, 'ready');
  const page = local.pages()[0];
  for (let i=0; i<2; i++)
    assert.equal((await run({op:'gemini', action:'check'})).site.status, 'ready');
  assert.equal(local.pages().length, 1);
  await assertSent(page);
  const text = '多行“素材”\n🦄 <虚构> & 引号';
  const response = await run({op:'gemini', action:'ask', text, timeout:5});
  assert.match(response.text, /题目｜影子/);
  assert.doesNotMatch(response.text, /思考|写完/);
  assert.deepEqual(response.links,['https://www.bilibili.com/video/BV1T6L7esEAe/']);
  await assertSent(page, text);
  assert.equal((await run({op:'gemini', action:'check'})).site.status, 'ready');
  assert.equal(local.pages().length, 2);
  const {sites} = await run({op:'open'});
  assert.deepEqual(Object.keys(sites).sort(), ['chatgpt','deepseek']);
  assert.equal(local.pages().length, 4);
  await assertSent(page, text);
});

test('Gemini 登录、验证码、额度、附件、历史与草稿均禁止发送', async t => {
  const tab = await open(t, 'gemini');
  for (const [html, expected] of [
    ['<a href="https://accounts.google.com/ServiceLogin">登录</a>', 'login'],
    ['<iframe title="reCAPTCHA"></iframe>', 'challenge'],
    ['<div role="alert">已达到使用上限，请稍后再试</div>', 'limited'],
    ['<dialog open>请确认</dialog>', 'dialog'],
    ['<input-area-v2><file-preview>附件</file-preview></input-area-v2>', 'draft'],
    ['<user-query>旧问题</user-query>', 'changed'],
  ]) {
    await tab.page.evaluate(h => document.body.insertAdjacentHTML('beforeend', h), html);
    assert.equal((await tab.evaluate({op:'probe'})).status, expected);
    await tab.page.evaluate(() => document.body.lastElementChild.remove());
  }
  await tab.page.locator('[contenteditable]').fill('原有草稿');
  await assert.rejects(tab.send('禁止发送'), /未发送/);
  assert.equal(await tab.page.locator('.ql-editor').innerText(), '原有草稿');
  await assertSent(tab.page);
});

test('Gemini 地区提示页不能当成登录过期、可用编辑器或普通跳转', async t => {
  const tab = await open(t, 'gemini');
  const text = 'Gemini 目前不支持你所在的地区。敬请期待！';
  await tab.page.locator('.ql-editor').fill(text);
  assert.equal((await tab.open()).status,'draft');
  await tab.page.evaluate(msg => {
    history.replaceState({}, '', '/');
    document.body.innerHTML = '<main></main>';
    document.querySelector('main').textContent = msg;
  }, text);
  const result = await tab.open();
  assert.equal(result.status,'region');
  assert.match(result.message,/地区/);
  await assert.rejects(tab.send('不要发送'), /停止/);
  await assertSent(tab.page);
});

test('Gemini 账号按钮延迟加载时等待，不误报未登录', async t => {
  const page = await pageFor(t);
  await page.route(catHome, r => r.fulfill({contentType:'text/html; charset=utf-8',
    body:fakeGemini.replace('Google 账号','加载中') +
      '<script>setTimeout(()=>document.querySelector("button").ariaLabel="Google 账号",550)</script>'}));
  const tab = new ChatTab(page, 'gemini');
  assert.equal((await tab.open(undefined, {accountMs:2200})).status, 'ready');
  await assertSent(page);
});

test('Gemini 首次询问是否关联应用时只提示用户，人工处理后继续读取原回复', async t => {
  const tab = await open(t, 'gemini');
  await tab.send('挂钟的年假');
  await tab.page.evaluate(() => {
    document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><button>不关联内容应用，直接使用</button><button>继续</button></div>');
    window.clicked = false;
    document.querySelector('[role=dialog]').onclick = () => window.clicked = true;
  });
  const updates = [];
  const pending = tab.read(5, choice => updates.push(choice));
  await tab.page.waitForTimeout(700);
  assert.deepEqual(updates, [true]);
  assert.equal(await tab.page.evaluate(() => window.clicked), false);
  await tab.page.evaluate(() => document.querySelector('[role=dialog]').remove());
  assert.match(await pending, /题目｜影子/);
  assert.deepEqual(updates, [true, false]);
  await assertSent(tab.page, '挂钟的年假');
});

test('Gemini 多行提问只忽略读屏标题，正文多字或被替换都不能通过', async t => {
  for (const extra of ['', '多余的一行']) {
    const tab = await open(t, 'gemini');
    const prompt = '禁止搜索，虚构道具。\n两位玩家各有一张假条。\n钟表鲸要去当铺。';
    await tab.send(prompt);
    await tab.page.evaluate(({prompt,extra}) => {
      const echo = document.querySelector('user-query .query-text');
      echo.innerHTML = '<h5 class="cdk-visually-hidden screen-reader-user-query-label">你说 ' +
        prompt.slice(0, 20) + '…</h5>';
      for (const line of prompt.split('\n')) {
        const p = document.createElement('p');
        p.className = 'query-text-line';
        p.appendChild(document.createElement('span')).textContent = line;
        echo.append(p);
      }
      if (extra) echo.append(extra);
    }, {prompt,extra});
    if (extra) await assert.rejects(tab.read(4), /变化/);
    else assert.match(await tab.read(4), /题目｜影子/);
  }
});

test('Gemini 完成操作栏可识别新版按钮，代码块和思考区的复制按钮无效', async t => {
  const tab = await open(t, 'gemini');
  await tab.send('等候中');
  await tab.page.evaluate(() => {
    document.querySelector('.send-button').setAttribute('aria-label','发送');
    document.querySelector('message-actions').remove();
    document.querySelector('model-response').insertAdjacentHTML('beforeend',
      '<code-block><button class="copy-button" aria-label="复制">复制代码</button></code-block>' +
      '<model-thoughts><button class="copy-button">复制</button></model-thoughts>');
  });
  assert.equal((await tab.evaluate({op:'read'})).status,'waiting');
  await tab.page.evaluate(() => {
    document.querySelector('message-content').innerHTML='<div id="model-response-message-content-1"><p>收到原始回复。</p></div>';
    document.querySelector('model-response').insertAdjacentHTML('beforeend',
      '<div role="group"><button aria-label="答得好"></button><button aria-label="重做"></button><button aria-label="复制"></button></div>');
  });
  assert.equal(await tab.read(3),'收到原始回复。');
  await assertSent(tab.page,'等候中');
});

test('Gemini 超时会说明缺少的完成信号，不保存正文片段或重复发送', async t => {
  for (const [remove,expected] of [['message-actions',/操作栏/],['message-content',/正文/],['user-query',/提问/]]) {
    const tab=await open(t,'gemini');
    await tab.send('等候中');
    await tab.page.evaluate(selector=>{
      document.querySelector('.send-button').setAttribute('aria-label','发送');
      document.querySelector(selector).remove();
    },remove);
    await assert.rejects(tab.read(.35), e=>expected.test(e.message) && !/等候中|还没写完/.test(e.message));
    await assertSent(tab.page,'等候中');
  }
});

test('Gemini 没有明确的登录状态或遇到 HTTP 限制时不填写', async t => {
  for (const [status, expected] of [[200,'login'],[403,'forbidden'],[429,'limited']]) {
    const page = await pageFor(t);
    await page.route(catHome, r => r.fulfill({status, body:fakeGemini.replace('Google 账号','未知'), contentType:'text/html; charset=utf-8'}));
    const tab = new ChatTab(page,'gemini');
    assert.equal((await tab.open(undefined, {accountMs:500})).status, expected);
    await assert.rejects(tab.send('禁止发送'), /停止/);
    await assertSent(page);
  }
});

test('Gemini 超时不重发，也不发送给其他页面', async t => {
  const tab = await open(t, 'gemini');
  await tab.send('等候中');
  await assert.rejects(tab.read(.55),/时限.*生成/);
  await assert.rejects(tab.send('不能重发'),/停止/);
  await assertSent(tab.page, '等候中');
  const other = await open(t, 'gemini');
  await other.page.evaluate(() => history.pushState({}, '', '/app/prior'));
  await assert.rejects(other.send('不可发给历史'),/变化/);
  await assertSent(other.page);
});

async function interstitial(t, body, status = 403) {
  const page = await pageFor(t);
  await page.route('https://chatgpt.com/', route => route.fulfill({
    status, contentType: 'text/html; charset=utf-8', body,
  }), {times: 1});
  return new ChatTab(page, 'chatgpt');
}

test('登录和连续预检共用原始页面，人工验证完成后不再刷新', async t => {
  const tab = await interstitial(t, '<title>请稍候</title>');
  const requests = [];
  tab.page.on('request', req => { if (req.isNavigationRequest()) requests.push(req.url()); });
  await tab.showLogin();
  await tab.page.waitForLoadState();
  assert.equal(await tab.page.title(), '请稍候');
  // Simulate the site completing the manual step before the user hits Check.
  await tab.page.goto('https://chatgpt.com/?verified');
  await tab.page.evaluate(() => { window.sameDocument = true; });
  await tab.showLogin();
  for (let i = 0; i < 3; i++) assert.equal((await tab.open()).status, 'ready');
  await tab.confirmReady();
  assert.deepEqual(requests, ['https://chatgpt.com/', 'https://chatgpt.com/?verified']);
  assert.equal(await tab.page.evaluate(() => window.sameDocument), true);
  await assertSent(tab.page);
});

test('连续预检保留已有草稿，不因重载绕过检查', async t => {
  const tab = await open(t, 'deepseek');
  await tab.page.locator('textarea').fill('用户正在输入的草稿');
  assert.equal((await tab.open()).status, 'draft');
  assert.equal(await tab.page.locator('textarea').inputValue(), '用户正在输入的草稿');
  await assert.rejects(tab.send('不能发'), /停止/);
});

test('首次检查超时后保留验证标签，后续检查仅在新文档成功后通过', async t => {
  const tab = await interstitial(t, '<title>请稍候</title><textarea id="prompt-textarea"></textarea>');
  assert.equal((await tab.open(undefined, {verificationMs: 300})).status, 'challenge');
  assert.equal((await tab.open(undefined, {verificationMs: 300,
    onVerification: () => assert.fail('同一验证页不应再次弹出并等待')})).status, 'challenge');
  await tab.page.goto('https://chatgpt.com/?verified');
  assert.equal((await tab.open()).status, 'ready');
});

test('复用时错开的对话或站点不能被静默重置为可发送状态', async t => {
  const tab = await open(t, 'chatgpt');
  await tab.page.goto('https://chatgpt.com/c/other');
  assert.equal((await tab.open()).status, 'changed');
  await tab.page.goto('https://chat.deepseek.com/');
  assert.equal((await tab.open()).status, 'changed');
  await assert.rejects(tab.showLogin(), /变化|官网/);
  assert.equal(tab.page.url(), 'https://chat.deepseek.com/');
});

test('浏览器任务 · 登录、两次检查、首次发送共用同一对标签，下一主题单独开页', async t => {
  const local = await contextFor(t);
  const docs = [];
  local.on('request', r => { if (r.isNavigationRequest()) docs.push(r.url()); });
  const execute = workspace(local);
  await execute({op: 'login', site: 'chatgpt'});
  await execute({op: 'login', site: 'deepseek'});
  await execute({op: 'login', site: 'chatgpt'});
  const pages = local.pages();
  assert.equal(pages.length, 2);
  for (let i = 0; i < 3; i++) {
    const result = await execute({op: 'open'});
    for (const s of Object.values(result.sites)) assert.equal(s.status, 'ready');
  }
  for (const site of ['chatgpt','deepseek']) {
    await execute({op: 'send', site, text: '预检后的主题'});
    await execute({op: 'read', site, timeout: 5});
  }
  assert.deepEqual(docs, ['https://chatgpt.com/', 'https://chat.deepseek.com/']);
  for (const page of pages) await assertSent(page, '预检后的主题');
  await execute({op: 'open'});
  await execute({op: 'send', site: 'deepseek', text: '下一主题'});
  assert.equal(docs.length, 4);
  for (const page of pages) await assertSent(page, '预检后的主题');
});

test('浏览器任务 · 预检后更改对端草稿会阻止发送，手动关闭单个标签只补开缺少的一站', async t => {
  const {local, run:execute, pages:{chatgpt:gpt, deepseek:ds}} = await newPair(t);
  await ds.locator('textarea').fill('保留草稿');
  await assert.rejects(execute({op:'send', site:'chatgpt', text:'不能发送'}), /未发送/);
  await assertSent(gpt);
  assert.equal((await execute({op: 'open'})).sites.deepseek.status, 'draft');
  await ds.close();
  const {sites} = await execute({op: 'open'});
  assert.equal(sites.deepseek.status, 'ready');
  assert.equal(sites.chatgpt.status, 'ready');
  assert.equal(gpt.isClosed(), false);
  assert.equal(local.pages().length, 2);
});

async function newPair(t) {
  const local = await contextFor(t);
  const run = workspace(local);
  await run({op:'open'});
  const pages = Object.fromEntries(Object.entries(providers).map(([site,{home}])=>
    [site,local.pages().find(p=>p.url()===home+'/')]));
  return {local,run,pages};
}

test('开始新局清空两站输入框和待发附件，检查连接只读，旧内容绝不混入新题', async t=>{
  const {local,run,pages} = await newPair(t);
  for (const [site,page] of Object.entries(pages)) {
    await page.locator('textarea,[contenteditable]').fill('未发送内容 '+site);
    await page.locator('form').evaluate(form=>{
      form.insertAdjacentHTML('beforeend','<span data-testid="attachment-chip">附件<button type="button" aria-label="移除文件">×</button></span><input type=file hidden>');
      form.querySelector('[aria-label="移除文件"]').onclick=e=>e.currentTarget.parentElement.remove();
    });
    await page.locator('input[type=file]').setInputFiles({name:'a.txt', mimeType:'text/plain',buffer:Buffer.from('x')});
  }
  for(let i=0;i<2;i++) {
    const {sites}=await run({op:'open'});
    assert.equal(sites.deepseek.status,'draft');
    assert.equal(sites.chatgpt.status,'draft');
    for (const page of Object.values(pages)) {
      assert.equal(await page.locator('[data-testid="attachment-chip"]').count(),1);
      assert.equal(await page.locator('input[type=file]').evaluate(n=>n.files.length),1);
    }
    assert.equal(await pages.deepseek.locator('textarea').inputValue(),'未发送内容 deepseek');
    assert.equal(await pages.chatgpt.locator('[contenteditable]').innerText(),'未发送内容 chatgpt');
  }
  const {sites}=await run({op:'open',newRun:true});
  assert.equal(local.pages().length,2);
  for(const [site,page] of Object.entries(pages)) {
    assert.equal(sites[site].status,'ready');
    assert.match(sites[site].message,/已清空/);
    assert.equal(await page.locator('[data-testid="attachment-chip"]').count(),0);
    assert.equal(await page.locator('input[type=file]').evaluate(n=>n.files.length),0);
    assert.equal(await page.locator('textarea,[contenteditable]').evaluate(n=>n.value || n.textContent),'');
    await assertSent(page);
  }
  await run({op:'send',site:'deepseek',text:'只发新题'});
  await assertSent(pages.deepseek, '只发新题');
  await assertSent(pages.chatgpt);
});

test('开始新局时已有聊天另开空白页，原会话、原草稿和历史检查都不改动', async t=>{
  const {local,run,pages}=await newPair(t);
  for (const [site,page] of Object.entries(pages)) {
    await page.goto(providers[site].home+providers[site].prefix+'previous');
    await page.locator('textarea,[contenteditable]').fill('原会话草稿');
  }
  const {sites}=await run({op:'open',newRun:true});
  assert.equal(local.pages().length,4);
  for(const [site,page] of Object.entries(pages)) {
    assert.equal(sites[site].status,'ready');
    assert.match(page.url(),/previous$/);
    assert.equal(await page.locator('textarea,[contenteditable]').evaluate(n=>n.value || n.textContent),'原会话草稿');
    await assertSent(page);
    assert.ok(local.pages().some(p=>p.url()===providers[site].home+'/'));
  }
  const histories = Object.fromEntries(Object.entries(providers).map(([site,p])=>[site,p.home+p.prefix+'memory']));
  await run({op:'open',histories});
  const history=local.pages().find(p=>p.url()===histories.chatgpt);
  await history.locator('[contenteditable]').fill('不要清空历史');
  const checked=await run({op:'open',histories,newRun:true});
  assert.equal(checked.sites.chatgpt.status,'draft');
  assert.equal(await history.locator('[contenteditable]').innerText(),'不要清空历史');
});

test('开始新局若官网仍显示首页地址但有旧消息，换新标签，不清除旧输入', async t=>{
  const {local,run,pages}=await newPair(t);
  await pages.chatgpt.locator('main').evaluate(el=>{
    el.innerHTML='<article data-message-author-role="user">上一局</article>';
  });
  await pages.chatgpt.locator('#prompt-textarea').fill('旧消息下的草稿');
  const {sites}=await run({op:'open',newRun:true});
  assert.equal(sites.chatgpt.status,'ready');
  assert.equal(local.pages().length,3);
  assert.equal(await pages.chatgpt.locator('#prompt-textarea').innerText(),'旧消息下的草稿');
  await assertSent(pages.chatgpt);
});

test('开始新局若附件无法安全移除或清空后再次出现文字，则两边都不发送', async t=>{
  const {run,pages}=await newPair(t);
  const gpt=pages.chatgpt;
  await gpt.locator('form').evaluate(form=>form.insertAdjacentHTML('beforeend','<span data-testid="attachment-chip">未识别的附件</span>'));
  const check=async ()=>{
    const {sites}=await run({op:'open',newRun:true});
    assert.equal(sites.chatgpt.status,'draft');
    await assert.rejects(run({op:'send',site:'deepseek',text:'不要发'}),/未就绪/);
  };
  await check();
  await gpt.locator('[data-testid="attachment-chip"]').evaluate(el=>el.remove());
  const box=gpt.locator('[contenteditable]');
  await box.fill('待清理');
  await box.evaluate(el=>el.addEventListener('input',()=>{
    if(!el.textContent.trim()) setTimeout(()=>el.textContent='新输入的内容',80);
  }));
  await check();
  assert.equal(await box.innerText(),'新输入的内容');
  for (const p of Object.values(pages)) await assertSent(p);
});

test('预检 · 首次 403 空标题，官网验证页随后回到 200 时重新确认编辑器', async t => {
  const tab = await interstitial(t, `<script>
    setTimeout(() => document.title = '请稍候…', 100);
    setTimeout(() => location.replace('/?done=1'), 650);
  </script>`);
  const events = [];
  const state = await tab.open(undefined, {verificationMs: 3500, onVerification: () => events.push('wait')});
  assert.equal(state.status, 'ready');
  assert.deepEqual(events, ['wait']);
  await tab.confirmReady();
  await assertSent(tab.page);
});

for (const [name, html, expected] of [
  ['验证未完成', '<script>setTimeout(()=>document.title="Just a moment...",80)</script>', 'challenge'],
  ['拒绝页有编辑器', '<title>Forbidden</title><textarea id="prompt-textarea"></textarea>', 'forbidden'],
  ['子框架成功', '<title>请稍候</title><iframe src="/?frame=1"></iframe><textarea id="prompt-textarea"></textarea>', 'challenge'],
]) {
  test('预检 · ' + name + '也不允许在 403 页面发送', async t => {
    const tab = await interstitial(t, html);
    assert.equal((await tab.open(undefined, {verificationMs:900})).status, expected);
    await assert.rejects(tab.send('不能发'), /停止/);
    if (html.includes('iframe')) assert.equal(tab.page.frames().length, 2);
    if (html.includes('textarea')) assert.equal(await tab.page.locator('textarea').inputValue(), '');
    else assert.equal(await tab.page.title(), 'Just a moment...');
  });
}

test('预检 · 明确的 JSON 拒绝不要求用户去没有界面的页面验证', async t => {
  const page = await pageFor(t);
  await page.route('https://chatgpt.com/', route => route.fulfill({status: 403, json: {error: 'forbidden'}}));
  const events = [];
  const tab = new ChatTab(page, 'chatgpt');
  const state = await tab.open(undefined, {verificationMs: 600, onVerification: () => events.push('wait')});
  assert.equal(state.status, 'forbidden');
  assert.deepEqual(events, []);
});

test('预检 · 验证临近截止才完成时，编辑器仍有时间加载', async t => {
  const tab = await interstitial(t, `<title>请稍候</title>
    <script>setTimeout(()=>location.replace('/?slow=1'),300)</script>`);
  await tab.page.route('https://chatgpt.com/?slow=1', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<script>setTimeout(()=>document.body.innerHTML='<textarea id="prompt-textarea"></textarea>',1300)</script>`,
  }));
  assert.equal((await tab.open(undefined, {verificationMs: 1100})).status, 'ready');
  await tab.confirmReady();
});

test('预检 · 用户关闭验证页时结束等待', async t => {
  const tab = await interstitial(t, '<title>请稍候</title>');
  const state = await tab.open(undefined, {verificationMs: 1800, onVerification() {
    setTimeout(() => tab.page.close(), 320);
  }});
  assert.equal(state.status, 'closed');
});

test('预检 · 验证后进入错误的会话仍然停止', async t => {
  const tab = await interstitial(t, '<title>请稍候</title><script>setTimeout(()=>location.replace("/c/wrong"),250)</script>');
  const state = await tab.open(undefined, {verificationMs: 2500});
  assert.equal(state.status, 'changed');
  await assert.rejects(tab.send('不能发'), /停止/);
  await assertSent(tab.page);
});

test('预检 · 200 页面内的验证消失后重新检查登录', async t => {
  const tab = await interstitial(t, `<div id="challenge-running">验证</div>
    <script>setTimeout(()=>document.body.innerHTML='<button>Log in</button>',250)</script>`, 200);
  assert.equal((await tab.open(undefined, {verificationMs: 2000})).status, 'login');
});

test('预检 · 429 不进入人工验证等待', async t => {
  const tab = await interstitial(t, '<title>Too many requests</title>', 429);
  const state = await tab.open(undefined, {onVerification: () => assert.fail('不应进入等待')});
  assert.equal(state.status, 'limited');
});
