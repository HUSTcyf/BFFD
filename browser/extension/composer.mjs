// Bound to one document in the extension's isolated world. No clipboard or delayed clicks.
export function bindComposer({ site, home, path, prefix, binding, archive, leaving }) {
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
  const explicitUser = row => row.matches('.ds-user-message,[data-role="user"]') || !!row.querySelector('.ds-user-message');
  const byUser = row => {
    if (gpt) return row.dataset.messageAuthorRole === 'user' ||
      row.dataset.chatgptSearchUnitKey?.endsWith(':user');
    if (explicitUser(row)) return true;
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

  // The DOM references stay in this isolated document. The local worker
  // can request a snapshot only after verifying a completed answer.
  let capture;
  function remember(reply, nodes, legacy=false) {
    const layout=[];
    capture={reply,legacy,targets:[],groups:[],inlines:new Map(),parts:[],tracks:[],cites:[]};
    const text=answerText(nodes,layout,legacy);
    capture.text=text;
    // Some widgets split the labels and tracks across separate Markdown
    // roots. Use their actual common ancestor within this one reply.
    if (capture.parts.length>1 && capture.tracks.length>1) {
      const seen=new Set();
      for (const track of capture.tracks) {
        for (let root=track.parentElement; root && root!==reply && !seen.has(root); root=root.parentElement) {
          seen.add(root);
          if (root.matches('main,body,html') || !reply.contains(root)) break;
          const parts=capture.parts.filter(p=>root.contains(p.node));
          if (parts.length<2) continue;
          const count=capture.tracks.filter(el=>root.contains(el)).length;
          if (count>=2) groupCandidate(root,parts[0].start,parts.at(-1).end,count);
        }
      }
    }
    capture.groups.sort((a,b)=>b.end-b.start-(a.end-a.start));
    for (const group of capture.groups) {
      if (capture.targets.some(t=>t.start<group.end && t.end>group.start)) continue;
      if (layout.length>=512) break;
      capture.targets.push(group);
      layout.push(['card',group.start,group.end]);
    }
    capture.targets.sort((a,b)=>a.start-b.start || b.end-a.end);
    capture.targets=capture.targets.filter((target,i,all)=>
      !all.slice(0,i).some(other=>other.end>target.start)).slice(0,6);
    return text ? {status:'answer',text,...(layout.length && {layout})} : {status:'noAnswer'};
  }

  // A track label and its value may be separate paragraphs. Count actual
  // tracks, not paragraphs, and avoid absorbing surrounding answer sections.
  function groupCandidate(root,start,end,count) {
    if (end<=start || end-start>160*(count+2) ||
        root.querySelector('table,pre,blockquote,form,textarea,[contenteditable=true]')) return;
    capture.groups.push({root,start,end});
  }

  function rendered() {
    const renderer=globalThis.__bffdRenderer;
    if (!renderer || !capture || guard() || !capture.reply.isConnected ||
        capture.text!==answerText(bodyNodes(capture.reply),undefined,capture.legacy)) return {status:'changed'};
    const {reply,targets,text}=capture;
    if (pending && (!pending.sent || !accepted || messages().at(-1)!==reply)) return {status:'changed'};
    const frames=[];
    let budget=400000;
    for (const {root,start,end} of targets) {
      if (!reply.contains(root)) continue;
      try {
        const item=renderer.frame(root,text,start,end,capture.inlines);
        if (!item || (budget-=JSON.stringify(item).length)<0) continue;
        frames.push(item);
      } catch { /* Unavailable decoration must not cost the text. */ }
    }
    return {status:'snapshot',text,frames,hidden:document.hidden};
  }

  // A separate, read-only invocation on a known conversation. Never inspect
  // the questions, touch the composer or disturb a live send/read binding.
  async function readArchive({texts,move,top,reveal}) {
    const status=guard();
    if (status || path==='/') return {status:status || 'changed'};
    const all=messages();
    if (!all.length) return {status:'loading'};
    let area=all[0].parentElement;
    for (;area;area=area.parentElement) {
      if (!area.contains(all.at(-1)) || area.closest(rows+',nav,aside,form,dialog,pre,code')) continue;
      if (area===document.scrollingElement ? !all[0].closest('main,[role="main"]') :
          !/^(auto|scroll|overlay)$/.test(getComputedStyle(area).overflowY)) continue;
      if (area.clientHeight && area.scrollHeight>area.clientHeight+2) break;
    }
    const before=area?.scrollTop ?? 0;
    if (move) {
      if (area) {
        const reverse=getComputedStyle(area).flexDirection==='column-reverse';
        const dest=move==='bottom' ? (reverse ? 0 : area.scrollHeight) :
          move==='up' ? before-area.clientHeight*.82 : top;
        if (Number.isFinite(dest)) area.scrollTo({top:dest,behavior:'instant'});
        if (document.hidden && area.scrollTop!==before)
          (area===document.scrollingElement ? document : area).dispatchEvent(new Event('scroll'));
      }
      return {status:'moved',before,changed:!!area && area.scrollTop!==before};
    }
    const items=[];
    const compact=s=>s.replace(/[\s\u200b\ufeff]+/gu,'');
    const targets=texts.map(compact);
    let budget=2000000;
    for (const reply of all) {
      if (byUser(reply) || reply.querySelector('[role="alert"],[data-testid="error-message"]')) continue;
      const nodes=bodyNodes(reply);
      const publicText=legacy=>answerText(nodes,undefined,legacy)
        .replace(/\n〔(?:建议结束|轮末记忆)-[A-Za-z0-9]+〕[\s\S]*$/u,'').trimEnd();
      let body=publicText(false), legacy=false;
      if (!targets.includes(compact(body)) && reply.querySelector('math annotation')) {
        legacy=true;
        body=publicText(true);
      }
      const key=compact(body), index=targets.indexOf(key);
      if (!key || index<0 || targets.lastIndexOf(key)!==index) continue;
      if (reveal!==undefined && index!==reveal) continue;
      const {layout=[]}=remember(reply,nodes,legacy);
      if (reveal===index) {
        const track=capture.tracks[0];
        if (area && track) {
          const y=track.getBoundingClientRect().top-(area===document.scrollingElement ? 0 : area.getBoundingClientRect().top);
          area.scrollTo({top:before+y-area.clientHeight*.4,behavior:'instant'});
        }
        return {status:'moved',before};
      }
      if (capture.cites.length) await resolveCites(body.length);
      const valid=layout.filter(h=>h[2]<=body.length);
      const frames=capture.targets.length ? (rendered().frames || []).filter(f=>f.end<=body.length) : [];
      if ((budget-=JSON.stringify(frames).length)<0) break;
      items.push({index,layout:valid,frames,...(body!==texts[index] && {body})});
    }
    return {status:'archive',items};
  }

  // Only source markers in this answer are eligible. Numbers in prose,
  // code, and unrelated links never acquire a destination.
  function source(el) {
    const link=el.closest('a[href]') || el.querySelector('a[href]') || el;
    const href=link.getAttribute('href') || el.dataset.url || el.dataset.href;
    if (!/^https?:\/\/[^\s\\]+$/i.test(href) || href.length>2048) return;
    let url;
    try { url=new URL(href); } catch { return; }
    if (url.username || url.password || url.origin===home || url.href.length>2048) return;
    const title=comparable(link.title || el.dataset.title || link.getAttribute('aria-label') || link.innerText);
    return [url.href,/^[-\[\]0-9\s]+$/.test(title) ? '' : Array.from(title).slice(0,160).join('')];
  }

  async function resolveCites(limit) {
    const {reply,cites,legacy,text}=capture;
    const until=Date.now()+2600;
    for (const {live,hint} of cites) {
      if (hint[3] || hint[2]>limit) continue;
      if (!reply.contains(live) || !live.isConnected || Date.now()>=until || guard()) break;
      // Some DeepSeek versions put the link only in the marker's hover
      // preview. Never click an outbound link or expand reasoning.
      const preview='[role="tooltip"],.ds-tooltip,.ds-popover,.ds-floating-position-wrapper';
      const before=new Set(find(preview));
      const hover=type=>live.dispatchEvent(new MouseEvent(type,{bubbles:true,view:window}));
      try {
        hover('mouseover');
        const end=Math.min(until,Date.now()+440);
        while (Date.now()<end && reply.contains(live)) {
          await new Promise(resolve=>setTimeout(resolve,70));
          const id=live.getAttribute('aria-describedby') || live.getAttribute('aria-controls');
          const tip=id && document.getElementById(id);
          const roots=tip && visible(tip) ? [tip] : find(preview).filter(el=>!before.has(el));
          const links=new Set(roots.flatMap(el=>find('a[href]',el)));
          const src=source(live) || (links.size===1 && source([...links][0]));
          if (src) {
            if (reply.contains(live) && !guard() && text===answerText(bodyNodes(reply),undefined,legacy))
              hint.splice(3,2,...src);
            break;
          }
        }
      } catch { /* Leave the marker unlinked. */ }
      finally { hover('mouseout'); }
    }
    return cites.map(c=>c.hint);
  }

  // Positions refer to the filtered answer. Never export page markup.
  function collectLayout(copy, originals, raw, base, layout, formulas) {
    const offset = base - (raw.length - raw.trimStart().length);
    const end = base + raw.trim().length;
    let pos = offset;
    function walk(el, depth) {
      if (el.nodeType === Node.TEXT_NODE) { pos += clean(el.data).length; return; }
      if (el.nodeType !== Node.ELEMENT_NODE) return;
      if (layout.length >= 512 || depth > 32) { pos += clean(el.textContent).length; return; }
      const start = Math.max(base,pos);
      const live = originals.get(el);
      const formula=formulas?.get(el);
      if (formula) {
        const a=pos+formula.offset, b=a+formula.length;
        pos+=clean(el.textContent).length;
        if (live && start<=a && b<=pos && pos<=end) {
          layout.push([formula.kind,start,pos,a,b]);
          capture.inlines.set(live,[start,pos]);
        }
        return;
      }
      if (!gpt && live && live.matches('.ds-markdown-cite,[data-citation-index],sup:has(a[href]),a[href]') &&
          !live.closest('pre,code') && visible(live) && /^(?:-?[1-9]\d{0,3}|\[[1-9]\d{0,3}\])$/.test(el.textContent) &&
          (!live.matches('a') || live.matches('.ds-markdown-cite,[data-citation-index]') || source(live))) {
        pos+=el.textContent.length;
        if (pos<=end && capture.cites.length<64) {
          const hint=['cite',start,pos,...(source(live) || ['',''])];
          layout.push(hint);
          capture.cites.push({live,hint});
          capture.inlines.set(live,[start,pos]);
        }
        return;
      }
      const slot = layout.length;
      for (const child of el.childNodes) walk(child,depth+1);
      if (!live || live.closest('pre,code') && !live.matches('pre')) return;
      const stop = Math.min(end,pos);
      if (layout.length>=slot+2 && !live.matches('table,thead,tbody,tfoot,tr,th,td')) {
        const nested=layout.slice(slot);
        const bars=nested.filter(h=>h[0]==='bar').length;
        if (bars>=2 && !nested.some(h=>h[0]==='card' || h[0]==='table'))
          groupCandidate(live,start,stop,bars);
      }
      if (el===copy || !visible(live)) return;
      let kind = el.localName;
      if (kind==='b') kind = 'strong';
      if (kind==='i') kind = 'em';
      if (kind==='del') kind = 's';
      if (/^(?:h[1-6]|em|strong|s|pre|code|blockquote|ul|ol|li|table|tr|th|td)$/.test(kind)) {
        if (stop>start) {
          layout.splice(slot,0,[kind,start,stop]);
          if (kind==='table') capture?.targets.push({root:live,start,end:stop});
        }
        return;
      }
      if (!live.matches('div,span,section,figure,article,meter,progress,[role="progressbar"],[role="meter"]')) return;
      const rect = live.getBoundingClientRect();
      if (rect.width < 24) return;
      const style = getComputedStyle(live);
      const bar = live.matches('meter,progress,[role="progressbar"],[role="meter"]');
      const fill = live.firstElementChild;
      if (bar || (fill && live.childElementCount===1 && !el.textContent.trim() &&
          rect.width>60 && rect.height>=3 && rect.height<=22 && rect.width>rect.height*4)) {
        const min = Number(live.getAttribute('aria-valuemin') ?? live.min ?? 0);
        const max = Number(live.getAttribute('aria-valuemax') ?? live.max ?? 100);
        const val = live.getAttribute('aria-valuenow') ?? live.value;
        const width = fill?.getBoundingClientRect().width;
        const percent = val!=null && max>min ? (Number(val)-min)*100/(max-min) : width*100/rect.width;
        const rgb = fill && /^rgb\((\d+), (\d+), (\d+)\)$/.exec(getComputedStyle(fill).backgroundColor);
        if ((bar || rgb) && percent>=0 && percent<=100.01 && stop>=base) {
          const color = rgb ? (+rgb[1]<<16) + (+rgb[2]<<8) + +rgb[3] : null;
          capture.tracks.push(live);
          layout.push(['bar',stop,stop,Math.min(100,Math.round(percent*100)/100),color]);
        }
        return;
      }
      if (stop<=start || !el.textContent.trim()) return;
      if (rect.width>=120 && parseFloat(style.borderTopLeftRadius)>=6 &&
          (parseFloat(style.borderTopWidth)>0 || style.backgroundColor!=='rgba(0, 0, 0, 0)')) kind = 'card';
      else if (style.display==='flex' && style.flexDirection==='row' && style.justifyContent==='space-between' &&
               el.children.length===2) kind = 'row';
      else if (parseFloat(style.fontSize)>=22 && !el.childElementCount) kind = 'large';
      else return;
      layout.splice(slot,0,[kind,start,stop]);
      if (kind==='card') capture?.targets.push({root:live,start,end:stop});
    }
    walk(copy,0);
  }

  function plain(node, reply, layout, base=0, legacy=false) {
    // Preserve soft line breaks, code indentation and the context of quoted
    // markers. A quoted example must never count as this site's closing vote.
    const copy = node.cloneNode(true);
    let originals;
    if (layout && layout.length<512) {
      const live = query('*',node);
      if (live.length<=8000) originals = new Map(query('*',copy).map((el,i)=>[el,live[i]])).set(copy,node);
    }
    if (!reply && uploads) query(uploads.cards,copy).forEach(n=>n.remove());
    query([controls, thought, hidden, 'script,style,svg,noscript,.sr-only'].join(','), copy)
      .forEach(n => n.remove());
    const formulas=(!legacy || layout) && globalThis.__bffdRenderer?.math(copy,legacy);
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
    const raw = clean(copy.textContent);
    if (originals) {
      const prev = layout.length;
      try { collectLayout(copy,originals,raw,base,layout,formulas); }
      catch { layout.length = prev; } // Layout must never block the relay.
    }
    return raw.trim();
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
    const body = primary || nodes.at(-1);
    const actions = query(controls + ',.ds-icon-button,.ds-button', area).filter(el =>
      outside(el) && body && visible(el) && !disabled(el) && !el.closest('nav,aside,form,dialog,[role="dialog"]') &&
      !body.contains(el) && (body.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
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

  if (leaving) {
    const box=textBox();
    if (guard() || !box || box.readOnly || disabled(box)) return false;
    if (draft(box).trim() || attachments(composer(box))) return false;
    const last=messages().at(-1);
    return !last || !byUser(last);
  }

  function userText(row) {
    return plain(row.querySelector('.whitespace-pre-wrap,.ds-user-message,.ds-message-content') || row, false);
  }

  // ChatGPT may escape the source Markdown and autolink the URL again,
  // including adjacent punctuation. Only unwrap a duplicated destination.
  // This is a comparison candidate, never a replacement for saved or sent text.
  function restoredEcho(text) {
    if (!gpt || !text.includes('[http')) return text;
    const unescape = s => s.replace(/\\([()[\]])/g,'$1');
    const restored=text.replace(/\[(https?:\/\/(?:\\.|[^\]\\\s])+)\]\((https?:\/\/(?:\\.|[^)\\\s])+)\)/g,
      (whole,label,url)=>unescape(label)===unescape(url) ? label : whole);
    return restored===text ? text : unescape(restored);
  }
  // Injected as a standalone function. Keep GPT prompt keys identical to
  // resume.mjs normalize() and runs.expect_reply(), without changing any text.
  const promptKeyFor = gpt
    ? text => text.normalize('NFKC').replace(/[\s\u200b\ufeff]+/gu,'')
    : comparable;
  const promptMatches=(text,key)=>!!key && (promptKeyFor(text)===key ||
    gpt && promptKeyFor(restoredEcho(text))===key);

  function answerText(nodes, layout, legacy=false) {
    let text = '';
    for (const node of nodes) {
      const sep = text ? '\n\n' : '';
      const part = plain(node,true,layout,text.length+sep.length,legacy);
      if (part && layout) capture.parts.push({node,start:text.length+sep.length,end:text.length+sep.length+part.length});
      if (part) text += sep + part;
    }
    return text;
  }

  // Only the last pair belongs to the live cursor. Older rows may mount or
  // disappear at any time. The caller advances its own counter on success.
  let accepted, anchor, latestOnly = false;
  const rowKey = row => byUser(row) ? 'Q' + comparable(userText(row)) : 'A' + answerText(bodyNodes(row));
  const messageId = row => row?.dataset.messageId ||
    row?.dataset.chatgptSearchMessageIds?.split(/[\s,\[\]"]+/).find(Boolean);
  function sameReply(all) {
    if (!anchor) return false;
    // Both IDs were observed together only after matching the submitted prompt.
    // A later render may collapse the prompt or replace both DOM elements.
    const last=all.at(-1), prev=all.at(-2);
    if (gpt && anchor.id && messageId(last)===anchor.id && !byUser(last)) {
      if (all.length===1 && !anchor.user.isConnected) return true;
      if (anchor.userId && prev && byUser(prev) && messageId(prev)===anchor.userId &&
          all.length<=anchor.length) return true;
    }
    if (all.at(-1) !== anchor.reply) return false;
    const {user,reply,id,prompt,userId} = anchor;
    return ((all.length === 1 && !user.isConnected) || (all.length === 2 && all[0] === user)) &&
      messageId(reply) === id && messageId(user)===userId && !byUser(reply) && rowKey(user) === prompt;
  }
  function uniqueTail(rows, expected) {
    const offset = expected.length - rows.length;
    if (offset < 0 || !rows.length) return false;
    const keys = rows.map(rowKey);
    const matches = start => keys.every((key,i) => key.length > 1 && key === expected[start+i]);
    if (!matches(offset)) return false;
    // A repeated question alone cannot distinguish a new reply from an old one.
    for (let i=0; i<offset; i++) if (expected[i] === keys[0] && matches(i)) return false;
    return true;
  }
  function messageCount(all = messages()) {
    if (!accepted) return latestOnly ? Math.min(all.length,2) : all.length;
    if (sameReply(all)) return rowKey(all.at(-1)) === accepted.keys[1] ? accepted.count : -1;
    if (gpt && anchor?.id && messageId(all.at(-1))!==anchor.id) return -1;
    return all.length >= 2 && uniqueTail(all.slice(-2),accepted.keys) ? accepted.count : -1;
  }

  // Follow only the conversation's own scroll container. Never click a
  // "down" icon, focus the editor, or scroll a code block / sidebar.
  function followEnd(all, state) {
    const last = all.at(-1);
    if (!last || state.moves >= 5 || Date.now() < state.nextMove) return false;
    const root = document.scrollingElement;
    for (let area=last.parentElement; area; area=area.parentElement) {
      if (!area.contains(all[0]) || area.closest(rows+',nav,aside,form,dialog,pre,code')) continue;
      if (area === root ? !last.closest('main,[role="main"]') :
          !/^(auto|scroll|overlay)$/.test(getComputedStyle(area).overflowY)) continue;
      const extent=area.scrollHeight-area.clientHeight;
      if (!area.clientHeight || extent<=2) continue;
      const end=getComputedStyle(area).flexDirection==='column-reverse' ? 0 : extent;
      if (Math.abs(end-area.scrollTop)<=2) return false;
      const before=area.scrollTop;
      area.scrollTo({top:end,behavior:'instant'});
      if (area.scrollTop===before) return false;
      state.moves=(state.moves || 0)+1;
      state.nextMove=Date.now()+500;
      // Hidden documents may defer native scroll event delivery until a
      // paint. Notify the virtual list of the new position without a frame.
      if (document.hidden) (area===root ? document : area).dispatchEvent(new Event('scroll'));
      return true;
    }
    return false;
  }

  // On a fresh binding never reconstruct missing history from the local run.
  // A pinned, draft-free history check may reveal one screen of older rows.
  let beforeReveal;
  function revealHistory(all, minRows, box) {
    if (beforeReveal && !uniqueTail(all.slice(-beforeReveal.length),beforeReveal)) return 'changed';
    if (!all.length || byUser(all.at(-1)) || (all.length >= minRows && byUser(all[0]))) return '';
    if (beforeReveal) return 'loadingHistory';
    for (let area=all[0].parentElement; area && area!==document.body; area=area.parentElement) {
      if (area.contains(box)) break;
      if (!area.contains(all.at(-1)) || !area.scrollTop || !area.clientHeight ||
          !/^(auto|scroll|overlay)$/.test(getComputedStyle(area).overflowY)) continue;
      beforeReveal = all.map(rowKey);
      area.scrollBy({top:-area.clientHeight,behavior:'instant'});
      return 'loadingHistory';
    }
    return 'historyWindow';
  }

  // Copy the final body directly into the local channel. The native copy
  // action is a completion signal only. Leave the system clipboard alone.
  function copyLatest(reply, capture=false) {
    if (reply.querySelector('[role="alert"],[data-testid="error-message"]')) return {status:'error'};
    const nodes=bodyNodes(reply);
    if (!nodes.length) return {status:'noAnswer'};
    if (!hasActions(reply,nodes)) return {status:'noActions'};
    if (capture) return remember(reply,nodes);
    const text=answerText(nodes);
    return text ? {status:'answer',text} : {status:'noAnswer'};
  }

  // Re-read just one known answer on a pinned thread. A virtual list can
  // discard either end, so don't assume an absolute index in the DOM.
  function captureHistory(prompt, earlier) {
    const all = messages();
    const key = promptKeyFor(prompt);
    const matches = all.filter(row => byUser(row) && promptMatches(userText(row),key));
    if (matches.length > 1 || !key) return {status:'changed'};
    if (!matches.length) {
      if (earlier && all.length) {
        for (let area=all[0].parentElement; area; area=area.parentElement) {
          if (!area.contains(all.at(-1)) || area.closest(rows+',nav,aside,form,dialog,pre,code')) continue;
          const root = area===document.scrollingElement;
          if (root ? !all[0].closest('main,[role="main"]') :
              !/^(auto|scroll|overlay)$/.test(getComputedStyle(area).overflowY)) continue;
          if (area.scrollHeight<=area.clientHeight+2) continue;
          const top = getComputedStyle(area).flexDirection==='column-reverse' ? -area.scrollHeight : 0;
          area.scrollTo({top,behavior:'instant'});
          if (document.hidden) (root ? document : area).dispatchEvent(new Event('scroll'));
          return {status:'loadingHistory'};
        }
      }
      return {status:'historyWindow'};
    }
    const reply = all[all.indexOf(matches[0])+1];
    if (!reply || byUser(reply)) return {status:'unpaired'};
    if (earlier) reply.scrollIntoView({block:'center',behavior:'instant'});
    if (reply === all.at(-1)) return copyLatest(reply,true);
    if (reply.querySelector('[role="alert"],[data-testid="error-message"]')) return {status:'error'};
    return remember(reply,bodyNodes(reply));
  }

  // Legacy lookup may need earlier pairs. New pinned lookups only inspect
  // the latest question and its completed answer on each original tab.
  function history() {
    const all = latestOnly ? messages().slice(-2) : messages();
    if (!all.length || all.length % 2) return {status:'unpaired'};
    const turns = [];
    for (let i=0; i<all.length; i+=2) {
      const user = all[i], reply = all[i+1];
      if (!byUser(user) || byUser(reply)) return {status:'roleMismatch'};
      const prompt = userText(user);
      if (!prompt) return {status:'noPrompt'};
      let answer;
      if (i+2===all.length) {
        const latest=copyLatest(reply);
        if (latest.status!=='answer') return latest;
        answer=latest.text;
      } else {
        if (reply.querySelector('[role="alert"],[data-testid="error-message"]')) return {status:'error'};
        answer=answerText(bodyNodes(reply));
      }
      if (!answer) return {status:'noAnswer'};
      const pair={prompt,answer};
      const echo=restoredEcho(prompt);
      if (echo!==prompt) pair.echo=echo;
      // Only for comparing a pre-1.1.16 saved turn, never for forwarding.
      if (reply.querySelector('math annotation')) {
        const legacy=answerText(bodyNodes(reply),undefined,true);
        if (legacy!==answer) pair.legacyAnswer=legacy;
      }
      turns.push(pair);
    }
    return {status:'history', turns};
  }

  const waiting = reason => ({status:'waiting', reason});
  function locateTurn(all) {
    // A long response can push even its own question out of the virtual list.
    // Keep the verified identity even across a temporary empty virtual list.
    if (sameReply(all)) return {reply:all.at(-1)};
    if (!all.length) return waiting('prompt');
    anchor = undefined;
    const {prior,previousRow,promptKey} = pending;
    const previousIndex = previousRow ? all.lastIndexOf(previousRow) : -1;
    if ((!prior.length && all.length>2) || (previousIndex>=0 && all.length-previousIndex>3))
      return {status:'extraMessages'};
    const last = all.at(-1), penultimate = all.at(-2);
    if (prior.length && (previousIndex<0 || last===previousRow) &&
        !byUser(last) && rowKey(last)===prior.at(-1) && (!penultimate || rowKey(penultimate)===prior.at(-2)))
      return waiting('previous');
    // The submitted question must be last, or immediately followed by
    // the latest answer. Never search back to an older matching reply.
    const matches = row => row && byUser(row) && promptMatches(userText(row),promptKey);
    const index = matches(penultimate) ? all.length-2 : matches(last) ? all.length-1 : -1;
    if (index<0) return prior.length && previousIndex<0 ? waiting('window') :
      {status:gpt ? 'echoMismatch' : 'changed'};
    if (previousIndex>=0 && index!==previousIndex+1) return {status:'extraMessages'};
    if (index && (!prior.length || rowKey(all[index-1])!==prior.at(-1)))
      return {status:gpt ? 'previousMismatch' : 'changed'};
    if (!index && prior.at(-2)?.startsWith('Q') && promptMatches(prior.at(-2).slice(1),promptKey)) return waiting('window');
    const user=all[index], reply=all[index+1];
    const userId=messageId(user);
    if (gpt && pending.userId && !userId) return waiting('alignment');
    if (gpt && userId) {
      if ((pending.userId && pending.userId!==userId) || pending.priorIds.has(userId)) return {status:'messageChanged'};
      pending.userId=userId;
    }
    if (!reply) return waiting('response');
    if (byUser(reply)) {
      if (gpt) return {status:'roleMismatch'};
      if (explicitUser(reply)) return {status:'changed'};
      // An untyped DeepSeek row may contain a temporary image-analysis label.
      // It cannot establish the identity of an answer, even if it has text.
      return reply.querySelector('[role="alert"],[data-testid="error-message"]') ? {status:'error'} : waiting('body');
    }
    const id=messageId(reply);
    if (gpt && pending.replyId && !id) return waiting('alignment');
    if (gpt && id) {
      if ((pending.replyId && pending.replyId!==id) || pending.priorIds.has(id) || id===userId)
        return {status:'messageChanged'};
      pending.replyId=id;
    }
    anchor = {user,reply,id,userId,length:all.length,prompt:rowKey(user)};
    return {reply};
  }

  // A hidden DeepSeek virtual list can have no mounted rows, even on the
  // first turn. Reacquire the editor and viewport in this pinned document.
  // Never navigate or reconstruct a cursor from the number of visible rows.
  function emptyList() {
    const now=Date.now();
    pending.emptySince ??= now;
    const elapsed=now-pending.emptySince;
    if (elapsed<3000) return waiting('prompt');
    if (current==='/') return waiting('noThread');
    if (now < pending.nextProbe) return waiting(pending.emptyStage);
    pending.nextProbe=now+1500;
    const box=textBox();
    const stage=reason=>{
      pending.emptyStage=reason;
      return waiting(reason);
    };
    if (!box || draft(box).trim() || attachments(composer(box))) return stage('noViewport');
    const excluded='nav,aside,form,dialog,pre,code,textarea,[contenteditable=true],'+hidden;
    const eligible=el=>!el.closest(excluded) && !el.contains(box) && el.clientHeight>0;
    const candidates=query('main,[role=main],main *,[role=main] *,.ds-scroll-area,[class*="virtual-list"]')
      .filter(el=>eligible(el) && /^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY) && visible(el));
    const area=unique(candidates.filter(el=>el.scrollHeight>el.clientHeight+2)) ||
      unique(candidates) || (!candidates.length && unique(find('main,[role=main]').filter(eligible)));
    if (elapsed>=8000 && !pending.rebound) {
      // Drop detached editor references, retain the exact submitted prompt,
      // prior rows and verified answer identity across the new binding.
      pending={...pending,box,button:null,arrows:[],rebound:true};
      window.dispatchEvent(new Event('resize'));
      return stage('rebound');
    }
    if (find(rows).length || find(markdown).some(el=>!el.closest(excluded))) return stage('unmatchedRows');
    if (!area) return stage('noViewport');
    if ((pending.emptyMoves || 0)<5) {
      pending.emptyMoves=(pending.emptyMoves || 0)+1;
      const end=getComputedStyle(area).flexDirection==='column-reverse' ? 0 : area.scrollHeight;
      area.scrollTo({top:end,behavior:'instant'});
      // An empty list is already at its end, so no native event fires.
      area.dispatchEvent(new Event('scroll'));
    }
    return stage('emptyList');
  }

  function read() {
    if (!pending?.sent) return {status: 'changed'};
    accepted = undefined;
    const status = guard(true);
    if (status && status !== 'busy') return {status:status==='changed' ? 'threadChanged' : status};
    // Pin the echoed question and adjacent reply while they are still mounted.
    // During generation we never return a partial answer.
    const all = messages();
    if (!gpt && !status && !all.length) return emptyList();
    pending.emptySince=undefined;
    const turn = locateTurn(all);
    const follow = reason => {
      const box=textBox();
      if (box && !draft(box).trim() && !attachments(composer(box)) && followEnd(all,pending))
        pending.followed=true;
      return pending.followed ? {...waiting(reason),followed:true} : waiting(reason);
    };
    if (turn.status==='waiting' && ['previous','response','window'].includes(turn.reason)) {
      const progress=follow(turn.reason);
      if (!status || turn.reason==='previous') return progress;
    }
    if (status && turn.status !== 'extraMessages' && turn.status !== 'messageChanged') return {status};
    if (turn.status) return turn;
    const latest=copyLatest(turn.reply,true);
    if (latest.status==='noActions') return follow('actions');
    if (latest.status==='noAnswer') return follow('body');
    if (latest.status!=='answer') return latest;
    const {text}=latest;
    accepted = {keys:[anchor.prompt,'A'+text],count:lastCount+2};
    return {...latest, count: lastCount + 2};
  }

  // One bounded, read-only observation per driver request. Changes can wake
  // the driver between periodic samples, including a return to streaming.
  function watchRead(ms) {
    const first = read();
    // Hidden documents can suspend animation frames and throttle JS timers.
    // Return a snapshot immediately so the local driver owns the next tick.
    if (document.hidden) return {...first,hidden:true};
    if (!Number.isFinite(ms) || ms <= 0 || !['busy','waiting','answer'].includes(first.status)) return first;
    const same = other => other && first.status === other.status && first.reason === other.reason &&
      first.text === other.text && first.count === other.count;
    const report = sample => {
      pending.previous = sample;
      return {...sample,observed:true};
    };
    if (!same(pending.previous)) return report(first);
    return new Promise(resolve => {
      let frame, done = false;
      const visibility = () => check(true);
      const changes = new MutationObserver(records => {
        if (frame || (first.status === 'busy' && records.every(r => r.type === 'characterData' ||
            (r.type === 'childList' && r.target.closest?.(markdown))))) return;
        frame = requestAnimationFrame(() => check(false));
      });
      function check(expired) {
        if (done) return;
        let sample;
        try { sample = read(); } catch { sample = {status:'closed'}; }
        if (!expired && !document.hidden && same(sample)) {
          frame = undefined;
          return;
        }
        done = true;
        document.removeEventListener('visibilitychange',visibility);
        changes.disconnect();
        if (frame) cancelAnimationFrame(frame);
        clearTimeout(timer);
        resolve(document.hidden ? {...sample,hidden:true} : report(sample));
      }
      const timer = setTimeout(() => check(true),Math.min(ms,280));
      document.addEventListener('visibilitychange',visibility);
      changes.observe(document.documentElement,{subtree:true,childList:true,characterData:true,attributes:true,
        attributeFilter:['class','style','hidden','disabled','aria-disabled','aria-hidden','aria-label',
          'data-testid','data-is-streaming','data-message-id']});
    });
  }

  const lookup = {};
  const perform = request => {
    if (request.op === 'read') return watchRead(request.watchMs);
    if (request.op === 'layout') {
      const snapshot=rendered();
      if (snapshot.status!=='snapshot' || !capture.cites.some(c=>!c.hint[3])) return snapshot;
      return resolveCites(snapshot.text.length).then(cites=>({...snapshot,cites}));
    }
    const status = guard();
    if (status) return {status};
    if (request.op === 'matchOpening') {
      // When the second provider failed before its ID was saved, compare
      // locally. Never return text from other open chats to the worker.
      const first = messages()[0];
      if (!first || !byUser(first)) return {status:'different'};
      const prompt = userText(first);
      const prefix = promptKeyFor('【本轮主题】' + request.topic + '\n\n【本次对话约定】');
      const suffix = promptKeyFor('【对方发言】\n' + request.reply);
      const matches = [prompt,restoredEcho(prompt)].some(value=>{
        const text=promptKeyFor(value);
        return text.startsWith(prefix) && text.endsWith(suffix) &&
          text.slice(prefix.length, -suffix.length).includes(promptKeyFor(request.marker));
      });
      return {status:matches ? 'matched' : 'different'};
    }
    const box = textBox();
    if (!box) return {status:'missing'};
    const locked = box.readOnly || disabled(box);
    if (locked && !(request.op==='canSend' && pending?.upload && box===pending.box))
      return {status:'missing'};
    const area = composer(box);
    const count = messageCount();
    if (count < 0) return {status:'changed'};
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
      if (gpt && path!=='/' && !pending && !checkedHistory && typeof request.capturePrompt==='string')
        return captureHistory(request.capturePrompt,request.earlier===true);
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
      if (request.forUpload) return {status:'ready',count,uploads:!!uploads,layout:true,
        ...(uploads && request.checkPng===true && {png:uploads.pngProbe(area)})};
      if (path!=='/' && request.history && request.latest===true && !pending && !checkedHistory) {
        const all=messages();
        if (followEnd(all,lookup)) return {status:'loadingHistory'};
        latestOnly=true;
        if (all.length<2 || byUser(all.at(-1))) return {status:'unpaired'};
        lastCount=2;
        return {status:'ready',count:lastCount,latest:true};
      }
      if (path !== '/' && !messages().some(r => !byUser(r) && bodyNodes(r).length))
        return {status: request.history && count ? 'noAnswer' : 'missing'};
      if (!gpt && path!=='/' && request.history && !pending && !checkedHistory &&
          Number.isInteger(request.minRows) && request.minRows>0) {
        const status = revealHistory(messages(),request.minRows,box);
        if (status) return {status};
      }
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
      if (upload && (guard() || box !== textBox() || messageCount() !== count ||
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
    const previous = messages().slice(-2);
    pending.previousRow=previous.at(-1);
    if (gpt) pending.priorIds=new Set(messages().map(messageId).filter(Boolean));
    pending.prior=accepted?.keys || previous.map(rowKey);
    pending.promptKey=promptKeyFor(pending.text);
    accepted = undefined;
    latestOnly = false;
    anchor = undefined;
    pending.sent = true;
    pending.upload = null;
    checkedHistory = undefined;
    send.click();
    return {status: guard(true) === 'changed' ? 'changed' : 'sent'};
  };
  if (archive) return readArchive(archive);
  if (!binding) return perform;
  if (location.origin !== home) return false;
  globalThis.__bffd = {binding, perform};
  return true;
}
