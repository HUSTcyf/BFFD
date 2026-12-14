// Injected into the same isolated world as the composer. No file system access.
// Keep this function self-contained for chrome.scripting.executeScript.
export function installUploads() {
  const cards = '[data-testid^="attachment-"]:not([data-testid="attachment-button"]),' +
    '[data-testid="attachment"],[data-testid="file-thumbnail"],[data-testid="file-preview"],' +
    '[data-testid="image-thumbnail"],[data-testid="image-preview"],' +
    '[data-test-id="file-preview"],.ds-file-card,.attachment-preview,file-preview,' +
    'upload-file-preview,attachment-chip,.file-preview,[data-file-name],[data-testid="composer-file"]';
  const remove = '[aria-label="Remove file" i],[aria-label="Remove attachment" i],[aria-label="Remove image" i],' +
    '[aria-label="移除文件"],[aria-label="移除附件"],[aria-label="删除附件"],[aria-label="删除文件"],' +
    '[aria-label="移除图片"],[aria-label="删除图片"],[aria-label="移除图像"],[aria-label="删除图像"],' +
    '[data-testid="remove-file"],[data-testid="remove-attachment"],[data-testid="remove-image"]';
  const list = (root, selector) => Array.from(root.querySelectorAll(selector));
  const visible = el => el.isConnected && !el.closest('[hidden],[aria-hidden=true]') &&
    el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  function inputs(area) {
    const form = area.closest('form');
    return list(document,'input[type=file]').filter(el=>{
      if (el.closest('nav,aside,dialog,[role=dialog],[data-message-author-role],.ds-message,user-query,model-response'))
        return false;
      if (el.form && el.form!==form) return false;
      if (area.contains(el) || (form && el.form===form)) return true;
      // Some ChatGPT layouts keep the dedicated picker next to the form.
      return location.hostname==='chatgpt.com' && el.id==='upload-files' && !el.form &&
        area.querySelector('#prompt-textarea') && document.querySelectorAll('#prompt-textarea').length===1;
    });
  }
  const deepseek=location.hostname==='chat.deepseek.com';
  // DeepSeek can place its attachment strip just above the editor + buttons.
  // Never extend the picker, drop target or button lookup to this outer area.
  function previewArea(area) {
    if (!deepseek) return area;
    let root=area;
    for (let depth=0; depth<4; depth++) {
      const parent=root.parentElement;
      if (!parent || parent.matches('body,html,main,nav,aside,dialog,[role=main],[role=dialog]') ||
          parent.querySelector('.ds-message,.ds-user-message,.ds-assistant-message-main-content,.ds-markdown,'+
            'nav,aside,dialog,[role=dialog]') ||
          list(parent,'form,textarea,[contenteditable=true]').some(el=>!area.contains(el) && !el.contains(area))) break;
      root=parent;
      if (root.matches('form')) break;
    }
    return root;
  }
  const localImage = src => src.startsWith('blob:'+location.origin+'/') ||
    /^data:image\/(?:png|gif|jpe?g|webp|avif)[;,]/i.test(src);
  function background(el) {
    const url=/^url\("([^"]+)"\)$/.exec(getComputedStyle(el).backgroundImage)?.[1];
    // Do not fetch URLs supplied by the page. Only decode local blobs/data.
    return url && localImage(url) ? url : '';
  }
  // An unlabelled image is a candidate, never proof of a successful upload.
  function looseImages(area) {
    if (!deepseek && location.hostname!=='chatgpt.com') return [];
    const candidates=deepseek ? 'img,canvas,[style*="background" i]' : 'img';
    return list(area,candidates).filter(el=>{
      if (!visible(el) || el.closest(cards+',nav,aside,dialog,[role=dialog],.ds-message,.ds-user-message')) return false;
      if (el.tagName==='IMG') return localImage(el.currentSrc || el.src) ||
        (!deepseek && el.currentSrc.startsWith('data:image/')) || (el.width>=32 && el.height>=32);
      if (el.tagName==='CANVAS') return el.width===500 && el.height===500;
      return !!background(el);
    });
  }
  function previewsIn(area) {
    const found = list(area,cards).filter(el=>visible(el) && !el.parentElement.closest(cards));
    for (const button of list(area,remove).filter(visible)) {
      if (button.closest(cards)) continue;
      // A named remove action may be the only stable attribute on a file card.
      let card = button.parentElement;
      while (card && card!==area && !card.textContent.replace(button.textContent,'').trim() &&
          !card.querySelector('img,[title],[data-file-name]')) card = card.parentElement;
      if (!card || card===area || card.querySelector('textarea,[contenteditable=true]') ||
          list(card,remove).length!==1) return null;
      found.push(card);
    }
    for (const img of looseImages(area)) {
      if (!found.some(card=>card.contains(img))) found.push(img);
    }
    return found;
  }

  function pixels(image) {
    const canvas=new OffscreenCanvas(500,500);
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    ctx.drawImage(image,0,0);
    return new Uint32Array(ctx.getImageData(0,0,500,500).data.buffer);
  }
  function describe(card) {
    const copy = card.cloneNode(true);
    copy.querySelectorAll('button,[role=button],'+remove).forEach(el=>el.remove());
    const name = copy.textContent.trim();
    const values = [name,...card.innerText.split('\n'),
      ...list(copy,'span,.file-name').map(el=>el.textContent),
      ...[card,...list(card,'[title],[aria-label],[alt],[data-file-name]')].flatMap(el=>
        ['title','aria-label','alt','data-file-name'].map(k=>el.getAttribute(k)))].filter(Boolean);
    return {values:values.map(s=>s.trim()),name,thumb:card.querySelector('img')};
  }
  const matches = (input,file) => !input.accept.trim() || input.accept.split(',').some(part=>{
    const rule = part.trim().toLowerCase();
    if (rule==='*' || rule==='*/*') return true;
    if (rule.startsWith('.')) return file.name.toLowerCase().endsWith(rule);
    if (rule.endsWith('/*')) return file.type.toLowerCase().startsWith(rule.slice(0,-1));
    return file.type.toLowerCase() === rule;
  });
  const imagesOnly = el => el.accept.split(',').every(rule=>
    /^(?:image\/[\w.+*-]+|\.(?:avif|bmp|gif|heic|heif|jpe?g|png|webp))$/i.test(rule.trim()));
  function picker(area,attachments) {
    const candidates = inputs(area);
    const usable = candidates.filter(el=>!el.matches(':disabled,[aria-disabled=true],[webkitdirectory],[capture]'));
    const eligible = usable.filter(el=>(el.multiple || attachments.length===1) &&
      attachments.every(file=>matches(el,file)));
    const gpt = location.hostname==='chatgpt.com';
    const dedicated = eligible.filter(el=>gpt && el.id==='upload-files');
    const images = eligible.filter(imagesOnly);
    // ChatGPT can expose unrestricted, mixed-format and image-only pickers
    // together. Never break ties by DOM order or deliver the same files twice.
    const typed = eligible.filter(el=>el.accept.trim() &&
      !el.accept.split(',').some(rule=>['*','*/*'].includes(rule.trim())));
    let input, route, error;
    if (!candidates.length) route='drop';
    else if (!usable.length) error='uploadUnavailable';
    else if (!eligible.length) error='uploadUnsupported';
    else if (dedicated.length===1) { input=dedicated[0]; route='files'; }
    else if (eligible.length===1) { input=eligible[0]; route='single'; }
    else if (gpt && images.length===1 && !dedicated.length &&
             attachments.every(f=>f.type.toLowerCase().startsWith('image/'))) {
      input=images[0]; route='image';
    } else if (gpt && typed.length===1 && !dedicated.length && !images.length) {
      input=typed[0]; route='typed';
    } else error='uploadAmbiguous';
    return {input,route,error,candidates,usable,eligible,images,dedicated};
  }
  // Read-only capability check. No File, event, draft, attachment name or page text.
  function pngProbe(area) {
    const p=picker(area,[{name:'bffd.png',type:'image/png'}]);
    return {route:p.error || p.route, total:p.candidates.length, usable:p.usable.length,
      eligible:p.eligible.length, images:p.images.length, dedicated:p.dedicated.length,
      multiple:p.eligible.filter(el=>el.multiple).length,
      unrestricted:p.eligible.filter(el=>!el.accept.trim()).length};
  }
  // The outer DeepSeek layout contains unrelated loaders as well as the
  // preview strip. Only the actual editor, cards and file-specific signals
  // can block a send. A completed/hidden progress indicator is not active.
  const uploading='[data-state=uploading],[data-status=uploading],.uploading';
  const progress=uploading+',[aria-busy=true],[role=progressbar],progress,.ds-loading,mat-spinner,mat-progress-spinner';
  function progressInfo(area,root,previews) {
    const result={editor:0,attachment:0,other:0,hidden:0,complete:0};
    const markers=list(root,progress);
    if (root.matches(progress)) markers.push(root);
    for (const el of markers) {
      if (!visible(el) || (el.checkVisibility && !el.checkVisibility({checkOpacity:true,opacityProperty:true}))) {
        result.hidden++;
        continue;
      }
      const value=el.getAttribute('aria-valuenow');
      if (!el.matches(uploading+',[aria-busy=true]') && (el.matches('progress') && el.position===1 ||
          value && Number(value)>=Number(el.getAttribute('aria-valuemax') || 100))) {
        result.complete++;
        continue;
      }
      if (area.contains(el)) {
        result.editor++;
        continue;
      }
      // Do not inherit generic spinners or context meters from the outer
      // layout. A progress element in the attachment strip still matters.
      const inCard=previews?.some(card=>card.contains(el));
      const nearFile=previews?.some(card=>{
        const branch=el.contains(card) ? el : el.parentElement;
        return branch && !branch.contains(area) && branch.contains(card);
      });
      const label=el.getAttribute('aria-label') || el.title || '';
      if (inCard || el.matches(uploading) || /上传|upload/i.test(label) ||
          (nearFile && el.matches('[aria-busy=true],progress,[role=progressbar][aria-valuenow]')))
        result.attachment++;
      else result.other++;
    }
    return result;
  }
  // Counts only, including when the ordinary preflight stopped on a draft.
  function previewCounts(area) {
    const root=previewArea(area);
    const images=list(root,'img').filter(visible);
    const previews=previewsIn(root);
    return {outer:root!==area, cards:list(root,cards).filter(visible).length,
      remove:list(root,remove).filter(visible).length, thumbnails:images.length,
      inside:images.filter(el=>area.contains(el)).length,
      original:images.filter(el=>el.naturalWidth===500 && el.naturalHeight===500).length,
      dimensions:images.slice(0,3).map(el=>[el.naturalWidth,el.naturalHeight]),
      local:images.filter(el=>localImage(el.currentSrc || el.src)).length,
      hidden:list(root,'img').length-images.length,
      labelled:list(root,'[title$=".png" i],[alt$=".png" i],[aria-label$=".png" i]').filter(visible).length,
      backgrounds:list(root,'[style*="background" i]').filter(el=>visible(el) &&
        getComputedStyle(el).backgroundImage.includes('url(')).length,
      canvases:list(root,'canvas').filter(visible).length, previews:previews?.length ?? null,
      progress:progressInfo(area,root,previews)};
  }
  function prepare(area,box,request) {
    const {attachments,until} = request;
    const verify=request.op==='verifyPngDraft';
    if (!attachments?.length || !Number.isFinite(until) || Date.now() > until) return {error:'uploadExpired'};
    const {input,route,error}=picker(area,attachments);
    if (error) return {error};
    let sticker;
    const files = attachments.map(({name,type,data})=>{
      let bytes;
      if (Uint8Array.fromBase64) bytes = Uint8Array.fromBase64(data);
      else {
        const raw = atob(data);
        bytes = new Uint8Array(raw.length);
        for (let i=0;i<raw.length;i++) bytes[i]=raw.charCodeAt(i);
      }
      const file=new File([bytes],name,{type});
      if (type==='image/png' && bytes.length>=24 && bytes.length<=1024*1024) {
        const header=new DataView(bytes.buffer,bytes.byteOffset,24);
        if (header.getUint32(0)===0x89504e47 && header.getUint32(16)===500 && header.getUint32(20)===500)
          sticker=file;
      }
      return file;
    });
    let started, previous, stableAt, expected, verifiedImage, imageState;
    const thumbnails = new Map();
    const decoded = new Map();
    function checkSticker(img,submit) {
      if (!sticker || (img.naturalWidth ?? img.width)!==500 || (img.naturalHeight ?? img.height)!==500) return 'size';
      if (expected===undefined && !submit) {
        expected=null;
        createImageBitmap(sticker).then(bitmap=>{
          try { expected=pixels(bitmap); } finally { bitmap.close(); }
        }).catch(()=>{expected=false;});
      }
      if (expected===null) return 'decoding';
      if (!expected) return 'invalid';
      try {
        const actual=pixels(img);
        for (let i=0;i<actual.length;i++) if (actual[i]!==expected[i]) return 'different';
        return 'matched';
      } catch { return 'unreadable'; }
    }
    function start() {
      const now=picker(area,attachments);
      const root=previewArea(area);
      if (started || Date.now()>until || !area.contains(box) || now.input!==input || now.route!==route ||
          root.querySelector(cards+','+remove) || now.candidates.some(el=>el.files.length)) return false;
      const loose=looseImages(root);
      if (verify) {
        // Explicit verification of a single existing sticker. No draft edits,
        // file assignment, upload event, preview substitution or click here.
        if (!sticker || files.length!==1 || loose.length!==1) return false;
        verifiedImage=loose[0];
        started=Date.now();
        return true;
      }
      if (loose.length) return false;
      const transfer = new DataTransfer();
      for (const file of files) transfer.items.add(file);
      started = Date.now();
      if (input) {
        input.files = transfer.files;
        input.dispatchEvent(new Event('input',{bubbles:true}));
        input.dispatchEvent(new Event('change',{bubbles:true}));
        return true;
      }
      // Lazy file pickers often support dropping on the editor. Never open native dialogs.
      return !box.dispatchEvent(new DragEvent('drop',{dataTransfer:transfer,bubbles:true,cancelable:true}));
    }
    function check(current,submit) {
      if (current!==area || !started || !area.isConnected) return 'uploadFailed';
      const root=previewArea(area);
      const previews = previewsIn(root);
      const pending = !submit && !previous;
      const missing = pending ? 'waitingPreview' : 'uploadPreviewMissing';
      const alerts = list(document,'[role=alert],.upload-error,.file-error,.error-message,mat-snack-bar-container');
      const failed='[data-state="error"],[data-status="error"],.upload-error,.file-error';
      if (alerts.some(el=>visible(el) && /上传失败|不支持|无法上传|过大|超过.*限制|文件.*错误|upload failed|failed to upload|too large|unsupported|can.?t upload|not supported/i.test(el.innerText)) ||
          root.matches(failed) || root.querySelector(failed)) return 'uploadRejected';
      if (!previews) return missing;
      if (verify && (previews.length!==1 || previews[0]!==verifiedImage || root.querySelector(cards+','+remove)))
        return 'uploadPreviewChanged';
      for (const el of inputs(area)) {
        if (el.files.length && (el!==input || el.files.length!==files.length ||
            files.some((f,i)=>el.files[i]!==f))) return 'uploadPreviewChanged';
      }
      if (previews.length>files.length || (previous && previous.some((card,i)=>card!==previews[i])))
        return 'uploadPreviewChanged';
      const busy=progressInfo(area,root,previews);
      if (busy.editor || busy.attachment) {
        stableAt = null;
        return submit ? 'uploadFailed' : 'uploading';
      }
      if (previews.length!==files.length) return missing;
      const remaining = new Set(files);
      for (const card of previews) {
        const bg=deepseek && card.tagName!=='IMG' && !card.matches(cards) && background(card);
        if (card.tagName==='IMG' || card.tagName==='CANVAS' || bg) {
          const src=bg || card.currentSrc || card.src || '';
          if (thumbnails.has(card) && thumbnails.get(card)!==src) return 'uploadPreviewChanged';
          if (bg && !decoded.has(card)) {
            if (submit) return 'uploadPreviewChanged';
            const image=new Image();
            image.src=bg;
            decoded.set(card,image);
          }
          const image=bg ? decoded.get(card) : card;
          if (image.tagName==='IMG' && (!image.complete || !image.naturalWidth)) return missing;
          thumbnails.set(card,src);
          imageState=checkSticker(image,submit);
          if (pending && imageState==='decoding') return 'uploading';
          if (imageState!=='matched' || !remaining.delete(sticker)) return 'uploadPreviewMismatch';
          continue;
        }
        const {values,name,thumb} = describe(card);
        const matched = files.filter(file=>values.includes(file.name));
        if (matched.length===1 && remaining.delete(matched[0]) && !thumbnails.has(card)) continue;
        // Match all labelled files first. Any leftover must be an image with a
        // real thumbnail, even when files and images are interleaved.
        if (matched.length || name || values.some(v=>/\.[a-z0-9]{1,10}$/i.test(v))) return 'uploadPreviewMismatch';
        if (!thumb?.complete || !thumb.naturalWidth) return missing;
        if (thumbnails.has(card) && thumbnails.get(card)!==thumb.currentSrc) return 'uploadPreviewChanged';
        thumbnails.set(card,thumb.currentSrc);
      }
      if ([...remaining].some(file=>!file.type.startsWith('image/'))) return 'uploadPreviewMismatch';
      previous ??= previews;
      stableAt ??= Date.now();
      return Date.now()-stableAt >= 350 ? '' : submit ? 'uploadFailed' : 'uploading';
    }
    // Only for the bound batch. Never return DOM data, pixels or URLs.
    return {start,check,previewCounts:()=>({...previewCounts(area),imageState})};
  }
  globalThis.__bffdUploads = {cards,remove,prepare,inputs,pngProbe,looseImages,previewArea,previewCounts};
}
