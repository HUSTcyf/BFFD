// Scoped to a fresh Gemini app document. Never interact with the Google sign-in UI.
export function bindGemini({home, binding, path:expectedPath, archive, sticker, leaving, cleanup}) {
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
  let sawBusy=false, stable, nudges=0, nextNudge=Date.now()+8000;

  function guard() {
    if (location.origin !== home || location.username || location.password ||
        !(sticker || (leaving || archive?.recover) && initial.includes("/app/") ? /^\/(?:u\/\d+\/)?app\/[A-Za-z0-9_-]{1,128}$/ : /^\/(?:u\/\d+\/)?app$/).test(initial)) return 'changed';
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
    const toolbar=reply.querySelector('message-actions,model-response-actions,response-actions');
    if (toolbar && !toolbar.closest(excluded+',code-block,pre,code,.markdown') &&
        controls.some(el=>toolbar.contains(el) && /^(复制|copy|thumb_up|thumb_down|like|dislike|good-response|bad-response)/i.test(
          el.dataset.testId || el.querySelector('mat-icon')?.textContent || label(el)))) return true;
    const labels = controls.map(label);
    return labels.some(s => /^(复制|复制回答|复制回复|copy|copy response)$/i.test(s)) &&
      labels.some(s => /^(答得好|答得不好|good response|bad response)$/i.test(s)) &&
      labels.some(s => /^(重做|重新生成|redo|regenerate|retry)$/i.test(s));
  }

  function matchesPrompt() {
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
    return {reply:replies[0],matched:true};
  }

  function read() {
    const match=matchesPrompt();
    if (!match.matched) return match;
    return sticker ? readImage(match.reply) : {...readBody(match.reply),echo:true};
  }

  // A generated image may be the entire response. Never take the attachment,
  // an avatar, a search thumbnail or an arbitrary URL from the page.
  async function readImage(reply,options=sticker) {
    if (!reply) return waiting('response');
    if (find('[role=alert],.response-error,.error-message',reply).length) return {status:'error'};
    const generated='generated-image,generated-image-container,image-generation,generated-image-card,'+
      '[data-test-id*="generated-image"],[data-testid*="generated-image"],.generated-image,.image-generation-container';
    const images=find('img',reply).filter(el=>{
      if (el.closest(excluded+',a,source-card,search-result') || !el.complete ||
          Math.min(el.naturalWidth,el.naturalHeight)<384) return false;
      return el.closest(generated) || /generated image|生成的图|生成图片/i.test(el.alt) ||
        /^https:\/\/[a-z0-9-]+\.googleusercontent\.com\/gg(?:[-/])/.test(el.currentSrc);
    });
    if (images.length>1) return {status:'multipleImages'};
    const img=one(images);
    if (!img) return waiting(hasReplyActions(reply) ? 'noImage' : 'image');
    // Image-only turns can finish without any text toolbar. Require the
    // actual decoded output, no stop button, and a stable source over time.
    if (img.closest('[aria-busy=true],[data-state=loading]')) return waiting('image');
    const source=img.currentSrc || img.src;
    const prev=globalThis.__bffdPreviewImage;
    if (prev?.img!==img || prev.source!==source) {
      globalThis.__bffdPreviewImage={img,source,since:Date.now()};
      return waiting('decode');
    }
    if (Date.now()-prev.since<1200) return waiting('decode');
    const width=img.naturalWidth, height=img.naturalHeight;
    const info={width,height};
    // Only trust model labels in the UI, never an assistant's own prose.
    const model=Array.from(reply.querySelectorAll('[data-model-name],.model-name,[data-test-id*="model-name"],[aria-label]'))
      .filter(el=>!el.closest('.markdown,model-thoughts,details'))
      .map(el=>el.getAttribute('data-model-name') || label(el))
      .map(s=>s.match(/\bNano Banana (?:3|2(?: Lite)?|Pro)\b/i)?.[0]).find(Boolean);
    if (model) info.model=model;
    if (!options.capture) return {status:'ready',...info};
    if (options.width!==width || options.height!==height) return waiting('image');
    const scale=Math.min(1,1024/Math.max(width,height));
    const canvas=document.createElement('canvas');
    canvas.height=Math.round(height*scale);
    const encode=bitmap=>{
      canvas.width=Math.round(width*scale);
      canvas.getContext('2d').drawImage(bitmap,0,0,canvas.width,canvas.height);
      return canvas.toDataURL('image/png').split(',')[1];
    };
    try {
      return {status:'image',...info,png:encode(img)};
    } catch { /* A displayed cross-origin image may require a CORS read. */ }
    if (/^https:\/\/lh[0-9]+\.googleusercontent\.com\/gg[-/]/.test(source)) {
      try {
        const res=await fetch(source,{mode:'cors',credentials:'omit',cache:'force-cache',
          redirect:'error',signal:AbortSignal.timeout(4500)});
        if (res.ok && /^image\/(?:png|jpeg|webp)\b/.test(res.headers.get('Content-Type'))) {
          const blob=await res.blob();
          if (blob.size<=16*1024*1024) {
            const bitmap=await createImageBitmap(blob);
            try {
              if (bitmap.width===width && bitmap.height===height && img.isConnected &&
                  img.currentSrc===source && location.pathname.replace(/\/$/,'')===initial)
                return {status:'image',...info,png:encode(bitmap)};
            } finally { bitmap.close(); }
          }
        }
      } catch { /* Use Gemini's own export if available. */ }
    }
    return {status:'unreadable',...info};
  }

  function readBody(reply) {
    if (!reply) return waiting('response');
    if (find('[role=alert],.response-error,.error-message', reply).length) return {status:'error'};
    if (reply.matches('[aria-busy=true],[data-state=streaming]') ||
        find('message-content[aria-busy=true],.response-container[aria-busy=true]',reply).length) {
      sawBusy=true;
      stable=null;
      return waiting('busy');
    }
    const actions=hasReplyActions(reply);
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
    if (!text) return waiting('body');
    if (!actions) {
      // Idle text alone is not proof. Require an explicit final state or
      // a generation -> normal composer transition for this exact echo.
      const final=reply.matches('[data-state=complete],[data-state=completed]') ||
        find('message-content[data-state=complete],message-content[data-state=completed]',reply).length;
      const ready=find('input-area-v2 button,input-area button,.input-area-container button')
        .some(el=>!el.closest(rows) && /^(发送|发送消息|发送提示词?|提交|send|send message|send prompt|submit)$/i.test(label(el)));
      if (!final && !(sawBusy && ready && !archive)) {
        stable=null;
        return waiting('actions');
      }
      if (stable?.node!==reply || stable.text!==text) stable={node:reply,text,since:Date.now()};
      if (!archive && Date.now()-stable.since<4000) return waiting('settling');
    }
    return {status:'answer', text, links, count:2};
  }

  const perform = request => {
    // Gemini 可能将 /app 转到首页。只在没有编辑器和对话的官网落地页识别地区提示。
    if (request.op === 'probe' && !sent && location.origin === home &&
        /^\/(?:(?:u\/\d+\/)?app\/?)?$/.test(location.pathname) &&
        !find(rows + ',[contenteditable="true"],textarea').length &&
        /Gemini\s*(?:目前不支持[你您]所在的地区|(?:is not|isn['’]t) (?:currently |yet )?(?:supported|available) in your (?:country|region|location))/i.test(document.body?.innerText || ''))
      return {status:'region'};
    const status = guard();
    if (request.op==='read' && request.image && sent) {
      if (status) return {status};
      const match=matchesPrompt();
      return match.matched ? readImage(match.reply,request.image) : match;
    }
    if (request.op==='read' && sent && !sticker && (!status || status==='busy')) {
      const result=status ? {status,echo:!!matchesPrompt().matched} : read();
      if (status && result.echo) sawBusy=true;
      if (result.reason!=='settling' && result.status!=='answer') stable=null;
      if (document.hidden && !status && result.status==='waiting' &&
          result.reason!=='settling' && Date.now()>=nextNudge && nudges<3) {
        nudges++;
        nextNudge=Date.now()+15000;
        const last=one(find('model-response')) || one(find('user-query'));
        last?.scrollIntoView({block:'end',behavior:'instant'});
        window.dispatchEvent(new Event('resize'));
        result.followed=true;
      }
      return {...result,hidden:document.hidden};
    }
    if (status) return {status};
    if (request.op === 'read') return read();
    if (request.op==='probe' && request.sticker && !sent && uploads) {
      const box=one(find('rich-textarea .ql-editor[contenteditable="true"],input-area-v2 [contenteditable="true"][role="textbox"]'));
      const root=box?.closest('input-area-v2,input-area,form,.input-area-container');
      if (!root) return {status:'missing'};
      return {status:'preview',route:uploads.pngProbe(root).route,
        counts:upload?.previewCounts() || uploads.previewCounts(root)};
    }
    if (sent || !leaving && find(rows).length) return {status:'changed'};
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
    if (existing.some(el=>!(leaving && el.closest(rows)) && (!upload || !area.contains(el))) ||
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
    nextNudge=Date.now()+8000;
    send.click();
    return {status:'sent'};
  };
  // Only the exact BFFD scene and a single verified original portrait on
  // the blank Gemini composer qualify. Never infer ownership from a filename.
  if (cleanup) {
    const {text,file,clear}=cleanup;
    const unknown={status:'preserved'};
    if (!uploads || !text?.startsWith('请直接生成一张正方形的无字聊天梗图，只输出这一张图。') ||
        !['dragon_full.png','whale_full.png'].includes(file?.name) || file.type!=='image/png' ||
        initial!==expectedPath || !/^\/(?:u\/\d+\/)?app$/.test(initial) || guard() ||
        document.querySelector(rows) || !find(account).length) return unknown;
    const editor=one(find('rich-textarea .ql-editor[contenteditable="true"],input-area-v2 [contenteditable="true"][role="textbox"]'));
    const area=editor?.closest('input-area-v2,input-area,form,.input-area-container');
    if (!area || disabled(editor) || editor.querySelector('img,video,audio,[contenteditable=false]')) return unknown;
    const exact=()=>editor.innerText.replace(/\r\n?/g,'\n').trim()===text.trim();
    const cards=()=>find(uploads.cards,area).filter(el=>!el.parentElement.closest(uploads.cards));
    const files=()=>uploads.inputs(area).flatMap(el=>Array.from(el.files));
    const choices=()=>find(uploads.remove+',button[aria-label*="移除"],button[aria-label*="Remove" i]',area);
    const images=()=>find('img',area).filter(el=>el.closest(uploads.cards) || /^(blob:|data:image)/.test(el.src));
    const state={status:'preserved',exact:exact(),cards:cards().length,files:files().length,
      images:images().length,buttons:choices().length,hasText:!!editor.innerText.trim()};
    if (!state.exact || state.cards>1 || state.files>1 || state.images>1 || state.buttons>1) return state;
    const card=one(cards()),img=one(images()),original=one(files()),remove=one(choices());
    const source=img?.currentSrc || img?.src;
    const attached=!!(card || img || original || remove);
    const unchanged=()=>!guard() && location.pathname.replace(/\/$/,'')===initial && !document.querySelector(rows) &&
      area.isConnected && editor.isConnected && exact() && !disabled(editor) &&
      cards().length===state.cards && one(cards())===card && files().length===state.files && one(files())===original &&
      choices().length===state.buttons && one(choices())===remove && images().length===state.images &&
      one(images())===img && (img?.currentSrc || img?.src)===source;
    return (async()=>{
      if (attached) {
        const bytes=Uint8Array.from(atob(file.data),c=>c.charCodeAt(0));
        if (original) {
          if (original.name!==file.name || original.size!==bytes.length ||
              !new Uint8Array(await original.arrayBuffer()).every((v,i)=>v===bytes[i])) return state;
          state.fileMatch=true;
        }
        if (img) {
          if (!img.complete || !img.naturalWidth || (card && !card.contains(img))) return state;
          const target=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
          try {
            if (img.naturalWidth!==target.width || img.naturalHeight!==target.height) return state;
            const ctx=new OffscreenCanvas(target.width,target.height).getContext('2d',{willReadFrequently:true});
            const pixels=node=>{
              ctx.clearRect(0,0,target.width,target.height);
              ctx.drawImage(node,0,0);
              return new Uint32Array(ctx.getImageData(0,0,target.width,target.height).data.buffer);
            };
            const expected=pixels(target);
            if (!pixels(img).every((v,i)=>v===expected[i])) return state;
            state.pixels=true;
          } finally {target.close();}
        }
        if (!state.pixels && !state.fileMatch) return state;
        if (!remove || !remove.matches('button,[role=button]') || remove.closest('a, [role=link]') ||
            remove.form && remove.type==='submit' || disabled(remove) ||
            (card ? !card.contains(remove) : !img || !remove.parentElement.contains(img))) return state;
      }
      if (!unchanged()) return unknown;
      if (!clear) return {...state,status:'verified'};
      if (!Number.isFinite(cleanup.until) || Date.now()>cleanup.until) return unknown;
      if (remove) remove.click();
      if (!editor.isConnected || !exact() || guard() || document.querySelector(rows)) return unknown;
      editor.focus();
      if (document.activeElement!==editor || !exact() || guard() || document.querySelector(rows)) return unknown;
      const range=document.createRange();
      range.selectNodeContents(editor);
      const sel=getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('delete',false);
      return {status:editor.innerText.trim() ? 'preserved' : 'removed'};
    })().catch(()=>state);
  }
  if (leaving) {
    const last=find(rows).at(-1);
    return initial===expectedPath && (!last || last.matches('model-response') && !last.matches('[aria-busy=true]')) &&
      perform({op:'probe'}).status==='ready';
  }
  if (sticker) {
    if (initial!==expectedPath || typeof sticker.text!=='string' || !clean(sticker.text)) return {status:'changed'};
    pending=sticker.text;
    sent=true;
    const status=guard();
    return status ? {status} : read();
  }
  if (archive?.recover===true) {
    if (initial!==expectedPath || typeof archive.prompt!=='string' ||
        !archive.prompt.includes('担任特邀点评员') || !initial.includes('/app/')) return {status:'changed'};
    pending=archive.prompt;
    sent=true;
    const result=perform({op:'read'});
    // This single-shot probe cannot observe the prior streaming transition.
    // Only a final response control or explicit terminal state can qualify.
    const reply=one(find('model-response'));
    const controls=reply && result.echo ? [...reply.querySelectorAll('button,[role=button]')]
      .filter(el=>!el.closest(excluded+',.markdown,pre,code,code-block')) : [];
    return {toolbar:!!reply?.querySelector('message-actions,model-response-actions,response-actions'),
      buttons:controls.length,copy:controls.some(el=>/复制|copy/i.test(label(el))),
      status:result.status,reason:result.reason,echo:result.echo,hidden:document.hidden,
      actions:!!reply && hasReplyActions(reply),body:!!reply && !!find('message-content .markdown',reply).length,
      ...(result.status==='answer' ? {text:result.text} : {})};
  }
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
