// Bound to one document in the extension’s isolated world. No clipboard, timers or delayed clicks.
export function bindComposer({ site, home, path, prefix, binding }) {
  const gpt = site === 'chatgpt';
  const query = (selector, parent = document) => Array.from(parent.querySelectorAll(selector));
  const unique = items => items.length === 1 ? items[0] : null;
  const hidden = '[hidden],[inert],[aria-hidden="true"]';
  const visible = el => el.isConnected && !el.closest(hidden) && el.getClientRects().length &&
    getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).opacity !== '0';
  const find = (selector, root) => query(selector, root).filter(visible);
  const clean = text => (text || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
  const comparable = text => clean(text).trim().replace(/\s+/g, ' ');
  const label = el => comparable(el.getAttribute('aria-label') || el.title ||
    el.dataset.tooltip || el.innerText);
  const controls = 'button,[role="button"]';
  const thought = 'details,.ds-think-content,.ds-think,.ds-reasoning,[data-reasoning],' +
    '[data-testid*="thinking"],[data-testid*="reasoning"]';
  const markdown = gpt ? '.markdown,[data-markdown-text-style="assistant-message"]' : '.ds-markdown';
  const roles = '[data-message-author-role="user"],[data-message-author-role="assistant"]';
  const units = '[data-chatgpt-search-message-ids][data-chatgpt-search-unit-key$=":assistant"],' +
    '[data-chatgpt-search-message-ids][data-chatgpt-search-unit-key$=":user"]';
  const rows = gpt ? roles + ',' + units : '.ds-message,.ds-user-message,.ds-assistant-message-main-content';
  const outside = el => !el.closest(markdown + ',' + thought + ',pre,code,' + hidden);
  const disabled = el => el.disabled || el.getAttribute('aria-disabled') === 'true' ||
    (!gpt && el.classList.contains('ds-button--disabled')) || getComputedStyle(el).pointerEvents === 'none';
  const textBox = () => unique(find(gpt
    ? 'textarea#prompt-textarea,#prompt-textarea[contenteditable="true"],.ProseMirror[contenteditable="true"]'
    : 'textarea#chat-input,textarea.ds-textarea,textarea[placeholder*="deepseek" i]')
    .filter(n => !n.closest(rows + ',nav,aside')));
  const messages = () => query(rows).filter(el => {
    if (el.closest('nav,aside,' + hidden)) return false;
    if (gpt && el.matches(roles)) return !el.parentElement.closest(roles);
    if (el.parentElement.closest(rows)) return false;
    if (!gpt) return true;
    if (el.querySelector(roles)) return false;
    const ids = el.dataset.chatgptSearchMessageIds.split(/[\s,\[\]"]+/).filter(Boolean);
    return new Set(ids).size === 1;
  });
  const byUser = row => {
    if (gpt) return row.dataset.messageAuthorRole === 'user' ||
      row.dataset.chatgptSearchUnitKey?.endsWith(':user');
    if (row.matches('.ds-user-message,[data-role="user"]') || row.querySelector('.ds-user-message')) return true;
    return !row.matches('.ds-assistant-message-main-content,[data-role="assistant"]') &&
      !row.querySelector(markdown + ',' + thought);
  };
  function bodyNodes(row) {
    const eligible = el => !el.closest(thought + ',' + hidden) && !el.parentElement.closest(markdown);
    const nodes = query(markdown, row).filter(eligible);
    if (gpt) return nodes;
    // New DeepSeek pages also render reasoning as .ds-markdown, sometimes
    // without a recognizable thought wrapper. Never concatenate it with the answer.
    if (row.matches(markdown) && eligible(row)) nodes.unshift(row);
    const primary = '.ds-assistant-message-main-content';
    if (row.matches(primary) || row.querySelector(primary)) return nodes.filter(el => el.closest(primary));
    return nodes.length === 1 ? nodes : [];
  }

  let current = path;
  let provisionalId;
  let lastCount;
  let pending;
  let checkedHistory;
  function guard(acceptNewId = false) {
    if (location.origin !== home || location.username || location.password) return 'changed';
    const actual = location.pathname.replace(/\/$/, '') || '/';
    const next = !gpt && actual === '/a/chat' ? '/' : actual;
    if (/^\/(auth|login|sign[_-]?in)(\/|$)/i.test(actual)) return 'login';
    if (find('#challenge-running,#challenge-stage,#challenge-form,.cf-turnstile,iframe[src*="/captcha/"],[data-testid="captcha"]').length ||
        /just a moment|请稍候|security verification|验证您是真人/i.test(document.title)) return 'challenge';
    if (next !== current) {
      if (!acceptNewId || current !== '/' || !next.startsWith(prefix)) return 'changed';
      const id = next.slice(prefix.length);
      // ChatGPT can render a local placeholder before the server assigns the
      // first conversation ID. Never pin, read or send against that placeholder.
      const local = gpt && /^local-chatgpt(?:%3[Aa]|:)([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(id);
      if (local) {
        if (provisionalId && provisionalId !== local[1]) return 'changed';
        provisionalId = local[1];
      } else {
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return 'changed';
        current = next;
        provisionalId = undefined;
      }
    } else if (provisionalId) return 'changed'; // Navigated back to the homepage.
    if (find('input[type="password"],input[autocomplete="one-time-code"],[data-testid^="login-button"]').length ||
        find(controls + ',a').some(el => !el.closest(rows) && /^(登录|登入|登录或注册|注册或登录|log in|sign in)$/i.test(label(el)))) return 'login';
    if (find('dialog[open],[role="dialog"][aria-modal="true"]').length) return 'dialog';
    if (gpt && acceptNewId && current === '/') return 'pendingThread';
    if (find('[data-testid="stop-button"],[data-is-streaming="true"],.result-streaming').length ||
        find(controls).some(el => outside(el) &&
          /^(停止|停止生成|停止回复|停止响应|stop|stop (generating|response|streaming))$/i.test(label(el)))) return 'busy';
    return '';
  }

  function draft(el) {
    if (el.tagName === 'TEXTAREA') return clean(el.value);
    const parts = Array.from(el.childNodes);
    if (parts.length && parts.every(n => n.nodeName === 'P')) {
      return clean(parts.map(p => {
        const line = p.cloneNode(true);
        line.querySelector('br.ProseMirror-trailingBreak')?.remove();
        if (line.childNodes.length === 1 && line.firstChild.nodeName === 'BR') return '';
        query('br', line).forEach(br => br.replaceWith('\n'));
        return line.textContent;
      }).join('\n'));
    }
    return clean(el.innerText).replace(/\n$/, '');
  }

  function setDraft(box, text) {
    if (box.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(box, text);
    } else {
      box.replaceChildren(...text.split('\n').map(line => {
        const p = document.createElement('p');
        if (line) p.textContent = line;
        else p.append(document.createElement('br'));
        return p;
      }));
    }
    box.dispatchEvent(new InputEvent('input', {bubbles:true,
      inputType:text ? 'insertText' : 'deleteContentBackward',data:text || null}));
  }

  function plain(node, reply) {
    // Preserve soft line breaks, code indentation and the context of quoted
    // markers. A quoted example must never count as this site's closing vote.
    const copy = node.cloneNode(true);
    query([controls, thought, hidden, 'script,style,svg,noscript,.sr-only'].join(','), copy)
      .forEach(n => n.remove());
    query('br', copy).forEach(n => n.replaceWith('\n'));
    query('pre', copy).forEach(n => { n.textContent = (n.querySelector('code') || n).textContent; });
    query('p,div,h1,h2,h3,h4,h5,h6,li,pre,blockquote,tr', copy).forEach(el => {
      if (!el.textContent.endsWith('\n')) el.append('\n');
    });
    query('td,th', copy).forEach(el => el.append('\t'));
    if (reply) {
      for (const el of query('code,pre,blockquote', copy)) {
        if (/〔(?:建议结束|轮末记忆)-/.test(el.textContent)) {
          el.textContent = '\n> ' + el.textContent.trim().replace(/\n/g, '\n> ') + '\n';
        }
      }
    }
    return clean(copy.textContent).trim();
  }

  function hasActions(row) {
    let area = row;
    if (gpt) {
      area = row.closest('article,[data-testid^="conversation-turn-"],[data-turn="assistant"],[data-turn-key]') || row;
    } else if (!row.parentElement.matches('main,body') && query(rows, row.parentElement)
        .every(el => row.contains(el))) {
      area = row.parentElement;
    }
    const main = '.ds-assistant-message-main-content';
    const primary = !gpt && (row.matches(main) ? row : row.querySelector(main));
    const actions = query(controls + ',.ds-icon-button,.ds-button', area).filter(el =>
      outside(el) && (!primary || (!primary.contains(el) &&
        (primary.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING))));
    return actions.some(el => el.dataset.testid === 'copy-turn-action-button' ||
      /^(复制|复制回答|复制文本|复制回复|copy|copy (message|text|response))$/i.test(label(el))) ||
      (!gpt && actions.filter(el => el.matches('.ds-icon-button,.ds-button') &&
        (el.querySelector('svg') || (primary && el.matches(
          '.ds-button.ds-button--iconLabelTertiary.ds-button--icon.ds-button--capsule'))) &&
        !el.parentElement.closest('.ds-icon-button,.ds-button')).length >= 3);
  }

  const sendButton = el => /^(发送|发送消息|发送提示词?|send|send message|send prompt)$/i.test(label(el)) ||
    (!label(el) && ['send-button', 'composer-submit-button'].includes(el.dataset.testid));
  // DeepSeek's newer circular primary action toggles a CSS class only. The
  // neighbouring mic also contains an SVG. Never treat every icon as submit.
  const arrow = el => !gpt && !label(el) && el.matches('[role="button"]') &&
    el.matches('.ds-icon-button[aria-disabled],.ds-button[aria-disabled],' +
      '.ds-button.ds-button--primary.ds-button--filled.ds-button--circle') &&
    !!el.querySelector('svg') && !el.hasAttribute('aria-haspopup');
  function composer(box) {
    const form = box.closest('form');
    if (form && !form.querySelector(rows)) return form;
    let parent = box.parentElement;
    for (let i = 0; i < 7 && parent && parent !== document.body; i++, parent = parent.parentElement) {
      if (parent.querySelector(rows)) break;
      if (find(controls, parent).some(el => arrow(el) || sendButton(el))) return parent;
    }
    return box.parentElement;
  }
  const removeFile = '[aria-label="Remove file" i],[aria-label="Remove attachment" i],' +
    '[aria-label="移除文件"],[aria-label="移除附件"],[aria-label="删除附件"],[data-testid="remove-file"]';
  const attachments = area => !!area.querySelector(
    '[data-testid^="attachment"],[data-testid="file-thumbnail"],.ds-file-card,' + removeFile
  ) || query('input[type=file]', area).some(n => n.files.length);

  function userText(row) {
    return plain(row.querySelector('.whitespace-pre-wrap,.ds-user-message,.ds-message-content') || row, false);
  }

  // Read only completed question/answer pairs. Never include thought panels,
  // suggested prompts, toolbars or content from another conversation.
  function history() {
    const all = messages();
    if (!all.length || all.length % 2) return {status:'unpaired'};
    const turns = [];
    for (let i=0; i<all.length; i+=2) {
      const user = all[i], reply = all[i+1];
      if (reply.querySelector('[role="alert"],[data-testid="error-message"]')) return {status:'error'};
      if (!byUser(user) || byUser(reply)) return {status:'roleMismatch'};
      const prompt = userText(user);
      const answer = bodyNodes(reply).map(el => plain(el, true)).filter(Boolean).join('\n\n');
      if (!prompt) return {status:'noPrompt'};
      if (!answer) return {status:'noAnswer'};
      if (i+2 === all.length && !hasActions(reply)) return {status:'noActions'};
      turns.push({prompt,answer});
    }
    return {status:'history', turns};
  }

  function read() {
    if (!pending?.sent) return {status: 'changed'};
    const all = messages();
    const added = all.slice(lastCount);
    if (!added.length) return {status: 'waiting'};
    const [user, reply] = added;
    if (added.length > 2 || !byUser(user)) return {status: 'changed'};
    const echo = comparable(userText(user));
    if (!echo) return {status: 'waiting'};
    if (echo !== comparable(pending.text)) return {status: 'changed'};
    if (!reply) return {status: 'waiting'};
    if (reply.querySelector('[role="alert"],[data-testid="error-message"]')) return {status: 'error'};
    // DeepSeek may create the row before it mounts the assistant's Markdown node.
    if (!gpt && !reply.textContent.trim() && !reply.querySelector(markdown)) return {status: 'waiting'};
    if (byUser(reply)) return {status: 'changed'};
    if (!hasActions(reply)) return {status: 'waiting'};
    const text = bodyNodes(reply).map(el => plain(el, true)).filter(Boolean).join('\n\n');
    return text ? {status: 'answer', text, count: all.length} : {status: 'waiting'};
  }

  const perform = request => {
    const status = guard(request.op === 'read' && pending?.sent);
    if (status) return {status};
    if (request.op === 'read') return read();
    if (request.op === 'matchOpening') {
      // When the second provider failed before its ID was saved, compare
      // locally. Never return text from other open chats to the worker.
      const first = messages()[0];
      if (!first || !byUser(first)) return {status:'different'};
      const prompt = comparable(userText(first));
      const prefix = comparable('【本轮主题】' + request.topic + '\n\n【本次对话约定】');
      const suffix = comparable('【对方发言】\n' + request.reply);
      const matches = prompt.startsWith(prefix) && prompt.endsWith(suffix) &&
        prompt.slice(prefix.length, -suffix.length).includes(request.marker);
      return {status:matches ? 'matched' : 'different'};
    }
    const box = textBox();
    if (!box || box.readOnly || disabled(box)) return {status: 'missing'};
    const area = composer(box);
    const count = messages().length;
    if (request.op === 'probe' && path === '/' && count) return {status:'occupied'};
    const initial = draft(box);
    // Only report a category. Never send the draft, file name or a snippet
    // back to the worker. After fill the text may be our own pending prompt.
    const hasFiles = attachments(area);
    if (request.op === 'clearHome') {
      // Only a fresh provider home. Never edit an existing conversation,
      // a page with a pending submission or anything outside the composer.
      if (path !== '/' || current !== '/' || count || pending ||
          !Number.isFinite(request.until) || Date.now() > request.until) return {status:'changed'};
      if (!initial && !hasFiles) return {status:'ready',count:0};
      if (initial) setDraft(box,'');
      if (hasFiles) {
        for (const file of query('input[type=file]',area)) {
          if (!file.files.length) continue;
          file.value = '';
          file.dispatchEvent(new Event('change',{bubbles:true}));
        }
        for (const button of find(removeFile,area)) {
          if (!button.isConnected || disabled(button) || !button.matches(controls) ||
              button.type === 'submit' || button.closest('a,[role="link"]')) continue;
          if (guard() || box !== textBox() || messages().length) return {status:'changed'};
          button.click();
        }
      }
      return {status:'cleared'};
    }

    const needsEmpty = ['probe', 'history', 'fill'].includes(request.op);
    const hasText = needsEmpty && !!initial.trim();
    if (hasFiles || hasText) {
      const kind = hasFiles ? (hasText ? 'both' : 'file') : 'text';
      return {status:'draft', kind};
    }
    if (request.op === 'history') {
      if (path === '/' || count !== lastCount) return {status:'changed'};
      const snapshot = history();
      if (snapshot.status === 'history') checkedHistory ??= JSON.stringify(snapshot.turns);
      return snapshot;
    }
    // A website can replace an answer without changing the URL or row count.
    if (checkedHistory && JSON.stringify(history().turns) !== checkedHistory) return {status:'changed'};
    if (request.op === 'probe') {
      if (path !== '/' && !messages().some(r => !byUser(r) && bodyNodes(r).length))
        return {status: request.history && count ? 'noAnswer' : 'missing'};
      lastCount = count;
      return {status: 'ready', count};
    }
    if (request.op === 'fill') {
      if (!request.text.trim()) return {status:'changed'};
      if (count !== request.count || (pending && !pending.sent)) return {status: 'changed'};
      const text = clean(request.text);
      lastCount = count;
      pending = {
        text, box, sent: false,
        arrows: find(controls, area).filter(el => arrow(el) && disabled(el)),
      };
      setDraft(box, text);
      return {status: draft(box) === text ? 'filled' : 'changed'};
    }
    if (!pending || pending.sent || box !== pending.box || count !== lastCount || initial !== pending.text)
      return {status: 'changed'};
    const list = find(controls, area);
    const named = list.filter(sendButton);
    const send = unique(named.length ? named : list.filter(b => arrow(b) && pending.arrows.includes(b)));
    if (!send || disabled(send) || send.closest('a,[role="link"]')) return {status: 'waiting'};
    if (request.op === 'canSend') {
      pending.button = send;
      return {status: 'enabled'};
    }
    if (request.op !== 'submit' || pending.button !== send || !Number.isFinite(request.until) ||
        Date.now() > request.until) return {status: 'changed'};
    pending.sent = true;
    checkedHistory = undefined;
    send.click();
    return {status: guard(true) === 'changed' ? 'changed' : 'sent'};
  };
  if (!binding) return perform;
  if (location.origin !== home) return false;
  globalThis.__bffd = {binding, perform};
  return true;
}
