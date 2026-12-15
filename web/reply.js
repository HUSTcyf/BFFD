/* 只负责展示。正文和来源编号都取自原来的字符串。 */
(() => {
  'use strict';
  if (!window.markdownit) return;
  const md = window.markdownit({html:false, breaks:true});
  if (window.markdownitCjkFriendly) md.use(window.markdownitCjkFriendly.default);
  const esc = md.utils.escapeHtml;
  const math = window.bffdMath;
  const mathOptions = {trust:false, throwOnError:false, maxExpand:500, maxSize:20};
  if (math) md.use(math.katex,{...mathOptions,delimiters:'all',logger:()=> 'ignore'});
  const isMath = kind => kind==='math' || kind==='math-block';
  function formula(text,[kind,,,from,to]) {
    const tex=text.slice(from,to);
    try {
      if (math) return math.renderToString(tex,{...mathOptions,displayMode:kind==='math-block'});
    } catch { /* One malformed expression must not hide the rest of the answer. */ }
    return esc(tex);
  }
  function citation(text,[,start,end,href,title]) {
    const marker=text.slice(start,end);
    if (!/^(?:-?[1-9]\d{0,3}|\[[1-9]\d{0,3}\])$/.test(marker)) return esc(marker);
    const number=marker.replace(/\D/g,'');
    const plain=`<span class="answer-cite">${number}</span>`;
    if (!href || !/^https?:\/\/[^\s\\]+$/.test(href)) return plain;
    let url;
    try { url=new URL(href); } catch { return plain; }
    if (url.username || url.password || url.origin===location.origin) return plain;
    const label=esc(title ? title+'\n'+url.hostname : url.hostname);
    return `<a class="answer-cite" href="${esc(url.href)}" target="_blank" rel="noopener noreferrer" `+
      `data-source="${label}" aria-label="来源 ${number}，${label}，在新标签页打开">${number}</a>`;
  }

  // One local preview outside the message, including for narrow scrollable tables.
  const tip=document.createElement('div');
  tip.className='answer-source';
  tip.setAttribute('role','tooltip');
  let active;
  const dismiss=()=>{ active=null; tip.remove(); };
  function positionTip() {
    if (!active) return;
    const rect=active.getBoundingClientRect();
    const frame=active.closest('.stream')?.getBoundingClientRect();
    if (!active.isConnected || rect.bottom<(frame?.top ?? 0) || rect.top>(frame?.bottom ?? innerHeight))
      return dismiss();
    const x=Math.min(rect.left+rect.width/2-tip.offsetWidth/2,innerWidth-tip.offsetWidth-8);
    tip.style.left=Math.max(8,x)+'px';
    tip.style.top=(rect.top>=tip.offsetHeight+12 ? rect.top-tip.offsetHeight-6 : rect.bottom+6)+'px';
  }
  for (const name of ['pointerover','focusin']) document.addEventListener(name,event=>{
    const anchor=event.target.closest?.('a.answer-cite');
    if (!anchor) return;
    active=anchor;
    tip.textContent=anchor.dataset.source;
    document.body.append(tip);
    positionTip();
  });
  for (const name of ['pointerout','focusout']) document.addEventListener(name,event=>{
    if (event.target===active) dismiss();
  });
  for (const name of ['scroll','resize']) window.addEventListener(name,positionTip,true);
  document.addEventListener('keydown',e=>{ if (e.key==='Escape') dismiss(); });
  md.validateLink = url => /^https?:\/\//i.test(url);
  md.renderer.rules.link_open = (tokens,i) =>
    `<a href="${esc(tokens[i].attrGet('href'))}" target="_blank" rel="noreferrer noopener">`;
  // 不因打开一条历史就向第三方请求图片。
  md.renderer.rules.image = (tokens,i) => esc(tokens[i].content || '图片');
  md.renderer.rules.table_open = () => '<div class="answer-table"><table>';
  md.renderer.rules.table_close = () => '</table></div>';

  // 官网列表、旧表格和点评已有段落结构，保留原换行，行内语法交给同一解析器。
  const softbreak = md.renderer.rules.softbreak;
  md.renderer.rules.softbreak = (tokens,i,options,env,renderer) =>
    env.preserveLines ? '\n' : softbreak(tokens,i,options,env,renderer);
  const inline = text => md.renderInline(text, {preserveLines:true});
  window.renderReplyInline = inline;

  const nativeTags=new Set('div span p b strong i em small h1 h2 h3 h4 h5 h6 section article figure figcaption header footer ul ol li table thead tbody tfoot tr th td br hr sub sup'.split(' '));
  const nativeStyle=new Set('display box-sizing position top right bottom left flex-direction flex-grow flex-shrink flex-basis flex-wrap align-items align-self align-content justify-content justify-items justify-self row-gap column-gap grid-template-columns grid-template-rows grid-column grid-row grid-auto-flow order width height min-width min-height max-width max-height aspect-ratio margin padding overflow-x overflow-y border-radius border-top border-right border-bottom border-left border-collapse border-spacing table-layout background-color background-clip opacity color font-size font-family font-weight font-style font-variant-numeric line-height letter-spacing white-space text-align text-decoration-line text-transform text-overflow vertical-align word-break overflow-wrap direction clip-path box-shadow'.split(' '));

  // Only built-in layout controls and references into the approved text.
  function nativeTree(text, frame, drawPath, inlines) {
    const {tree,styles,start,end}=frame;
    if (!Array.isArray(styles) || styles.length>1200) return;
    const css=styles.map(rule=>Object.entries(rule).filter(([key,value])=>
      nativeStyle.has(key) && typeof value==='string' && value.length<=400 &&
      /^[\p{L}\p{N} #(),.%/_+"'*-]+$/u.test(value) && !/(?:url|image|expression|var|attr|env)\s*\(/i.test(value) &&
      (key!=='position'||['absolute','relative','static'].includes(value)) &&
      (key!=='clip-path'||/^(?:none|inset\(|polygon\(|circle\(|ellipse\()/.test(value)))
      .map(([key,value])=>key+':'+esc(value)).join(';'));
    let count=0, cursor=start;
    function build(node,depth=0) {
      if (!Array.isArray(node) || ++count>2400 || depth>36) throw Error();
      const [tag,index,children]=node;
      if (tag==='text') {
        if (!Number.isInteger(index) || !Number.isInteger(children) || index<cursor || children<=index ||
            children>end || text.slice(cursor,index).trim()) throw Error();
        cursor=children;
        const hint=inlines.get(index);
        if (hint && hint[2]===children) return hint[0]==='cite' ? citation(text,hint) : formula(text,hint);
        return esc(text.slice(index,children));
      }
      if (!Number.isInteger(index) || !css[index]) throw Error();
      const style=`style="${css[index]}"`;
      if (tag==='svg') {
        const [,,w,h,paths]=node;
        if (!(Number.isFinite(w) && Number.isFinite(h) && w>0 && h>0 && Array.isArray(paths))) throw Error();
        return `<svg ${style} aria-hidden="true" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${paths.map(drawPath).join('')}</svg>`;
      }
      if (!nativeTags.has(tag) || !Array.isArray(children)) throw Error();
      if (tag==='br' || tag==='hr') return `<${tag} ${style}>`;
      return `<${tag} ${style}>${children.map(child=>build(child,depth+1)).join('')}</${tag}>`;
    }
    const body=build(tree);
    if (cursor===start || text.slice(cursor,end).trim()) return;
    return {start,end,html:`<div class="answer-capture web-native">${body}</div>`};
  }

  // Replay Chrome's measured geometry. No website markup, CSS selectors,
  // URLs or names of specific icons are interpreted.
  function renderFrame(text, frame, inlines) {
    const {start,end,width:w,height:h}=frame;
    const finite = n=>Number.isFinite(n) && Math.abs(n)<1e7;
    const ink = c=>Number.isInteger(c) && c>=0 && c<=0xffffffff ? '#'+c.toString(16).padStart(8,'0') : 'none';
    if (!Number.isInteger(start) || !Number.isInteger(end) || start<0 || end>text.length || start>=end ||
        !finite(w) || !finite(h) || w<=0 || h<=0) return;
    function drawPath(item) {
      const [d,fill,stroke,weight,cap,join,even,opacity,fillAlpha,strokeAlpha]=item.slice(7);
      if (item.length!==17 || !item.slice(1,7).every(finite) || typeof d!=='string' || d.length>32768 ||
          !/^[MmLlHhVvCcSsQqTtAaZzEe0-9+.,\s-]+$/.test(d) || ![weight,opacity,fillAlpha,strokeAlpha].every(finite) ||
          !['round','butt','square'].includes(cap) || !['round','bevel','miter'].includes(join)) return '';
      return `<path d="${d}" transform="matrix(${item.slice(1,7).join(' ')})" fill="${ink(fill)}" stroke="${ink(stroke)}" stroke-width="${weight}" stroke-linecap="${cap}" stroke-linejoin="${join}" fill-rule="${even?'evenodd':'nonzero'}" opacity="${opacity}" fill-opacity="${fillAlpha}" stroke-opacity="${strokeAlpha}"/>`;
    }
    return nativeTree(text,frame,drawPath,inlines);
  }

  function meter(label, value, max, color) {
    const ratio = value / max;
    const fill = Number.isInteger(color) ? '#' + color.toString(16).padStart(6,'0')
      : ratio >= .8 ? '#269873' : ratio >= .6 ? '#d6a63e' : '#da7956';
    return `<meter aria-label="${esc(label)}" value="${value}" max="${max}" style="--fill:${fill}"></meter>`;
  }

  function fraction(line) {
    const match = /^(\d{1,8}(?:\.\d+)?)\s*\/\s*(\d{1,8}(?:\.\d+)?)\s*分?$/.exec(line || '');
    if (match && +match[2] > 0 && +match[1] <= +match[2]) return [+match[1], +match[2]];
  }

  // 两种网页排版：百分比和总分在前，或分项在前、累计成绩在后。
  function scores(lines, i) {
    const separate = /^\d{1,3}(?:\.\d+)?%$/.test(lines[i+1]);
    const head = /^(.{1,80}?[^\d.])\s*(\d{1,3}(?:\.\d+)?)\s*%$/.exec(lines[i]+(separate ? ' '+lines[i+1] : ''));
    const first = i + (separate ? 2 : 1);
    let total = head && fraction(lines[first]);
    if (head && (!total || +head[2] > 100)) return;
    const rows = [];
    let end = head ? first+1 : i, value = 0, max = 0;
    while (end+1 < lines.length && rows.length < 50) {
      const name = lines[end], pair = fraction(lines[end+1]);
      if (!pair || !/^[^\t。！？!?]{1,48}$/.test(name)) break;
      if (!head && /^(?:当前)?(?:累计|合计|总分|总成绩|综合成绩)/.test(name)) {
        total = pair;
        end += 2;
        break;
      }
      const percent = /^\d{1,3}(?:\.\d+)?%$/.test(lines[end+2]) &&
        Math.abs(parseFloat(lines[end+2])-100*pair[0]/pair[1])<=.500001 ? lines[end+2] : '';
      rows.push({name, pair, score:lines[end+1], percent});
      value += pair[0];
      max += pair[1];
      end += percent ? 3 : 2;
    }
    if (rows.length < 2 || !total || Math.abs(value-total[0])>1e-6 || Math.abs(max-total[1])>1e-6) return;
    if (head && Math.abs(value/max*100 - +head[2]) > .500001) return;
    const title = head ? head[1].trim() : lines[end-2];
    const tone = value/max>=.8 ? 'high' : value/max>=.6 ? 'mid' : 'low';
    const summary = head
      ? `<figcaption>${inline(title)}</figcaption><div class="score-line"><b class="score-percent ${tone}">${head[2]}%</b><span>${esc(lines[first])}</span></div>` : '';
    let note = head ? '' : `<div class="score-note score-line">${inline(title)}<b>${lines[end-1]}</b></div>`;
    if (head && lines[end]?.length <= 120 && /不计入|未计入|不参与计分|^(?:备注|说明|注)[：:]/.test(lines[end])) {
      note = `<div class="score-note">${inline(lines[end++])}</div>`;
    }
    return {end,rows,summary,note};
  }

  function scoreCard({rows,summary,note},tracks) {
    const bars = rows.map(({name, pair, score, percent},i) =>
      `<div class="score-line"><span>${inline(name)}</span><b>${score}</b></div>` +
      `<div class="score-track">${meter(name,...pair,tracks[i]?.[4])}${percent && `<small>${percent}</small>`}</div>`).join('');
    return `<figure class="answer-card score-card">${summary}${bars}${note}</figure>`;
  }

  // 旧版扩展在单元格后加制表符，单元格内部的段落可能在它前面换行。
  function table(lines, i) {
    const rows = [];
    let end = i;
    while (end < lines.length && !lines[end].startsWith('\t')) {
      let row = lines[end], next = end+1;
      while (!row.endsWith('\t') && lines[next]?.startsWith('\t')) row += lines[next++];
      if (!row.includes('\t')) break;
      const cells = row.replace(/\t$/,'').split('\t');
      if (cells.length<2 || rows.length && cells.length!==rows[0].length) return;
      rows.push(cells);
      end = next;
    }
    if (rows.length < 2) return;
    const tr = (row, tag) => '<tr>'+row.map(cell=>`<${tag}>${inline(cell)}</${tag}>`).join('')+'</tr>';
    return {end,html:`<div class="answer-table"><table><thead>${tr(rows[0],'th')}</thead><tbody>${rows.slice(1).map(row=>tr(row,'td')).join('')}</tbody></table></div>`};
  }

  function widgets(text,hints) {
    if (!text.includes('\t') && !text.includes('/')) return [];
    const parts = [...text.matchAll(/[^\n]+/g)];
    const lines = parts.map(m=>m[0].replace(/\r$/,''));
    const blocks = [];
    let fence;
    for (let i=0; i<lines.length; i++) {
      const mark = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i])?.[1];
      if (fence) {
        if (mark?.startsWith(fence) && lines[i].trim()===mark) fence = null;
        continue;
      }
      if (mark) { fence = mark; continue; }
      if (lines[i].startsWith('\t') || lines[i].startsWith('    ')) continue;
      const result = lines[i].includes('\t') || lines[i+1]?.startsWith('\t')
        ? !hints.length && table(lines,i) : /[/%]/.test(lines[i+1]) && scores(lines,i);
      if (!result) continue;
      const tail = parts[result.end-1];
      const start = parts[i].index;
      const end = tail.index + tail[0].length;
      // A partial capture may have a real table plus isolated score tracks.
      // Only group tracks with matching values, retaining their original colors.
      const tracks=hints.filter(([,a,b])=>a<end && b>start);
      if (hints.length && (tracks.length!==result.rows.length || tracks.some(([kind,,,value],n)=>{
        const [score,max]=result.rows[n].pair;
        return kind!=='bar' || Math.abs(value-100*score/max)>.5;
      }))) continue;
      blocks.push({start,end,html:result.html || scoreCard(result,tracks)});
      i = result.end-1;
    }
    return blocks;
  }

  const tags = new Set('h1 h2 h3 h4 h5 h6 strong em s pre code blockquote ul ol li table tr th td'.split(' '));
  function valid(hint, size) {
    if (!Array.isArray(hint)) return false;
    const [kind,a,b,value,color] = hint;
    if (!Number.isInteger(a) || !Number.isInteger(b) || a<0 || b>size) return false;
    if (kind==='cite') return a<b && b-a<=6 && typeof value==='string' && value.length<=2048 &&
      typeof color==='string' && color.length<=320;
    if (isMath(kind)) return Number.isInteger(value) && Number.isInteger(color) &&
      a<=value && value<color && color<=b && color-value<=16384;
    if (kind==='bar') return a===b && Number.isFinite(value) && value>=0 && value<=100 &&
      (color==null || Number.isInteger(color) && color>=0 && color<=0xffffff);
    return a<b && (tags.has(kind) || kind==='card' || kind==='row' || kind==='large');
  }

  // 不用网站提供的 HTML、样式、属性或脚本。按正文范围恢复允许的层级。
  function render(text, layout, frames) {
    const hints = Array.isArray(layout) ? layout.slice(0,512).filter(h=>valid(h,text.length)) : [];
    const inlines = new Map(hints.filter(h=>isMath(h[0]) || h[0]==='cite').map(h=>[h[1],h]));
    const blocks = [];
    if (Array.isArray(frames)) for (const frame of frames.slice(0,6)) {
      if (!frame || !hints.some(([kind,a,b])=>(kind==='card'||kind==='table') && a===frame.start && b===frame.end)) continue;
      try {
        const block = renderFrame(text,frame,inlines);
        if (block) blocks.push(block);
      } catch { /* Keep the other components and the original text. */ }
    }
    if (!hints.length || hints.some(([kind])=>kind==='bar')) blocks.push(...widgets(text,hints));
    for (const [kind,start,end,value,color] of hints) {
      if (blocks.some(b=>b.html && (start===end ? start>=b.start && start<=b.end : start<b.end && end>b.start))) continue;
      blocks.push({kind,start,end,value,color});
    }
    if (!blocks.length) return md.render(text).trim();
    blocks.sort((a,b)=>a.start-b.start || b.end-a.end);
    let next = 0;
    function segment(start,end,depth,verbatim=false) {
      const literal = str => {
        if (!hints.length) return md.render(str).trim();
        return verbatim ? esc(str) : inline(str);
      };
      let out = '';
      while (next < blocks.length) {
        const b = blocks[next];
        if (b.start>end || b.start===end && b.kind!=='bar') break;
        next++;
        if (b.start<start || b.end>end || depth>24) continue;
        out += literal(text.slice(start,b.start));
        if (b.html) out += b.html;
        else if (b.kind==='bar') out += meter('占比',b.value,100,b.color);
        else if (b.kind==='cite') out += verbatim ? esc(text.slice(b.start,b.end)) :
          citation(text,[b.kind,b.start,b.end,b.value,b.color]);
        else if (isMath(b.kind)) out += verbatim ? esc(text.slice(b.start,b.end)) :
          formula(text,[b.kind,b.start,b.end,b.value,b.color]);
        else {
          const inner = segment(b.start,b.end,depth+1,verbatim || b.kind==='code' || b.kind==='pre');
          if (tags.has(b.kind)) out += `<${b.kind}>${['pre','code','strong','em','s'].includes(b.kind) ? inner : inner.trim()}</${b.kind}>`;
          else out += `<div class="answer-${b.kind}">${inner}</div>`;
        }
        start = b.end;
      }
      return out+literal(text.slice(start,end));
    }
    const body = segment(0,text.length,0);
    return hints.length ? `<div class="answer-dom">${body}</div>` : body;
  }

  window.renderReply = (text,layout,frames) => {
    try { return render(text,layout,frames); }
    catch { return esc(String(text ?? '')); }
  };
})();
