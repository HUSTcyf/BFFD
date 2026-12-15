// Offline-only harness. Network disabled before any provider page is created.
// Neither the test worker nor this file is loaded by the production worker.
import { pathToFileURL } from 'node:url';
import { startWorker } from './worker.mjs';
import { installMockUploads } from './upload-fixture.mjs';

export const catHome = 'https://gemini.google.com/app';
export const fakeGemini = '<!doctype html><meta charset="UTF-8"><button aria-label="Google 账号"></button>' +
  '<main></main><input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true"><p><br></p></div>' +
  '</rich-textarea><button class="send-button" aria-label="发送消息">发送</button></input-area-v2>' +
  '<script>(' + function() {
    const editor = document.querySelector('[contenteditable]');
    const send = document.querySelector('.send-button');
    window.submitted = [];
    send.onclick = () => {
      const prompt = Array.from(editor.children).every(n => n.tagName === 'P') && editor.children.length
        ? Array.from(editor.children, n => n.textContent).join('\n') : editor.innerText.trim();
      window.submitted.push(prompt);
      editor.replaceChildren();
      history.pushState({}, '', '/app/abc123');
      const main = document.querySelector('main');
      main.innerHTML = '<user-query><div class="query-text"></div></user-query><model-response>' +
        '<model-thoughts><div class="markdown">思考内容</div></model-thoughts>' +
        '<message-content><div class="markdown">还没写完</div></message-content>' +
        '<message-actions><button data-test-id="copy-button">复制</button></message-actions></model-response>';
      main.querySelector('.query-text').textContent = prompt;
      send.setAttribute('aria-label', '停止回答');
      if (prompt === '等候中') return;
      setTimeout(() => {
        send.setAttribute('aria-label', '发送消息');
        const output = main.querySelector('message-content .markdown');
        output.textContent = prompt.includes('特邀点评员')
          ? '最妙的是两个人给同一只闹钟开了两张假条，结果周一自己来上班了。'
          : '题目｜影子请病假，路灯能给它发一张有光才生效的假条吗？\n题目｜快递柜拒收迟到的昨天，该给谁发取件码？';
        if (window.checkMedia && prompt.includes('特邀点评员') && prompt.includes('【表情：'))
          output.textContent += '\n【表情：猫猫赞同】';
        if (window.checkMedia && (prompt.includes('附件只作为') ? 1 : 0) !== window.uploads.at(-1)?.items.length)
          output.textContent = '附件数量与请求不符';
        const link = document.createElement('a');
        link.href = 'https://www.bilibili.com/video/BV1T6L7esEAe/';
        output.append(link);
      }, 400);
    };
  }.toString() + ')()</script>';

function installMock() {
  const gpt = location.host === 'chatgpt.com';
  const prefix = gpt ? '/c/' : '/a/chat/s/';
  const main = document.querySelector('main');
  const form = document.querySelector('form');
  const editor = document.querySelector('textarea,[contenteditable]');
  const send = document.querySelector('[aria-disabled]');
  const stop = document.querySelector('[data-testid="stop-button"]');
  const submitted = window.submitted = [];
  function msg(role, text) {
    const parent = document.createElement(gpt ? 'article' : 'section');
    const row = document.createElement('div');
    if (gpt) row.dataset.messageAuthorRole = role;
    else row.className = 'ds-message';
    const bubble = document.createElement('div');
    if (role === 'assistant') {
      bubble.className = gpt ? 'markdown' : 'ds-markdown';
      row.innerHTML = '<details open class="ds-think"><div class="markdown ds-markdown">内部推理</div></details>';
    } else {
      bubble.className = gpt ? 'whitespace-pre-wrap' : 'ds-user-message';
    }
    bubble.textContent = text;
    row.append(bubble);
    parent.append(row);
    if (role === 'assistant') {
      const copy = document.createElement('button');
      copy.setAttribute('aria-label', gpt ? 'Copy' : '复制');
      parent.append(copy);
    }
    main.append(parent);
    return bubble;
  }
  if (location.pathname.startsWith(prefix)) {
    msg('user', '先前对话');
    msg('assistant', '不能当成新回复的旧回答');
  }
  const draft = () => gpt ? Array.from(editor.children, n => n.textContent).join('\n') : editor.value;
  form.addEventListener('input', () => send.setAttribute('aria-disabled', String(!draft().trim())));
  // One opt-in fixture simulates a site restoring a submitted prompt on a
  // different, blank tab. These origins and storage belong to the offline test.
  if (gpt && location.pathname === '/' && localStorage.offlineTransfer) {
    editor.replaceChildren(...localStorage.offlineTransfer.split('\n').map(line=>{
      const p=document.createElement('p');
      if (line) p.textContent=line;
      else p.innerHTML='<br class="ProseMirror-trailingBreak">';
      return p;
    }));
    editor.addEventListener('input', () => { if (!draft().trim()) localStorage.removeItem('offlineTransfer'); });
  }
  send.onclick = () => {
    if (send.getAttribute('aria-disabled') !== 'false') return;
    const text = draft();
    if (gpt && text.startsWith('【本轮主题】断网回填测试')) localStorage.offlineTransfer=text;
    submitted.push(text);
    if (gpt) editor.replaceChildren();
    else editor.value = '';
    send.setAttribute('aria-disabled', 'true');
    if (location.pathname === '/') history.pushState({}, '', prefix + 'offline-1');
    msg('user', text);
    stop.hidden = false;
    const answer = msg('assistant', '不完整的流式文字');
    if (window.holdReply || text.startsWith('等待停止')) return;
    const facts = '设定|周日,活动|观鸟活动在周日举行。\n事件|观鸟,九点|大家约好九点集合。';
    const marker = text.match(/〔建议结束-[DG]\w+〕/)?.[0];
    const last = text.match(/〔轮末记忆-[DG]\w+〕/)?.[0];
    const first = submitted.length === 1;
    let final = '第' + submitted.length + '条完整回复，来自' + (gpt ? 'ChatGPT' : 'DeepSeek');
    if (text.startsWith('【抽取要求】')) final = facts;
    else if (text.includes('【独立交卷】')) final = '我的判断：' + (gpt ? 'DeepSeek' : 'ChatGPT') + '\n依据：幽默的表达。';
    else if (text.includes('【公开交锋')) final = '能不能给影子批一张假条？';
    else if (text.startsWith('长文')) final = ('白鹭🌊 & <字面量>\n'.repeat(1800)) + '完卷';
    else if (first && marker) {
      final = '结论：周日九点集合。' + (gpt ? '带上铅笔。' : '带上纸。') + '\n' + marker;
      if (text.includes('记忆总结')) final += '\n' + facts;
    } else if (last) final += '\n' + last + '\n' + facts;
    if (window.checkMedia) {
      const items = window.uploads.at(-1).items;
      final = '附件 ' + items.length + ' 个，表情 ' + items.filter(file=>file.type==='image/png').length +
        ' 个\n【表情：' + (gpt ? '我接住了' : '请接招') + '】';
    }
    setTimeout(() => {
      answer.textContent = '仍会变化的短暂内容';
      stop.hidden = true;
      setTimeout(() => { answer.textContent = final; }, 320);
    }, 160);
  };
}

export async function offline(context) {
  await context.setOffline(true);
  const uploads = process.env.BFFD_TEST_UPLOADS==='1'
    ? '<script>window.checkMedia=true;(' + installMockUploads.toString() + ')()</script>' : '';
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.href === catHome) return route.fulfill({contentType: 'text/html; charset=utf-8', body: fakeGemini+uploads});
    if (!['https://chatgpt.com', 'https://chat.deepseek.com'].includes(url.origin) ||
        route.request().resourceType() !== 'document') return route.abort();
    if (url.pathname === '/c/verify-before-open' && !url.search) {
      return route.fulfill({status: 403, contentType: 'text/html; charset=utf-8',
        body: '<title>请稍候…</title><script>setTimeout(()=>location.replace("?done"),650)</script>'});
    }
    const editor = url.hostname === 'chatgpt.com'
      ? '<div contenteditable="true" id="prompt-textarea"><p><br></p></div><button type="button" aria-label="Send prompt" aria-disabled="true"></button>'
      : '<textarea id="chat-input"></textarea><div class="ds-icon-button" role="button" aria-disabled="true"><svg width="28" height="24"></svg></div>';
    return route.fulfill({contentType: 'text/html; charset=utf-8', body:
      '<!doctype html><meta charset="UTF-8"><main></main><form>' + editor +
      '<button hidden data-testid="stop-button">停止生成</button></form><script>(' +
      installMock.toString() + ')()</script>' + uploads});
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await startWorker(offline);
