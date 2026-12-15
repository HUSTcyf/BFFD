// Scoped to a fresh Gemini app document. Never interact with the Google sign-in UI.
export function bindGemini({home, binding, path:expectedPath, archive}) {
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
  const uploads = globalThis.__bffdUploads;
  let upload;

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

  const waiting = reason => ({status:'waiting', reason});
  const excluded = 'model-thoughts,thinking-block,details,source-footnote,' + hidden;

  function hasReplyActions(reply) {
    // A code sample or an expandable thought can have its own copy button.
    const controls = Array.from(reply.querySelectorAll('button,[role="button"]'))
      .filter(el => !el.closest(excluded + ',code-block,pre,code,.markdown'));
    if (controls.some(el => el.matches('[data-test-id="copy-response-button"],.copy-button') ||
        (el.closest('message-actions') && (el.dataset.testId === 'copy-button' || /复制|copy/i.test(label(el))))))
      return true;
    // Some layouts expose only labelled buttons. Require the response's feedback and retry actions too.
    const labels = controls.map(label);
    return labels.some(s => /^(复制|复制回答|复制回复|copy|copy response)$/i.test(s)) &&
      labels.some(s => /^(答得好|答得不好|good response|bad response)$/i.test(s)) &&
      labels.some(s => /^(重做|重新生成|redo|regenerate|retry)$/i.test(s));
  }

  function read() {
    if (!sent) return {status:'changed'};
    const users = find('user-query'), replies = find('model-response');
    if (users.length > 1 || replies.length > 1) return {status:'changed'};
    if (!users.length) return waiting('prompt');
    const echo = users[0].querySelector('.query-text,user-query-content .user-query-text');
    if (!echo || !clean(echo.textContent)) return waiting('prompt');
    // Gemini prepends a visually hidden "You said …" excerpt to the actual
    // query. Drop only that heading, never accept a partial prompt match.
    const query = echo.cloneNode(true);
    if (uploads) query.querySelectorAll(uploads.cards).forEach(el=>el.remove());
    query.querySelector(':scope > h5.cdk-visually-hidden.screen-reader-user-query-label')?.remove();
    query.querySelectorAll('br').forEach(el => el.replaceWith('\n'));
    query.querySelectorAll('p,div').forEach(el => el.append('\n'));
    if (clean(query.textContent) !== clean(pending)) return {status:'changed'};
    return readBody(replies[0]);
  }

  function readBody(reply) {
    if (!reply) return waiting('response');
    if (find('[role=alert],.response-error,.error-message', reply).length) return {status:'error'};
    if (!hasReplyActions(reply)) return waiting('actions');
    let bodies = find('message-content .markdown, structured-content-container .markdown, .model-response-text .markdown', reply)
      .filter(el => !el.closest(excluded) && !el.parentElement.closest('.markdown'));
    if (!bodies.length) {
      const content = one(find('[id^="model-response-message-content"]', reply).filter(el => !el.closest(excluded)));
      if (!content) return waiting('body');
      bodies = [content];
    }
    const links = Array.from(reply.querySelectorAll('a[href^="https://"]'))
      .filter(el => !el.closest('model-thoughts,details')).slice(0,20)
      .map(a => a.origin + a.pathname).filter(url => url.length < 256);
    const text = bodies.map(el => {
      const copy = el.cloneNode(true);
      copy.querySelectorAll('button,[role="button"],script,style,svg,message-actions,citation-chip,source-inline-chip,' + excluded)
        .forEach(node => node.remove());
      globalThis.__bffdRenderer?.math(copy);
      copy.querySelectorAll('br').forEach(node => node.replaceWith('\n'));
      copy.querySelectorAll('pre,code,blockquote').forEach(node=>{
        if (/【表情[：:]/.test(node.textContent))
          node.textContent = '\n> ' + node.textContent.trim().replace(/\n/g,'\n> ') + '\n';
      });
      copy.querySelectorAll('p,li,div,pre').forEach(node => node.append('\n'));
      return copy.textContent.trim();
    }).join('\n').trim();
    return text ? {status:'answer', text, links, count:2} : waiting('body');
  }

  const perform = request => {
    // Gemini 可能将 /app 转到首页。只在没有编辑器和对话的官网落地页识别地区提示。
    if (request.op === 'probe' && !sent && location.origin === home &&
        /^\/(?:(?:u\/\d+\/)?app\/?)?$/.test(location.pathname) &&
        !find(rows + ',[contenteditable="true"],textarea').length &&
        /Gemini\s*(?:目前不支持[你您]所在的地区|(?:is not|isn['’]t) (?:currently |yet )?(?:supported|available) in your (?:country|region|location))/i.test(document.body?.innerText || ''))
      return {status:'region'};
    const status = guard();
    if (status) return {status};
    if (request.op === 'read') return read();
    if (sent || find(rows).length) return {status:'changed'};
    const editor = one(find('rich-textarea .ql-editor[contenteditable="true"],' +
      'input-area-v2 [contenteditable="true"][role="textbox"]').filter(el => !el.closest('nav,aside,' + rows)));
    if (!editor) return {status:'missing'};
    const locked = disabled(editor);
    if (locked && !(request.op==='canSend' && upload && editor===editing)) return {status:'missing'};
    // Google loads its account control separately, sometimes seconds after the editor.
    if (!find(account).length) return {status:request.op === 'probe' ? 'accountPending' : 'login'};
    const area = editor.closest('input-area-v2,input-area,form,.input-area-container');
    if (!area) return {status:'missing'};
    const existing = find(uploads ? uploads.cards+','+uploads.remove :
      'file-preview,upload-file-preview,attachment-chip,[data-test-id="file-preview"],.attachment-preview');
    if (existing.some(el=>!upload || !area.contains(el)) ||
        (!upload && (uploads?.inputs(area) || Array.from(area.querySelectorAll('input[type=file]'))).some(n => n.files.length)) ||
        editor.querySelector('img,video,audio,[contenteditable="false"]')) return {status:'draft'};
    const current = clean(editor.innerText);
    if (request.op === 'probe') return {status: current ? 'draft' : 'ready', count:0,
      ...(request.forUpload && {uploads:!!uploads})};
    if (request.op === 'fill' || request.op === 'fillFiles') {
      if (current || pending || !clean(request.text) || request.count !== 0) return {status:'draft'};
      if (request.op==='fillFiles') {
        upload = uploads?.prepare(area,editor,request);
        if (!upload) return {status:'uploadVersion'};
        if (upload.error) return {status:upload.error};
      }
      editor.focus();
      if (document.activeElement !== editor || clean(editor.innerText) || guard()) return {status:'changed'};
      pending = request.text;
      editing = editor;
      // Let the rich-text editor handle a normal plain-text insertion, without clipboard access.
      document.execCommand('insertText', false, pending);
      if (upload && (guard() || find(rows).length || clean(editor.innerText)!==clean(pending) ||
          !upload.start())) return {status:'uploadStart'};
      return {status:clean(editor.innerText) === clean(pending) ? 'filled' : 'changed'};
    }
    if (!pending || editor !== editing || current !== clean(pending)) return {status:'changed'};
    const fileStatus = upload?.check(area,request.op==='submit');
    if (fileStatus) return {status:fileStatus};
    if (locked) return {status:'uploading'};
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
    upload = null;
    send.click();
    return {status:'sent'};
  };
  if (archive) {
    // Only compare a saved public review with its original topic. Do not
    // return the question, the reply or any links from the user's account.
    if (location.origin!==home || initial!==expectedPath || !/^\/(?:u\/\d+\/)?app\/[A-Za-z0-9_-]{1,128}$/.test(initial))
      return {status:'changed'};
    const user=one(find('user-query')), reply=one(find('model-response'));
    if (!user || !reply) return {status:'loading'};
    const prompt=clean(user.querySelector('.query-text,user-query-content .user-query-text')?.textContent);
    if (!prompt) return {status:'loading'};
    if (!archive.topic || !prompt.includes(clean(archive.topic)) || !prompt.includes('点评')) return {status:'different'};
    const result=readBody(reply);
    if (result.status!=='answer') return {status:'loading'};
    return {status: result.text===archive.review ? 'matched' : 'different'};
  }
  if (!binding) return perform;
  if (location.origin !== home) return false;
  globalThis.__bffd = {binding, perform};
  return true;
}
