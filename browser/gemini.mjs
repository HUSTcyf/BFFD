// Scoped to a fresh Gemini app document. Never interact with the Google sign-in UI.
export function bindGemini({home}) {
  const clean = value => (value || '').replace(/\s+/g, ' ').trim();
  const hidden = '[hidden],[inert],[aria-hidden="true"]';
  const visible = node => node.isConnected && !node.closest(hidden) && node.getClientRects().length &&
    getComputedStyle(node).visibility !== 'hidden' && getComputedStyle(node).opacity !== '0';
  const find = (selector, root = document) => Array.from(root.querySelectorAll(selector)).filter(visible);
  const one = items => items.length === 1 ? items[0] : null;
  const label = node => clean(node.getAttribute('aria-label') || node.getAttribute('title') || node.innerText);
  const disabled = node => node.disabled || node.getAttribute('aria-disabled') === 'true' ||
    getComputedStyle(node).pointerEvents === 'none';
  const initial = location.pathname.replace(/\/$/, '');
  const rows = 'user-query,model-response';
  const account = 'a[href^="https://accounts.google.com/SignOutOptions"],[aria-label*="Google Account"],' +
    '[aria-label*="Google 帐号"],[aria-label*="Google 账号"],[aria-label*="Google 帳戶"]';
  let path = initial;
  let pending, button, editing, sent = false;

  function guard() {
    if (location.origin !== home || location.username || location.password ||
        !/^\/(?:u\/\d+\/)?app$/.test(initial)) return 'changed';
    const now = location.pathname.replace(/\/$/, '');
    if (now !== path) {
      if (!sent || path !== initial || !now.startsWith(initial + '/') ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(now.slice(initial.length + 1))) return 'changed';
      path = now;
    }
    if (find('iframe[title*="captcha" i],iframe[src*="/recaptcha/api2/bframe"],#captcha,#challenge-form').length ||
        /unusual traffic|验证您是真人|机器人验证|试图验证|security verification/i.test(document.title)) return 'challenge';
    if (find('input[type=password],input[autocomplete="one-time-code"],a[href*="accounts.google.com/ServiceLogin"]').length ||
        find('a,button').some(el => !el.closest(rows) && /^(登录|登入|登錄|sign in|log in)$/i.test(label(el)))) return 'login';
    if (find('[role=alert],.error-message,.limit-message,.response-error,mat-snack-bar-container').some(el =>
      /使用上限|达到.{0,12}上限|超出.{0,10}限额|quota|limit|too many requests|unusual traffic/i.test(el.innerText))) return 'limited';
    const dialogs = find('dialog[open],[role=dialog],.cdk-overlay-pane [role=menu]');
    if (dialogs.length) {
      // A first-use choice can appear after submit and before the query is echoed.
      // Only the account holder can choose. Never click or close the dialog.
      if (sent && dialogs.length === 1 && find('button,[role=button]', dialogs[0])
        .some(el => /^(不关联内容应用[，,]\s*直接使用|use without (?:connecting )?content apps)$/i.test(label(el))))
        return 'appChoice';
      return 'dialog';
    }
    if (find('button,[role=button]').some(el => !el.closest(rows) &&
        /^(停止|停止回答|停止生成|停止回复|停止响应|stop|stop response|stop generating|stop streaming)$/i.test(label(el)))) return 'busy';
    return '';
  }

  function read() {
    if (!sent) return {status:'changed'};
    const users = find('user-query'), replies = find('model-response');
    if (users.length > 1 || replies.length > 1) return {status:'changed'};
    if (!users.length) return {status:'waiting'};
    const echo = users[0].querySelector('.query-text,user-query-content .user-query-text');
    if (!echo || !clean(echo.textContent)) return {status:'waiting'};
    // Gemini prepends a visually hidden "You said …" excerpt to the actual
    // query. Drop only that heading, never accept a partial prompt match.
    const query = echo.cloneNode(true);
    query.querySelector(':scope > h5.cdk-visually-hidden.screen-reader-user-query-label')?.remove();
    query.querySelectorAll('br').forEach(el => el.replaceWith('\n'));
    query.querySelectorAll('p,div').forEach(el => el.append('\n'));
    if (clean(query.textContent) !== clean(pending)) return {status:'changed'};
    const reply = replies[0];
    if (!reply) return {status:'waiting'};
    if (find('[role=alert],.response-error,.error-message', reply).length) return {status:'error'};
    if (!reply.querySelector('message-actions [data-test-id="copy-button"],message-actions button[aria-label*="复制"],' +
        'message-actions button[aria-label*="Copy"],button[data-test-id="copy-response-button"],' +
        'button.copy-button:not(code-block button)')) return {status:'waiting'};
    const bodies = find('message-content .markdown, structured-content-container .markdown, .model-response-text .markdown', reply)
      .filter(el => !el.closest('model-thoughts,thinking-block,details,source-footnote') &&
        !el.parentElement.closest('.markdown'));
    if (!bodies.length) return {status:'waiting'};
    const links = Array.from(reply.querySelectorAll('a[href^="https://"]'))
      .filter(el => !el.closest('model-thoughts,details')).slice(0,20)
      .map(a => a.origin + a.pathname).filter(url => url.length < 256);
    const text = bodies.map(el => {
      const copy = el.cloneNode(true);
      copy.querySelectorAll('button,script,style,svg,source-footnote,citation-chip,source-inline-chip,' + hidden)
        .forEach(node => node.remove());
      copy.querySelectorAll('br').forEach(node => node.replaceWith('\n'));
      copy.querySelectorAll('p,li,div,pre').forEach(node => node.append('\n'));
      return copy.textContent.trim();
    }).join('\n').trim();
    return text ? {status:'answer', text, links, count:2} : {status:'waiting'};
  }

  return request => {
    const status = guard();
    if (status) return {status};
    if (request.op === 'read') return read();
    if (sent || find(rows).length) return {status:'changed'};
    const editor = one(find('rich-textarea .ql-editor[contenteditable="true"],' +
      'input-area-v2 [contenteditable="true"][role="textbox"]').filter(el => !el.closest('nav,aside,' + rows)));
    if (!editor || disabled(editor)) return {status:'missing'};
    // Google loads its account control separately, sometimes seconds after the editor.
    if (!find(account).length) return {status:request.op === 'probe' ? 'accountPending' : 'login'};
    const area = editor.closest('input-area-v2,input-area,form,.input-area-container');
    if (!area) return {status:'missing'};
    if (find('file-preview,upload-file-preview,attachment-chip,[data-test-id="file-preview"],' +
        '[aria-label="Remove file"],[aria-label="移除文件"],.attachment-preview').length ||
        Array.from(area.querySelectorAll('input[type=file]')).some(n => n.files.length) ||
        editor.querySelector('img,video,audio,[contenteditable="false"]')) return {status:'draft'};
    const current = clean(editor.innerText);
    if (request.op === 'probe') return {status: current ? 'draft' : 'ready', count:0};
    if (request.op === 'fill') {
      if (current || pending || !clean(request.text) || request.count !== 0) return {status:'draft'};
      editor.focus();
      if (document.activeElement !== editor || clean(editor.innerText) || guard()) return {status:'changed'};
      pending = request.text;
      editing = editor;
      // Let the rich-text editor handle a normal plain-text insertion, without clipboard access.
      document.execCommand('insertText', false, pending);
      return {status:clean(editor.innerText) === clean(pending) ? 'filled' : 'changed'};
    }
    if (!pending || editor !== editing || current !== clean(pending)) return {status:'changed'};
    const send = one(find('button', area).filter(b =>
      /^(发送|发送消息|发送提示词?|提交|send|send message|send prompt|submit)$/i.test(label(b))));
    if (!send || disabled(send) || send.closest('a,[role=link]')) return {status:'waiting'};
    if (request.op === 'canSend') {
      button = send;
      return {status:'enabled'};
    }
    if (request.op !== 'submit' || button !== send || !Number.isFinite(request.until) ||
        Date.now() > request.until) return {status:'changed'};
    sent = true;
    send.click();
    return {status:'sent'};
  };
}
