import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertSent, open } from './fixtures.mjs';
import { bindComposer } from '../extension/composer.mjs';
import { providers } from '../driver.mjs';
import { threadKey } from '../resume.mjs';

for (const site of Object.keys(providers)) {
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
  assert.equal((await tab.evaluate({op: 'read'})).status, 'changed');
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

test('DeepSeek 同一原页的非空识图占位和暂缺的回显只能等待，恢复完整后只读一次',async t=>{
  for (const existing of [true,false]) {
    const {tab,text}=await pendingDeepSeek(t,existing);
    assert.equal((await tab.evaluate({op:'read'})).status,'changed'); // 扩展 1.1.6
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
