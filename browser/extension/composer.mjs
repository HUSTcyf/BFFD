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
  const finalBody = '.ds-assistant-message-main-content';
  const rows = gpt ? roles + ',' + units : '.ds-message,.ds-user-message,' + finalBody;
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
    return !row.matches(finalBody + ',[data-role="assistant"]') &&
      !row.querySelector(finalBody + ',' + markdown + ',' + thought);
  };
  function bodyNodes(row) {
    const eligible = el => !el.closest(thought + ',' + hidden) && !el.parentElement.closest(markdown);
    const nodes = query(markdown, row).filter(eligible);
    if (gpt) return nodes;
    // New DeepSeek pages also render reasoning as .ds-markdown, sometimes
    // without a recognizable thought wrapper. Never concatenate it with the answer.
    if (row.matches(markdown) && eligible(row)) nodes.unshift(row);
    const regions = row.matches(finalBody) ? [row] : query(finalBody, row);
    if (regions.length) {
      const final = unique(regions);
      if (!final || !visible(final) || final.closest(thought)) return [];
      // A plain-text final answer may lack the styling class. Never fall back
      // to the whole row, or to the surrounding Markdown used for reasoning.
      if (!final.matches(markdown) && !final.querySelector(markdown)) return [final];
      return nodes.filter(el => final.contains(el) && visible(el));
    }
    return nodes.length === 1 ? nodes : [];
  }

  let current = path;
  let provisionalId;
  let lastCount;
  let pending;
  const uploads = globalThis.__bffdUploads;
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
    if (!reply && uploads) query(uploads.cards,copy).forEach(n=>n.remove());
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
        if (/〔(?:建议结束|轮末记忆)-|【表情[：:]/.test(el.textContent)) {
          el.textContent = '\n> ' + el.textContent.trim().replace(/\n/g, '\n> ') + '\n';
        }
      }
    }
    return clean(copy.textContent).trim();
  }

  function hasActions(row, nodes) {
    let area = row;
    if (gpt) {
      area = row.closest('article,[data-testid^="conversation-turn-"],[data-turn="assistant"],[data-turn-key]') || row;
    } else {
      // The toolbar can be a sibling of a wrapper around .ds-message. Stay
      // inside one reply, never borrow a different turn's or editor's buttons.
      for (let depth = 0; depth < 4; depth++) {
        if (area.matches('article,section,[role="article"]')) break;
        const parent = area.parentElement;
        if (!parent || parent.matches('main,body,html,nav,aside,form,dialog,[role="main"],[role="dialog"]') ||
            parent.querySelector('form,textarea,[contenteditable="true"]') ||
            query(rows, parent).some(el => !row.contains(el))) break;
        area = parent;
      }
    }
    const primary = !gpt && nodes.at(-1)?.closest(finalBody);
    const body = !gpt && (primary || nodes.at(-1));
    const actions = query(controls + ',.ds-icon-button,.ds-button', area).filter(el =>
      outside(el) && (gpt || (body && visible(el) && !el.closest('nav,aside,form,dialog,[role="dialog"]') &&
        !body.contains(el) && (body.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING))));
    if (actions.some(el => el.dataset.testid === 'copy-turn-action-button' ||
      (!gpt && /^(复制答案|复制内容|复制到剪贴板|copy answer|copy to clipboard)$/i.test(label(el))) ||
      /^(复制|复制回答|复制文本|复制回复|copy|copy (message|text|response))$/i.test(label(el)))) return true;
    if (gpt) return false;
    // CSS-only DeepSeek icons change shape. Require a single trailing cluster
    // instead of accumulating unrelated controls across the reply.
    const groups = new Map();
    for (const el of actions) {
      if (!el.matches('.ds-icon-button,.ds-button') || el.parentElement.closest('.ds-icon-button,.ds-button')) continue;
      if (!el.querySelector('svg') && !(primary && el.matches('.ds-button--iconLabelTertiary.ds-button--icon'))) continue;
      let group = el.parentElement;
      const outer = group.parentElement;
      if (group.childElementCount === 1 && outer && area.contains(outer) && !outer.contains(body)) group = outer;
      const count = (groups.get(group) || 0) + 1;
      if (count >= 3) return true;
      groups.set(group,count);
    }
    return false;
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
  const removeFile = uploads?.remove || '[aria-label="Remove file" i],[aria-label="Remove attachment" i],' +
    '[aria-label="移除文件"],[aria-label="移除附件"],[aria-label="删除附件"],[data-testid="remove-file"]';
  function attachments(area) {
    const root=uploads?.previewArea(area) || area;
    return !!root.querySelector(
      (uploads?.cards || '[data-testid^="attachment"],[data-testid="file-thumbnail"],.ds-file-card') + ',' + removeFile
    ) || !!uploads?.looseImages(root).length ||
      (uploads?.inputs(area) || query('input[type=file]', area)).some(n => n.files.length);
  }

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
      const nodes = bodyNodes(reply);
      const answer = nodes.map(el => plain(el, true)).filter(Boolean).join('\n\n');
      if (!prompt) return {status:'noPrompt'};
      if (!answer) return {status:'noAnswer'};
      if (i+2 === all.length && !hasActions(reply,nodes)) return {status:'noActions'};
      turns.push({prompt,answer});
    }
    return {status:'history', turns};
  }

  const waiting = reason => ({status:'waiting', reason});
  function read() {
    if (!pending?.sent) return {status: 'changed'};
    const all = messages();
    const added = all.slice(lastCount);
    if (!added.length) return waiting('prompt');
    const [user, reply] = added;
    if (added.length > 2 || !byUser(user)) return {status: 'changed'};
    const echo = comparable(userText(user));
    if (!echo) return waiting('prompt');
    if (echo !== comparable(pending.text)) return {status: 'changed'};
    if (!reply) return waiting('response');
    if (reply.querySelector('[role="alert"],[data-testid="error-message"]')) return {status: 'error'};
    // DeepSeek may create the row before it mounts the assistant's Markdown node.
    if (!gpt && !reply.textContent.trim() && !reply.querySelector(markdown)) return waiting('body');
    if (byUser(reply)) return {status: 'changed'};
    const nodes = bodyNodes(reply);
    if (!nodes.length) return waiting('body');
    if (!hasActions(reply,nodes)) return waiting('actions');
    const text = nodes.map(el => plain(el, true)).filter(Boolean).join('\n\n');
    return text ? {status: 'answer', text, count: all.length} : waiting('body');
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
    if (!box) return {status:'missing'};
    const locked = box.readOnly || disabled(box);
    if (locked && !(request.op==='canSend' && pending?.upload && box===pending.box))
      return {status:'missing'};
    const area = composer(box);
    const count = messages().length;
    if (request.op === 'probe' && path === '/' && count && !(request.forUpload && pending?.sent))
      return {status:'occupied'};
    const initial = draft(box);
    // Only report a category. Never send the draft, file name or a snippet
    // back to the worker. After fill the text may be our own pending prompt.
    const hasFiles = attachments(area);
    if (request.op==='verifyPngDraft') {
      const hold=request.history===true && path!=='/' && count>0 && count%2===0;
      const homeTest=!request.history && gpt && path==='/' && !count;
      if ((!hold && !homeTest) || path!==current || pending || count!==request.count ||
          !hasFiles || !initial.trim() || request.attachments?.length!==1 ||
          box.querySelector('img,video,audio,[contenteditable=false]')) return {status:'changed'};
      if (initial!==clean(request.text)) return {status:'draft',kind:'both'};
      const upload=uploads?.prepare(area,box,request);
      if (!upload || upload.error || !upload.start()) return {status:'uploadPreviewMismatch'};
      lastCount=count;
      // With an existing draft we did not see the disabled-to-enabled
      // transition. Only allow the unique circular primary (never a mic).
      const arrows=find(controls,area).filter(el=>arrow(el) &&
        el.matches('.ds-button--primary.ds-button--filled.ds-button--circle'));
      pending={text:initial,box,upload,sent:false,arrows,hold};
      return {status:'filled'};
    }
    if (request.op === 'clearHome') {
      // Only a fresh provider home. Never edit an existing conversation,
      // a page with a pending submission or anything outside the composer.
      if (path !== '/' || current !== '/' || count || pending ||
          !Number.isFinite(request.until) || Date.now() > request.until) return {status:'changed'};
      if (!initial && !hasFiles) return {status:'ready',count:0};
      if (uploads?.looseImages(uploads.previewArea(area)).length && !find(removeFile,area).length)
        return {status:'draft',kind:initial?'both':'file'};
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

    if (pending?.hold) {
      if (!['probe','history','resumePngDraft'].includes(request.op) || pending.box!==box ||
          lastCount!==count || initial!==pending.text) return {status:'changed'};
      const state=pending.upload.check(area,request.op==='resumePngDraft');
      if (state) return {status:state,...(request.checkPng===true && {preview:pending.upload.previewCounts()})};
    }
    const fill = request.op === 'fill' || request.op === 'fillFiles';
    const needsEmpty = fill || (!pending?.hold && ['probe','history'].includes(request.op));
    const hasText = needsEmpty && !!initial.trim();
    if ((hasFiles && (needsEmpty || !pending?.upload)) || hasText) {
      const kind = hasFiles ? (hasText ? 'both' : 'file') : 'text';
      if (uploads && request.op==='probe' && request.checkPng===true && request.forUpload) {
        const list=find(controls,area);
        return {status:'draft',kind,count,png:uploads.pngProbe(area),
          preview:{...uploads.previewCounts(area), arrows:list.filter(arrow).length,
            primary:list.filter(el=>arrow(el) && el.matches('.ds-button--primary')).length,
            enabled:list.filter(el=>!disabled(el) && (sendButton(el) ||
              (arrow(el) && el.matches('.ds-button--primary.ds-button--filled.ds-button--circle')))).length,
            named:list.filter(sendButton).length}};
      }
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
    if (request.op==='resumePngDraft') {
      // Only the explicit send following a checked resume may refresh the
      // agreement. Do not dispatch another file selection or drop event.
      if (!pending?.hold || !checkedHistory || request.count!==count || !Number.isFinite(request.until) ||
          Date.now()>request.until || !request.text?.startsWith('【恢复对话】')) return {status:'changed'};
      const text=clean(request.text);
      if (initial!==text) setDraft(box,text);
      if (guard() || box!==textBox() || count!==messages().length || draft(box)!==text) return {status:'changed'};
      pending.text=text;
      pending.hold=false;
      return {status:'filled'};
    }
    if (request.op === 'probe') {
      // A subsequent file can be sent in the conversation just established on this document.
      // Never reset its read cursor while checking an extension capability.
      if (request.forUpload) return {status:'ready',count,uploads:!!uploads,
        ...(uploads && request.checkPng===true && {png:uploads.pngProbe(area)})};
      if (path !== '/' && !messages().some(r => !byUser(r) && bodyNodes(r).length))
        return {status: request.history && count ? 'noAnswer' : 'missing'};
      lastCount = count;
      return {status: 'ready', count};
    }
    if (fill) {
      if (!request.text.trim()) return {status:'changed'};
      if (count !== request.count || (pending && !pending.sent)) return {status: 'changed'};
      const text = clean(request.text);
      const upload = request.op==='fillFiles' ? uploads?.prepare(area,box,request) : null;
      if (request.op==='fillFiles' && !upload) return {status:'uploadVersion'};
      if (upload?.error) return {status:upload.error};
      lastCount = count;
      pending = {
        text, box, sent: false, upload,
        arrows: find(controls, area).filter(el => arrow(el) && disabled(el)),
      };
      setDraft(box, text);
      if (upload && (guard() || box !== textBox() || messages().length !== count ||
          draft(box) !== text || !upload.start())) return {status:'uploadStart'};
      return {status: draft(box) === text ? 'filled' : 'changed'};
    }
    if (!pending || pending.sent || box !== pending.box || count !== lastCount || initial !== pending.text)
      return {status: 'changed'};
    const fileStatus = pending.upload?.check(area,request.op==='submit');
    if (fileStatus) return {status:fileStatus,
      ...(request.op==='canSend' && request.checkPng===true && {preview:pending.upload.previewCounts()})};
    if (locked) return {status:'uploading'};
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
    pending.upload = null;
    checkedHistory = undefined;
    send.click();
    return {status: guard(true) === 'changed' ? 'changed' : 'sent'};
  };
  if (!binding) return perform;
  if (location.origin !== home) return false;
  globalThis.__bffd = {binding, perform};
  return true;
}
