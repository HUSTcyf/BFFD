import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSent, open } from './fixtures.mjs';
import { bindComposer } from '../extension/composer.mjs';
import { installRenderer } from '../extension/render.mjs';
import { renderToString } from 'katex';
import { providers } from '../driver.mjs';
import { threadKey } from '../resume.mjs';

test('DeepSeek 引用只取当前正文的来源，历史数字、负数和代码不猜链接',async t=>{
  const tab=await open(t,'deepseek',true);
  const {home,prefix}=providers.deepseek;
  const body='🌊2026 年，-4。-4-6-11代码3';
  await tab.page.locator('main .ds-markdown:not(details *)').evaluate(el=>{
    el.innerHTML='🌊2026 年，-4。<a title="官方说明" href="https://example.org/ref?x=2&amp;y=1"><span class="ds-markdown-cite">-4</span></a>'+
      '<span class="ds-markdown-cite"><a href="https://example.net/">-6</a></span>'+
      '<a class="ds-markdown-cite" href="javascript:void(0)">-11</a>代码<code><span class="ds-markdown-cite">3</span></code>';
    el.closest('.ds-message').querySelector('details').innerHTML='<a class="ds-markdown-cite" href="https://wrong.test">2</a>';
  });
  const read=texts=>tab.page.evaluate(bindComposer,{site:'deepseek',home,prefix,path:prefix+'old',archive:{texts}});
  assert.deepEqual((await read(['不相干的旧记录'])).items,[]);
  const [{layout}]=(await read([body])).items;
  assert.deepEqual(layout.filter(h=>h[0]==='cite').map(([,a,b,...pair])=>[body.slice(a,b),...pair]),[
    ['-4','https://example.org/ref?x=2&y=1','官方说明'],['-6','https://example.net/',''],['-11','','']]);
  await assertSent(tab.page);
});

test('DeepSeek 采集悬浮来源期间正文变化，重新确认最后的回答且不重发',async t=>{
  const tab=await open(t,'deepseek');
  await tab.page.evaluate(installRenderer);
  await tab.send('等待停止，引用还在加载');
  await tab.page.evaluate(()=>{
    document.querySelector('[data-testid="stop-button"]').hidden=true;
    const el=document.querySelector('main .ds-markdown:not(details *)');
    el.innerHTML='之前的说法<span class="ds-markdown-cite">5</span>。';
    el.querySelector('span').onmouseover=()=>{ el.textContent='修订完成的正文。'; };
  });
  assert.equal(await tab.read(6),'修订完成的正文。');
  assert.equal(tab.layout?.length || 0,0);
  await assertSent(tab.page,'等待停止，引用还在加载');
});

test('DeepSeek 来源悬浮层只在读完后解析，转发的字符串不带新网址',async t=>{
  const tab=await open(t,'deepseek');
  await tab.page.evaluate(installRenderer);
  await tab.send('等待停止，验证引用');
  await tab.page.evaluate(()=>{
    document.querySelector('[data-testid="stop-button"]').hidden=true;
    const el=document.querySelector('main .ds-markdown:not(details *)');
    el.innerHTML='参考<span class="ds-markdown-cite">5</span>。';
    const marker=el.querySelector('span');
    const tip=document.createElement('div');
    tip.setAttribute('role','tooltip');
    tip.innerHTML='<a href="https://example.org/path">来源标题</a>';
    marker.onmouseover=()=>document.body.append(tip);
    marker.onmouseout=()=>tip.remove();
    marker.onclick=()=>window.submitted.push('不应点击');
  });
  assert.equal(await tab.read(6),'参考5。');
  assert.deepEqual(tab.layout,[['cite',2,3,'https://example.org/path','来源标题']]);
  assert.equal(await tab.page.locator('[role=tooltip]').count(),0);
  await assertSent(tab.page,'等待停止，验证引用');
});

test('官网 KaTeX 只读回一份，旧记录的公式和无背景成绩卡可按原位置补抓',async t=>{
  const {home,prefix}=providers.chatgpt;
  const tab=await open(t,'chatgpt',true);
  const tex=String.raw`Y=X\oplus U`, sum=String.raw`\sum_{i=1}^n i`;
  await tab.page.evaluate(installRenderer);
  const track='<div style="width:200px;height:9px"><div style="width:60%;height:9px;background:#abcd00"></div></div>';
  await tab.page.locator('main .markdown:not(details *)').evaluate((el,html)=>el.innerHTML=html,
    '🌊甲'+renderToString(tex)+'。'+renderToString(sum,{displayMode:true})+
    '<table><tbody><tr><td>表格</td></tr></tbody></table>'+
    '<section style="display:contents"><div><p>测试甲</p><p>3</p>'+track+'</div>'+
    '<div><p>测试乙</p><p>4</p>'+track+'</div><div><p>合计</p><p>累计</p></div></section><p>后文</p>');
  const {turns}=await tab.evaluate({op:'history'});
  const [{answer,legacyAnswer}]=turns;
  assert.ok(answer.startsWith(`🌊甲\\(${tex}\\)。\\[${sum}\\]`),answer);
  assert.ok(legacyAnswer.startsWith('🌊甲Y=X⊕U'+tex),legacyAnswer);
  for (const value of [answer,legacyAnswer]) {
    const sample=await tab.page.evaluate(bindComposer,{site:'chatgpt',home,prefix,path:prefix+'old',archive:{texts:[value]}});
    assert.equal(sample.status,'archive');
    const [{layout,frames}]=sample.items;
    const math=layout.filter(h=>h[0].startsWith('math'));
    assert.deepEqual(math.map(([kind,a,b,x,y])=>[kind,value.slice(x,y)]),[['math',tex],['math-block',sum]]);
    assert.deepEqual(frames.map(f=>f.tree[0]),['table','section']);
    assert.match(value.slice(frames[1].start,frames[1].end).trim(),/^测试甲[\s\S]*累计$/);
  }
  await assertSent(tab.page);
});

for (const site of Object.keys(providers)) {
  test(site+' · 公式从网页到对方输入框只转发一份 LaTeX，代码仍按原文',async t=>{
    const tab=await open(t,site);
    await tab.page.evaluate(installRenderer);
    await tab.send('等待停止，验证公式转发');
    const equation=String.raw`\frac{a_i}{b}+x^2`;
    await tab.page.evaluate(html=>{
      document.querySelector('[data-testid="stop-button"]').hidden=true;
      document.querySelector('main .markdown:not(details *),main .ds-markdown:not(details *)').innerHTML=html;
    },'推导🌊'+renderToString(equation)+'。<code>\\(x_1\\)</code>');
    const text=await tab.read(6);
    const expected=`推导🌊\\(${equation}\\)。\\(x_1\\)`;
    assert.equal(text,expected);
    assert.equal(tab.layout.filter(([kind])=>kind==='math').length,1);
    const peer=await open(t,site==='chatgpt' ? 'deepseek' : 'chatgpt');
    await peer.send(text);
    await assertSent(peer.page,expected);
  });

  test(site + ' · 长文、多行、受控输入、连续提问与稳定回复', async t => {
    const tab = await open(t, site);
    const text = '长文\n\n' + '测试🌊 & <文本> \n'.repeat(1400) + '最后一行';
    await tab.send(text);
    const reply = await tab.read(6);
    assert.equal(reply, '白鹭🌊 & <字面量>\n'.repeat(1800) + '完卷');
    await tab.send(reply);
    const second = await tab.read(6);
    assert.match(second, /^第2条完整回复/);
    await assertSent(tab.page, text, reply);
  });

  test(site + ' · 旧对话、旧按钮与超时不重发', async t => {
    const tab = await open(t, site, true);
    await tab.send('等待停止');
    await assert.rejects(tab.read(.55), /时限/);
    await assert.rejects(tab.send('意外重试'), /停止/);
    await assertSent(tab.page, '等待停止');
  });

  test(site + ' · 现有草稿和附件不覆盖', async t => {
    const tab = await open(t, site);
    const box = tab.page.locator('textarea,[contenteditable]');
    await box.fill('用户草稿🌊');
    const text = await tab.open();
    assert.equal(text.status, 'draft');
    assert.match(text.message, /未发送的文字/);
    assert.doesNotMatch(JSON.stringify(text), /用户草稿|附件/);
    await tab.page.evaluate(() => document.querySelector('form').insertAdjacentHTML('beforeend',
      '<span data-testid="attachment-chip">私有文件名.pdf</span>'));
    const both = await tab.open();
    assert.match(both.message, /文字和附件/);
    assert.doesNotMatch(JSON.stringify(both), /用户草稿|私有文件名/);
    await box.fill('');
    const attachment = await tab.open();
    assert.match(attachment.message, /未发送的附件/);
    assert.doesNotMatch(JSON.stringify(attachment), /私有文件名|文字/);
    await tab.page.locator('[data-testid="attachment-chip"]').evaluate(el => el.remove());
    assert.equal((await tab.open()).status, 'ready');
    await tab.page.evaluate(() => document.querySelector('form').insertAdjacentHTML('beforeend',
      '<input type="file" hidden>'));
    await tab.page.locator('input[type=file]').setInputFiles({
      name:'私有文件名.txt',mimeType:'text/plain',buffer:Buffer.from('草稿附件')
    });
    await assert.rejects(tab.send('发送'), /草稿|附件/);
    await assertSent(tab.page);
    assert.equal(await tab.page.locator('input[type=file]').evaluate(el=>el.files.length), 1);
  });

  test(site + ' · 切换地址、来源不符和重新加载均阻止提交', async t => {
    const tab = await open(t, site);
    const adapter = await tab.page.evaluateHandle(bindComposer,
      {...providers[site === 'chatgpt' ? 'deepseek' : 'chatgpt'], site, path: '/'});
    assert.equal((await adapter.evaluate(fn => fn({op: 'probe'}))).status, 'changed');
    await tab.page.evaluate(() => history.pushState({}, '', '/share/other'));
    await assert.rejects(tab.send('错误地址不要发'), /页面/);
    await tab.page.reload();
    assert.equal((await tab.evaluate({op: 'probe'})).status, 'closed');
    await assertSent(tab.page);
  });

  test(site + ' · 登录、验证、模态框与生成中的判定', async t => {
    const tab = await open(t, site);
    for (const [html, status] of [
      ['<input type="password">', 'login'],
      ['<button data-testid="login-button">Login</button>', 'login'],
      ['<div id="challenge-running">验证码</div>', 'challenge'],
      ['<dialog open>权限</dialog>', 'dialog'],
      ['<button>停止生成</button>', 'busy'],
    ]) {
      await tab.page.evaluate(html => document.body.insertAdjacentHTML('beforeend', html), html);
      assert.equal((await tab.evaluate({op: 'probe'})).status, status);
      await tab.page.evaluate(() => document.body.lastElementChild.remove());
    }
  });
}

// The current DeepSeek editor is not in a form. Its mic and submit controls
// have no accessible labels or aria-disabled and retain their DOM identity.
async function deepSeekEditor(t, variant = '') {
  const tab = await open(t, 'deepseek');
  await tab.page.evaluate(variant => {
    const area = document.createElement('div');
    area.innerHTML = '<div><textarea placeholder="给 DeepSeek 发送消息"></textarea></div>' +
      '<div role="button" class="ds-button ds-button--icon ds-button--capsule"><svg></svg></div>' +
      '<div role="button" class="ds-button ds-button--primary ds-button--filled ds-button--circle ds-button--disabled"><svg></svg></div>';
    document.querySelector('form').replaceWith(area);
    const send = area.lastElementChild;
    if (variant === 'duplicate') area.append(send.cloneNode(true));
    if (variant === 'already-enabled') send.classList.remove('ds-button--disabled');
    if (variant === 'menu') send.setAttribute('aria-haspopup', 'menu');
    if (variant === 'unrelated') send.classList.remove('ds-button--primary');
    area.addEventListener('click', e => window.submitted.push(e.target === send ? 'send' : 'other'));
    area.addEventListener('input', () => {
      if (variant === 'still-disabled') return;
      for (const button of area.querySelectorAll('.ds-button--circle'))
        button.classList.remove('ds-button--disabled');
      if (variant === 'replaced') send.replaceWith(send.cloneNode(true));
    });
  }, variant);
  assert.equal((await tab.evaluate({op:'probe'})).status, 'ready');
  assert.equal((await tab.evaluate({op:'fill', count:0, text:'仅用于离线页面'})).status, 'filled');
  return tab;
}

test('DeepSeek 无 aria-disabled 的圆形主按钮解禁后只点击一次，不点旁边的麦克风', async t => {
  const tab = await deepSeekEditor(t);
  assert.equal((await tab.evaluate({op:'canSend'})).status, 'enabled');
  await assertSent(tab.page);
  const send = () => tab.evaluate({op:'submit', until:Date.now()+1000});
  assert.equal((await send()).status, 'sent');
  assert.notEqual((await send()).status, 'sent');
  await assertSent(tab.page, 'send');
});

test('DeepSeek 不猜测重复、替换、已启用、仍禁用和不相关的圆形按钮', async t => {
  for (const variant of ['duplicate','replaced','already-enabled','still-disabled','menu','unrelated']) {
    const tab = await deepSeekEditor(t, variant);
    assert.equal((await tab.evaluate({op:'canSend'})).status, 'waiting', variant);
    await assertSent(tab.page);
  }
});

test('DeepSeek 确认后按钮再次禁用或被替换时不提交', async t => {
  const tab = await deepSeekEditor(t);
  const submit = () => tab.evaluate({op:'submit',until:Date.now()+1000});
  assert.equal((await tab.evaluate({op:'canSend'})).status, 'enabled');
  const button = tab.page.locator('.ds-button--circle');
  await button.evaluate(b => b.classList.add('ds-button--disabled'));
  assert.notEqual((await submit()).status, 'sent');
  await button.evaluate(b => { b.classList.remove('ds-button--disabled'); b.replaceWith(b.cloneNode(true)); });
  assert.notEqual((await submit()).status, 'sent');
  await assertSent(tab.page);
});

test('同一条输入只能点一次发送，改动草稿后之前的按钮确认失效', async t => {
  const tab = await open(t, 'chatgpt');
  const submit = () => tab.evaluate({op:'submit', until:Date.now() + 1000});
  assert.equal((await tab.evaluate({op:'fill', count:0, text:'已核对'})).status, 'filled');
  assert.equal((await tab.evaluate({op:'canSend'})).status, 'enabled');
  await tab.page.locator('[contenteditable]').fill('用户修改');
  assert.equal((await submit()).status, 'changed');
  await assertSent(tab.page);
  await tab.page.locator('[contenteditable]').fill('已核对');
  assert.equal((await tab.evaluate({op:'submit', until:1})).status, 'changed');
  assert.equal((await submit()).status, 'sent');
  assert.notEqual((await submit()).status, 'sent');
  await assertSent(tab.page, '已核对');
});

const provisional = '/c/local-chatgpt%3A11111111-2222-4333-8444-555555555555';
const permanent = '/c/66666666-7777-4888-8999-000000000000';

async function provisionalTab(t, immediate = true) {
  const tab = await open(t, 'chatgpt');
  await tab.page.evaluate(path => {
    const push = history.pushState.bind(history);
    history.pushState = (state, title) => push(state, title, path);
  }, immediate ? provisional : '/');
  await tab.send('等待停止');
  await tab.page.evaluate(() => {
    document.querySelector('[data-testid="stop-button"]').hidden = true;
    document.querySelector('article:last-child .markdown:not(details *)').textContent = '临时地址的内容';
  });
  return tab;
}

test('ChatGPT 首次发送后先有临时地址，正式建档并核对回显后才采信回复', async t => {
  for (const immediate of [false,true]) {
    const tab = await provisionalTab(t, immediate);
    if (!immediate) await tab.page.evaluate(path => history.replaceState({},'',path),provisional);
    assert.equal((await tab.evaluate({op:'read'})).status,'pendingThread');
    await tab.page.evaluate(path => {
      setTimeout(()=>{
        history.replaceState({},'',path);
        document.querySelector('article:last-child .markdown:not(details *)').textContent = '正式回复';
      },1050);
    },permanent);
    assert.equal(await tab.read(5),'正式回复');
    await assertSent(tab.page, '等待停止');
    await tab.page.evaluate(path => history.replaceState({},'',path),provisional);
    await assert.rejects(tab.confirmReady(), /变化/);
  }
});

test('ChatGPT 临时地址不能用于预检、换会话、绕过回显检查或超时重发', async t => {
  const initial = await open(t,'chatgpt');
  await initial.page.evaluate(path=>history.replaceState({},'',path),provisional);
  await assert.rejects(initial.confirmReady(),/变化/);
  for (const path of [provisional.replace('11111111','99999999'),provisional+'%2Fbad','/',permanent]) {
    const tab = await provisionalTab(t);
    await tab.page.evaluate(path=>{
      history.replaceState({},'',path);
      document.querySelector('.whitespace-pre-wrap').textContent='别人的提问';
    },path);
    await assert.rejects(tab.read(2),/变化|回显/);
    await assertSent(tab.page, '等待停止');
  }
  const timeout = await provisionalTab(t);
  await assert.rejects(timeout.read(0.5),/正式会话.*不会自动重发/);
  await assertSent(timeout.page, '等待停止');
});

test('ChatGPT 建档延迟超过五秒，临时地址不记为原会话，下一条仍发在同一正式会话', async t => {
  const tab = await provisionalTab(t);
  assert.equal(threadKey('chatgpt',tab.page.url()),'');
  await tab.page.evaluate(path => {
    setTimeout(() => {
      history.replaceState({},'',path);
      document.querySelector('article:last-child .markdown:not(details *)').textContent='第一条最终回复';
    },5265);
  },permanent);
  assert.equal(await tab.read(10),'第一条最终回复');
  const pinned=threadKey('chatgpt',tab.page.url());
  assert.ok(pinned && pinned===threadKey('chatgpt','https://chatgpt.com'+permanent));
  await tab.send('已确认的第二条');
  assert.match(await tab.read(4),/第2条完整回复/);
  assert.equal(threadKey('chatgpt',tab.page.url()),pinned);
  await assertSent(tab.page, '等待停止','已确认的第二条');
});

test('同页其他会话、错误回显与多余消息不能作为回复', async t => {
  const tab = await open(t, 'deepseek');
  await tab.send('等待停止');
  await tab.page.evaluate(() => {
    document.querySelector('[data-testid="stop-button"]').hidden = true;
    document.querySelector('.ds-user-message').textContent = '错误的上一条输入';
  });
  assert.equal((await tab.evaluate({op: 'read'})).status, 'changed');
  await tab.page.evaluate(() => {
    document.querySelector('.ds-user-message').textContent = '等待停止';
    history.pushState({}, '', '/a/chat/s/other');
  });
  assert.equal((await tab.evaluate({op: 'read'})).status, 'threadChanged');
});

test('新旧版 ChatGPT 消息节点不重复计数，忽略思考和代码内复制，保留引用语境', async t => {
  const tab = await open(t, 'chatgpt');
  await tab.send('等待停止');
  await tab.page.evaluate(() => {
    document.querySelector('[data-testid="stop-button"]').hidden = true;
    const [a, b] = document.querySelectorAll('article');
    a.dataset.chatgptSearchUnitKey = 'test:user';
    a.dataset.chatgptSearchMessageIds = '1';
    const answer = b.firstElementChild;
    delete answer.dataset.messageAuthorRole;
    answer.dataset.chatgptSearchUnitKey = 'test:assistant';
    answer.dataset.chatgptSearchMessageIds = '2';
    b.querySelector('button').remove();
    b.querySelector('div > .markdown:not(details *)').innerHTML =
      '<p>正文<br>换行</p><pre><button>Copy</button><code>  缩进</code></pre><blockquote>〔建议结束-G1234〕</blockquote>';
  });
  assert.equal((await tab.evaluate({op:'read'})).status, 'waiting');
  await tab.page.evaluate(() => document.querySelector('article:last-child')
    .insertAdjacentHTML('beforeend', '<button data-testid="copy-turn-action-button">复制</button>'));
  const actual = await tab.evaluate({op:'read'});
  assert.equal(actual.count, 2);
  assert.match(actual.text, /正文\n换行\n  缩进/);
  assert.match(actual.text, /> 〔建议结束-G1234〕/);
  assert.doesNotMatch(actual.text, /内部推理|Copy/);
});

test('只能打开私有会话 URL，不接受任意站点或分享链接', async t => {
  const tab = await open(t, 'deepseek');
  for (const url of ['https://example.org/', 'https://chat.deepseek.com/share/123',
                     'https://chat.deepseek.com/a/chat/s/../admin', 'https://chatgpt.com/c/id']) {
    await assert.rejects(tab.open(url), /私人会话/);
  }
});

test('预检后才弹出登录框也应在填写主题之前拦截', async t => {
  const tab = await open(t, 'chatgpt');
  await tab.confirmReady();
  await tab.page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<button>Log in</button>'));
  await assert.rejects(tab.confirmReady(), /登录/);
  await assertSent(tab.page);
  assert.equal(await tab.page.locator('[contenteditable]').textContent(), '');
});

test('DeepSeek 先挂载空回复占位行时等待正文，不能误认用户发了第二条消息', async t => {
  const tab = await open(t, 'deepseek');
  await tab.send('等待停止');
  await tab.page.evaluate(() => {
    document.querySelector('[data-testid="stop-button"]').hidden = true;
    document.querySelector('section:last-child .ds-message').replaceChildren();
  });
  assert.equal((await tab.evaluate({op:'read'})).status, 'waiting');
  await tab.page.evaluate(() => {
    document.querySelector('section:last-child .ds-message').innerHTML = '<div class="ds-markdown">完整结论</div>';
  });
  assert.equal(await tab.read(3), '完整结论');
});

for (const event of ['scroll','resize']) {
  test('DeepSeek 后台零消息通过 '+event+' 恢复并只读回原提问一次',async t=>{
    const {tab,text}=await pendingDeepSeek(t,false);
    await tab.page.evaluate(event=>{
      const main=document.querySelector('main');
      main.querySelector('section:last-child .ds-message').innerHTML='<div class="ds-markdown">完整答案</div>';
      const rows=[...main.children];
      main.style.cssText='height:100px;overflow-y:auto';
      main.replaceChildren();
      document.body.insertAdjacentHTML('beforeend','<aside><main style="height:30px;overflow:auto"><div style="height:300px"></div></main></aside>');
      Object.defineProperty(document,'hidden',{value:true});
      (event==='scroll' ? main : window).addEventListener(event,()=>main.replaceChildren(...rows),{once:true});
      const now=Date.now;
      window.advance=ms=>{Date.now=()=>now()+ms};
    },event);
    const sample=()=>tab.evaluate({op:'read'});
    assert.equal((await sample()).reason,'prompt');
    await tab.page.evaluate(()=>advance(3100));
    assert.equal((await sample()).reason,'emptyList');
    if (event==='resize') {
      await tab.page.evaluate(()=>advance(8200));
      assert.equal((await sample()).reason,'rebound');
    }
    assert.equal(await tab.read(3),'完整答案');
    assert.equal(await tab.page.locator('aside main').evaluate(el=>el.scrollTop),0);
    await assertSent(tab.page,text);
  });
}

test('DeepSeek 空列表遇到草稿、异常正文或切换会话不误读',async t=>{
  const {tab,text}=await pendingDeepSeek(t,false);
  await tab.page.evaluate(()=>{
    document.querySelector('main').innerHTML='<div class="ds-markdown">来源不明</div>';
    document.querySelector('textarea').value='保留草稿';
  });
  const sample=()=>tab.evaluate({op:'read'});
  assert.equal((await sample()).reason,'prompt');
  await tab.page.evaluate(()=>{const now=Date.now; Date.now=()=>now()+3200});
  assert.equal((await sample()).reason,'noViewport');
  await tab.page.evaluate(()=>{
    document.querySelector('textarea').value='';
    const now=Date.now; Date.now=()=>now()+1800;
  });
  assert.equal((await sample()).reason,'unmatchedRows');
  await tab.page.evaluate(()=>history.replaceState({},'','/a/chat/s/other'));
  assert.equal((await sample()).status,'threadChanged');
  await assertSent(tab.page,text);
});

async function pendingDeepSeek(t, existing=true) {
  const tab=await open(t,'deepseek',existing);
  const text='等待停止\n完整的本轮提问\n【表情：歪头】';
  await tab.send(text);
  await tab.page.evaluate(()=>{
    document.querySelector('[data-testid="stop-button"]').hidden=true;
    document.querySelector('section:last-child .ds-message').textContent='正在分析图片';
  });
  return {tab,text};
}

test('ChatGPT 第五轮只保留第三和第五轮，两次均为四条时仍取本轮并继续',async t=>{
  const tab=await open(t,'chatgpt',true);
  const sent=['第二轮已确认','第四轮已确认','第六轮已确认'];
  await tab.send(sent[0]);
  assert.equal(await tab.read(4),'第1条完整回复，来自ChatGPT');
  assert.equal(tab.count,4);
  await tab.send(sent[1]);
  await tab.page.evaluate(()=>{
    const main=document.querySelector('main');
    while (main.childElementCount>4) main.firstElementChild.remove();
    Object.defineProperty(document,'hidden',{configurable:true,value:true});
  });
  assert.equal(await tab.read(3),'第2条完整回复，来自ChatGPT');
  assert.equal((await tab.evaluate({op:'probe',forUpload:true})).count,6);
  await tab.send(sent[2]);
  assert.equal(await tab.read(3),'第3条完整回复，来自ChatGPT');
  await assertSent(tab.page,...sent);
});

// A virtualized conversation can keep the previous pair mounted until its
// own scroller moves. The editor can be in the same scrolling container.
for (const site of ['chatgpt','deepseek']) {
  test(site+' · 后台停在旧回答时自动定位底部，只复制最新完整回答',async t=>{
    const tab=await open(t,site,true);
    const text='等待停止 仅发一次';
    await tab.send(text);
    await tab.page.evaluate(()=>{
      const main=document.querySelector('main');
      const area=document.createElement('div');
      area.style.cssText='height:160px;overflow-y:auto;overflow-anchor:none';
      main.before(area);
      area.append(main,document.querySelector('form'));
      main.style.minHeight='900px';
      const latest=Array.from(main.children).slice(-2);
      latest.forEach(el=>el.remove());
      document.querySelector('[data-testid="stop-button"]').hidden=true;
      Object.defineProperty(document,'hidden',{value:true});
      window.shown=window.copied=0;
      document.addEventListener('click',()=>window.copied++);
      area.addEventListener('scroll',()=>{
        if (area.scrollTop+area.clientHeight<area.scrollHeight-2 || window.shown) return;
        window.shown++;
        main.replaceChildren(...latest);
        const answer=main.querySelector('.ds-message > .ds-markdown,[data-message-author-role] > .markdown');
        const copy=main.querySelector('button');
        copy.disabled=true;
        setTimeout(()=>{answer.textContent='这是最新的全文';copy.disabled=false;},370);
      });
    });
    const events=[];
    assert.equal(await tab.read(4,undefined,e=>events.push(e)),'这是最新的全文');
    assert.deepEqual(await tab.page.evaluate(()=>[window.shown,window.copied]),[1,0]);
    assert.ok(events.some(e=>e.stage==='previous' && e.hidden));
    assert.doesNotMatch(JSON.stringify(events),/仅发一次|最新的全文/);
    assert.equal(tab.count,4);
    await assertSent(tab.page,text);
  });

  test(site+' · 旧历史重新挂载且条数大增，按本地轮次读取末条',async t=>{
    const tab=await open(t,site,true);
    await tab.send('本轮问题');
    await tab.page.evaluate(()=>{
      const main=document.querySelector('main');
      for(let i=0;i<8;i++) {
        const clone=main.firstElementChild.cloneNode(true);
        clone.firstElementChild.textContent='与本轮无关的旧历史';
        main.prepend(clone);
      }
    });
    assert.match(await tab.read(4),/^第1条完整回复/);
    assert.equal(tab.count,4);
    await tab.send('下一轮');
    assert.match(await tab.read(4),/^第2条完整回复/);
    assert.equal(tab.count,6);
    await assertSent(tab.page,'本轮问题','下一轮');
  });
}

test('ChatGPT 长回复操作栏只在末尾出现，自动跟到末尾后读取整条正文',async t=>{
  const tab=await open(t,'chatgpt');
  await tab.send('等待停止');
  await tab.page.evaluate(()=>{
    const main=document.querySelector('main');
    main.style.cssText='height:150px;overflow-y:auto';
    const row=main.lastElementChild;
    row.querySelector('[data-message-author-role] > .markdown').textContent='长回答全文'.repeat(600);
    const copy=row.querySelector('button');
    copy.remove();
    document.querySelector('[data-testid="stop-button"]').hidden=true;
    main.addEventListener('scroll',()=>{
      if (main.scrollTop+main.clientHeight>=main.scrollHeight-2) row.append(copy);
    });
  });
  assert.equal(await tab.read(3),'长回答全文'.repeat(600));
  await assertSent(tab.page,'等待停止');
});

test('ChatGPT 页面隐藏时保留超时阶段，不宣称已完成或泄露正文',async t=>{
  const tab=await open(t,'chatgpt');
  await tab.send('等待停止：隐藏时的例子');
  await tab.page.evaluate(()=>{
    Object.defineProperty(document,'hidden',{value:true});
    document.querySelector('[data-testid="stop-button"]').hidden=true;
    document.querySelector('main').replaceChildren();
  });
  await assert.rejects(tab.read(.4),error=>{
    assert.match(error.message,/时限.*提问.*后台.*不会自动重发/);
    assert.doesNotMatch(error.message,/隐藏时的例子/);
    return true;
  });
  await assertSent(tab.page,'等待停止：隐藏时的例子');
});

test('DeepSeek 首行卸载只剩三条时读回本轮，旧行重新挂载后仍能继续',async t=>{
  const {tab,text}=await pendingDeepSeek(t);
  await tab.page.evaluate(()=>{
    const main=document.querySelector('main');
    window.oldQuestion=main.firstElementChild;
    window.oldQuestion.remove();
    main.querySelector('section:last-child .ds-message').innerHTML='<div class="ds-markdown">第四轮完整正文</div>';
  });
  assert.deepEqual(await tab.evaluate({op:'read'}),{status:'answer',text:'第四轮完整正文',count:4});
  assert.equal(await tab.read(3),'第四轮完整正文');
  assert.equal((await tab.evaluate({op:'probe',forUpload:true})).count,4);
  await tab.page.evaluate(()=>document.querySelector('main').prepend(window.oldQuestion.cloneNode(true)));
  await tab.send('下一轮');
  assert.equal(await tab.read(4),'第2条完整回复，来自DeepSeek');
  assert.equal(tab.count,6);
  await assertSent(tab.page,text,'下一轮');
});

test('DeepSeek 仅保留本轮一问一答，多轮滚动时不能丢失读回位置',async t=>{
  const tab=await open(t,'deepseek',true);
  const sent=[];
  for (let i=1;i<=3;i++) {
    sent.push('第'+i+'次提问');
    await tab.send(sent.at(-1));
    await tab.page.evaluate(()=>{
      const main=document.querySelector('main');
      while (main.childElementCount>2) main.firstElementChild.remove();
    });
    assert.equal(await tab.read(3),'第'+i+'条完整回复，来自DeepSeek');
    assert.equal(tab.count,2+i*2);
    await assertSent(tab.page,...sent);
  }
});

test('DeepSeek 可见消息少于发送前条数时，非空识图占位仍应等待正文',async t=>{
  const tab=await open(t,'deepseek',true);
  await tab.send('先确认第二组问答');
  await tab.read(4);
  await tab.send('等待停止，第三次提问带图');
  await tab.page.evaluate(()=>{
    const main=document.querySelector('main');
    while (main.childElementCount>2) main.firstElementChild.remove();
    main.querySelector('section:last-child .ds-message').textContent='识图中';
    document.querySelector('[data-testid="stop-button"]').hidden=true;
  });
  assert.equal((await tab.readSample()).status,'waiting');
  await tab.page.evaluate(()=>{
    document.querySelector('section:last-child .ds-message').innerHTML='<div class="ds-markdown">看完了</div>';
  });
  assert.equal(await tab.read(3),'看完了');
  await assertSent(tab.page,'先确认第二组问答','等待停止，第三次提问带图');
});

test('DeepSeek 少了旧行也不能采纳被替换的历史、错误回显或额外发言',async t=>{
  const {tab,text}=await pendingDeepSeek(t);
  await tab.page.evaluate(()=>{
    const main=document.querySelector('main');
    main.firstElementChild.remove();
    main.querySelector('section:last-child .ds-message').innerHTML='<div class="ds-markdown">不可转发</div>';
    window.partial=main.innerHTML;
  });
  for (const edit of [
    ()=>document.querySelector('section:first-child .ds-message > .ds-markdown').textContent='另一段历史',
    ()=>document.querySelector('.ds-user-message').textContent='其他提问',
    ()=>document.querySelector('main').append(document.querySelector('section:nth-last-child(2)').cloneNode(true)),
    ()=>document.querySelector('section:last-child button').remove(),
  ]) {
    await tab.page.evaluate(()=>document.querySelector('main').innerHTML=window.partial);
    await tab.page.evaluate(edit);
    assert.notEqual((await tab.readSample()).status,'answer');
  }
  await assertSent(tab.page,text);
});

test('DeepSeek 原来就问过同样的话，不能把仅剩的旧问答当成新回复',async t=>{
  const tab=await open(t,'deepseek',true);
  await tab.send('先前对话');
  await tab.page.evaluate(()=>{
    document.querySelector('[data-testid="stop-button"]').hidden=true;
    document.querySelectorAll('section:nth-last-child(-n+2)').forEach(el=>el.remove());
  });
  assert.notEqual((await tab.readSample()).status,'answer');
  await assertSent(tab.page,'先前对话');
});

test('DeepSeek 生成中先核对本轮，长回答挤掉全部提问后只认同一个回复节点',async t=>{
  const tab=await open(t,'deepseek',true);
  await tab.send('等待停止');
  assert.equal((await tab.evaluate({op:'read'})).status,'busy');
  await tab.page.evaluate(()=>{
    const main=document.querySelector('main');
    while (main.childElementCount>1) main.firstElementChild.remove();
    main.querySelector('.ds-message > .ds-markdown').textContent='长回答最终正文';
    document.querySelector('[data-testid="stop-button"]').hidden=true;
  });
  assert.equal(await tab.read(3),'长回答最终正文');
  await tab.send('再接一轮');
  assert.equal(await tab.read(4),'第2条完整回复，来自DeepSeek');
  await assertSent(tab.page,'等待停止','再接一轮');
});

test('DeepSeek 提问离开后换成相同样式的另一条回答，不能沿用之前的核对结果',async t=>{
  const tab=await open(t,'deepseek',true);
  await tab.send('等待停止');
  assert.equal((await tab.evaluate({op:'read'})).status,'busy');
  await tab.page.evaluate(()=>{
    const main=document.querySelector('main');
    main.replaceChildren(main.lastElementChild.cloneNode(true));
    document.querySelector('[data-testid="stop-button"]').hidden=true;
  });
  assert.notEqual((await tab.readSample()).status,'answer');
  await assertSent(tab.page,'等待停止');
});

test('DeepSeek 重复提问先在完整顺序中确认，滚动后仅接受原节点且必须保留原文',async t=>{
  const tab=await open(t,'deepseek',true);
  // This test controls the transition itself. A timer could replace the edited reply mid-assertion.
  await tab.page.evaluate(()=>{window.holdReply=true;});
  await tab.send('先前对话');
  assert.equal((await tab.evaluate({op:'read'})).status,'busy');
  await tab.page.evaluate(()=>{
    const main=document.querySelector('main');
    while (main.childElementCount>2) main.firstElementChild.remove();
    document.querySelector('[data-testid="stop-button"]').hidden=true;
    main.querySelector('.ds-message > .ds-markdown').textContent='新的回答';
  });
  assert.equal((await tab.evaluate({op:'read'})).text,'新的回答');
  await tab.page.evaluate(()=>{
    document.querySelector('.ds-user-message').textContent='变更提问';
    document.querySelector('section').remove();
  });
  assert.notEqual((await tab.readSample()).status,'answer');
  await assertSent(tab.page,'先前对话');
});

for (const site of ['deepseek','chatgpt']) {
  test(site+' · 最小化时由本地驱动定时读，切到后台立即结束当前页面内等待',async t=>{
    const tab=await open(t,site);
    await tab.send('等待停止');
    const result=await tab.adapter.evaluate(async perform=>{
      let hidden=false;
      Object.defineProperty(document,'hidden',{configurable:true,get:()=>hidden});
      const watch=()=>perform({op:'read',watchMs:280});
      await watch();
      const previous=watch();
      hidden=true;
      document.dispatchEvent(new Event('visibilitychange'));
      const transition=await Promise.race([previous,new Promise(resolve=>setTimeout(()=>resolve(null),80))]);
      const sample=watch();
      return {released:transition?.status==='busy',sync:!sample?.then,
        hidden:sample.hidden,status:sample.status,observed:!!sample.observed};
    });
    assert.deepEqual(result,{released:true,sync:true,hidden:true,status:'busy',observed:false});
    await tab.page.evaluate(()=>{
      document.querySelector('[data-testid="stop-button"]').hidden=true;
      const body=document.querySelector('main').lastElementChild.querySelector(
        '.ds-message > .ds-markdown,[data-message-author-role] > .markdown');
      body.textContent='后台完整回答';
    });
    assert.equal(await tab.read(3),'后台完整回答');
    await assertSent(tab.page,'等待停止');
  });

  test(site+' · 只认本轮末尾的可用操作栏，出现时立即取文，短暂恢复生成时撤销候选',async t=>{
    const tab=await open(t,site,true);
    await tab.send('等待停止');
    const events=await tab.adapter.evaluate(async perform=>{
      const last=document.querySelector('main').lastElementChild;
      const stop=document.querySelector('[data-testid="stop-button"]');
      const copy=last.querySelector('button');
      const text=last.querySelector('.ds-message > .ds-markdown,[data-message-author-role] > .markdown');
      const observe=()=>perform({op:'read',watchMs:280});
      stop.hidden=true;
      copy.disabled=true;
      const disabled=await perform({op:'read'});
      if (disabled.status!=='waiting') return ['disabled',disabled.status];
      copy.disabled=false;
      copy.style.display='none';
      const initial=await observe();
      if (initial.status!=='waiting') return [initial.status];
      // The observer must wake before the next periodic check. No worker poll
      // occurs between either of these pairs of DOM changes.
      const nextFrame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(
        ()=>resolve({status:'noEvent'}))));
      const capture=observe();
      text.textContent='操作栏刚出现';
      copy.style.display='';
      const ready=await Promise.race([capture,nextFrame()]);
      const again=observe();
      stop.hidden=false;
      const reset=await Promise.race([again,nextFrame()]);
      return [initial.reason,ready.status,ready.text,reset.status];
    });
    assert.deepEqual(events,['actions','answer','操作栏刚出现','busy']);
    await tab.page.evaluate(()=>{
      const last=document.querySelector('main').lastElementChild;
      const body=last.querySelector('.ds-message > .ds-markdown,[data-message-author-role] > .markdown');
      document.querySelector('[data-testid="stop-button"]').hidden=true;
      setTimeout(()=>body.textContent='最后补上的完整正文',360);
    });
    assert.equal(await tab.read(4),'最后补上的完整正文');
    await assertSent(tab.page,'等待停止');
  });
}

test('DeepSeek 同一原页的非空识图占位和暂缺的回显只能等待，恢复完整后只读一次',async t=>{
  for (const existing of [true,false]) {
    const {tab,text}=await pendingDeepSeek(t,existing);
    assert.deepEqual(await tab.evaluate({op:'read'}),{status:'waiting',reason:'body'});
    await tab.page.evaluate(()=>{
      const user=document.querySelector('section:nth-last-child(2) .ds-user-message');
      const reply=document.querySelector('section:last-child .ds-message');
      const full=user.textContent;
      setTimeout(()=>{
        user.textContent=full.slice(0,4);
        reply.innerHTML='<div class="ds-markdown">不对应完整提问的内容</div>';
      },350);
      setTimeout(()=>{
        user.textContent=full;
        reply.innerHTML='<div class="ds-markdown ds-assistant-message-main-content">本轮最终答案</div>';
      },1550);
    });
    assert.equal(await tab.read(5),'本轮最终答案');
    await assertSent(tab.page,text);
    assert.equal(tab.count,existing?4:2);
  }
});

test('DeepSeek 回显持续不符时到原时限停止，不能采纳回复、泄露原文或重发',async t=>{
  const {tab,text}=await pendingDeepSeek(t);
  await tab.page.evaluate(()=>{
    document.querySelector('section:nth-last-child(2) .ds-user-message').textContent='外部消息';
    document.querySelector('section:last-child .ds-message').innerHTML='<div class="ds-markdown">冒充的回复</div>';
  });
  await assert.rejects(tab.read(.75),err=>{
    assert.match(err.message,/时限.*回显.*不会自动重发/);
    assert.doesNotMatch(err.message,/外部消息|完整的本轮提问|冒充的回复/);
    return true;
  });
  await assert.rejects(tab.send('不允许重发'),/变化/);
  await assertSent(tab.page,text);
});

test('DeepSeek 读回期间切换会话、刷新、额外发言和弹窗直接停止',async t=>{
  for (const [change,reason] of [
    [()=>history.pushState({},'','/a/chat/s/other'),/变化/],
    [null,/关闭|刷新/],
    [()=>document.querySelector('main').append(document.querySelector('section').cloneNode(true)),/新增消息/],
    [()=>document.body.insertAdjacentHTML('beforeend','<dialog open>确认</dialog>'),/弹窗/],
  ]) {
    const {tab}=await pendingDeepSeek(t);
    if (change) await tab.page.evaluate(change);
    else await tab.page.reload();
    let reads=0;
    const evaluate=tab.evaluate.bind(tab);
    tab.evaluate=cmd=>{
      if (cmd.op==='read') reads++;
      return evaluate(cmd);
    };
    await assert.rejects(tab.read(2),reason);
    assert.equal(reads,1);
  }
});

test('DeepSeek 和 ChatGPT 超时指出最后缺的信号，日志无正文且不再次提交', async t => {
  for (const [site,stage,detail] of [
    ['deepseek','busy',/正在生成/],
    ['deepseek','prompt',/提问/],
    ['deepseek','response',/本次回复/],
    ['deepseek','actions',/操作栏/],
    ['deepseek','body',/正文/],
    ['chatgpt','actions',/操作栏/],
  ]) {
    const tab = await open(t,site);
    await tab.send('等待停止：保密测试题');
    await tab.page.evaluate(stage=>{
      if (stage !== 'busy') document.querySelector('[data-testid="stop-button"]').hidden = true;
      const main = document.querySelector('main');
      const reply = main.lastElementChild;
      if (stage === 'prompt') main.replaceChildren();
      if (stage === 'response') reply.remove();
      if (stage === 'actions') reply.querySelector('button').remove();
      if (stage === 'body') reply.querySelector('.ds-message > .ds-markdown').textContent = '';
    },stage);
    await assert.rejects(tab.read(.35),err=>{
      assert.match(err.message,detail);
      assert.match(err.message,/时限.*不会自动重发/);
      assert.doesNotMatch(err.message,/保密测试题|流式文字|内部推理/);
      return true;
    });
    await assertSent(tab.page,'等待停止：保密测试题');
  }
});

test('ChatGPT 自动链接回显保留中文标点，下一轮沿用已核对的问答',async t=>{
  const tab=await open(t,'chatgpt');
  const topic='等待停止 [合集](https://example.org/list)，共23期';
  const echo=String.raw`等待停止 [合集]\([https://example.org/list)，共23期](https://example.org/list\)，共23期)`;
  await tab.send(topic);
  await tab.page.locator('.whitespace-pre-wrap').evaluate((el,v)=>el.textContent=v,echo);
  assert.equal((await tab.evaluate({op:'read'})).status,'busy');
  await tab.page.evaluate(()=>{
    document.querySelector('[data-testid="stop-button"]').hidden=true;
    document.querySelector('article:last-child .markdown:not(details *)').textContent='正式答案';
  });
  assert.equal(await tab.read(3),'正式答案');
  await tab.send('继续');
  assert.match(await tab.read(4),/第2条完整回复/);
  await assertSent(tab.page,topic,'继续');
});

test('ChatGPT 临时回显不符时原页复核，零宽字符、换行和全角数字按历史指纹比对',async t=>{
  const tab=await open(t,'chatgpt');
  const topic='等待停止 [合集](https://example.org/list)，共23期';
  const echo=String.raw`等待停止 [合集]\([https://example.org/list)，共２３期](https://example.org/list\)，共２３期)`;
  await tab.send(topic);
  await tab.page.evaluate(()=>{
    document.querySelector('[data-testid="stop-button"]').hidden=true;
    document.querySelector('.whitespace-pre-wrap').textContent='等待停止 [合';
    document.querySelector('article:last-child .markdown:not(details *)').textContent='完整回复';
  });
  const stages=[];
  const reading=tab.read(7,undefined,event=>stages.push(event.stage));
  await tab.page.waitForTimeout(850);
  await tab.page.locator('.whitespace-pre-wrap').evaluate((el,v)=>el.textContent=v,
    echo.replace('等待停止 ','等\u200b待\n停止\ufeff'));
  assert.equal(await reading,'完整回复');
  assert.ok(stages.includes('echoRetry'));
  assert.equal(stages.at(-1),'answer');
  await assertSent(tab.page,topic);
});

test('ChatGPT 不忽略链接目的地差异，回显诊断不带提问原文',async t=>{
  const tab=await open(t,'chatgpt');
  const topic='等待停止 https://example.org/a';
  await tab.send(topic);
  await tab.page.evaluate(()=>{
    document.querySelector('[data-testid="stop-button"]').hidden=true;
    document.querySelector('.whitespace-pre-wrap').textContent='等待停止 [https://example.org/a](https://example.org/b)';
  });
  const stages=[];
  await assert.rejects(tab.read(8,undefined,event=>stages.push(event.stage)),
    e=>/多次核对.*回显.*不会自动重发/.test(e.message) && !e.message.includes('example.org'));
  assert.ok(stages.includes('echoRetry'));
  await assertSent(tab.page,topic);
});

test('ChatGPT 同一消息 ID 重挂载可读回，更换回答 ID 立即停止',async t=>{
  for(const replace of [false,true]){
    const tab=await open(t,'chatgpt');
    await tab.send('等待停止');
    await tab.page.evaluate(()=>{
      document.querySelector('[data-message-author-role=user]').dataset.messageId='u1';
      document.querySelector('[data-message-author-role=assistant]').dataset.messageId='a1';
    });
    assert.equal((await tab.evaluate({op:'read'})).status,'busy');
    await tab.page.evaluate(change=>{
      const answer=document.querySelector('[data-message-author-role=assistant]');
      const copy=answer.cloneNode(true);
      if(change) copy.dataset.messageId='a2';
      else document.querySelector('article').remove();
      copy.querySelector('.markdown:not(details *)').textContent='最终回复';
      answer.replaceWith(copy);
      document.querySelector('[data-testid="stop-button"]').hidden=true;
    },replace);
    if(replace) await assert.rejects(tab.read(3),/消息 ID/);
    else assert.equal(await tab.read(3),'最终回复');
    await assertSent(tab.page,'等待停止');
  }
});

test('ChatGPT 已核对的一问一答按 ID 跟踪折叠后的重绘，不接受旧消息 ID',async t=>{
  const tab=await open(t,'chatgpt');
  await tab.send('等待停止 这是一段较长的提问');
  await tab.page.evaluate(()=>{
    document.querySelector('[data-message-author-role=user]').dataset.messageId='question';
    document.querySelector('[data-message-author-role=assistant]').dataset.messageId='answer';
  });
  assert.equal((await tab.evaluate({op:'read'})).status,'busy');
  await tab.page.evaluate(()=>{
    for(const row of document.querySelectorAll('article')) row.replaceWith(row.cloneNode(true));
    document.querySelector('.whitespace-pre-wrap').textContent='等待停止…';
    document.querySelector('article:last-child .markdown:not(details *)').textContent='第一条回答';
    document.querySelector('[data-testid="stop-button"]').hidden=true;
  });
  assert.equal(await tab.read(3),'第一条回答');
  await tab.send('等待停止 第二问');
  await tab.page.evaluate(()=>{
    document.querySelector('article:last-child [data-message-author-role=assistant]').dataset.messageId='answer';
  });
  await assert.rejects(tab.read(3),/消息 ID/);
  await assertSent(tab.page,'等待停止 这是一段较长的提问','等待停止 第二问');
});
