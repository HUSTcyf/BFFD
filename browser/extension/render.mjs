// Injected once per bound document, in the extension's isolated world.
// Capture only a bounded set of computed properties. Text refers to the approved
// answer, vector geometry is numeric, and colors are resolved in this tab.
export function installRenderer() {
  // The MathML presentation and its TeX annotation are two representations
  // of one expression. Work only on the detached, filtered message clone.
  function math(copy,legacy=false) {
    const found=new Map();
    for (const source of copy.querySelectorAll('math annotation[encoding="application/x-tex" i]')) {
      const node=source.closest('.katex') || source.closest('math');
      if (!node || !copy.contains(node) || node.closest('pre,code') || found.has(node)) continue;
      const tex=source.textContent.trim();
      if (!tex || tex.length>16384) continue;
      const display=!!source.closest('.katex-display,math[display="block"],.math-display');
      let offset=2;
      if (legacy) {
        // Old answers already contain both strings. Keep every character,
        // referencing the source inside the exact original text by UTF-16 range.
        const range=document.createRange();
        range.selectNodeContents(node);
        range.setEndBefore(source);
        offset=range.toString().length+source.textContent.indexOf(tex);
      } else {
        node.textContent=display ? '\\['+tex+'\\]' : '\\('+tex+'\\)';
      }
      found.set(node,{kind:display ? 'math-block' : 'math',offset,length:tex.length});
    }
    return found;
  }

  const round = n => Math.round(n*1000)/1000;
  const ctx = new OffscreenCanvas(1,1).getContext('2d',{willReadFrequently:true});
  const colors = new Map();
  function color(value) {
    if (!value || value==='none' || value==='rgba(0, 0, 0, 0)' || value.includes('url(')) return null;
    if (!colors.has(value)) {
      ctx.clearRect(0,0,1,1);
      ctx.fillStyle='transparent';
      ctx.fillStyle=value;
      ctx.fillRect(0,0,1,1);
      const [r,g,b,a] = ctx.getImageData(0,0,1,1).data;
      colors.set(value,a ? ((r*256+g)*256+b)*256+a : null);
    }
    return colors.get(value);
  }

  const forbidden = 'input,textarea,select,button,[role=button],[contenteditable=true],form,iframe,video,object,embed,'+
    'script,style,noscript,nav,aside,details,[hidden],[inert],.sr-only,[data-reasoning],[data-testid*="thinking"],[data-testid*="reasoning"]';

  const properties='display box-sizing position top right bottom left flex-direction flex-grow flex-shrink flex-basis flex-wrap align-items align-self align-content justify-content justify-items justify-self row-gap column-gap grid-template-columns grid-template-rows grid-column grid-row grid-auto-flow order width height min-width min-height max-width max-height aspect-ratio margin padding overflow-x overflow-y border-radius border-top border-right border-bottom border-left border-collapse border-spacing table-layout background-color background-clip opacity color font-size font-family font-weight font-style font-variant-numeric line-height letter-spacing white-space text-align text-decoration-line text-transform text-overflow vertical-align word-break overflow-wrap direction clip-path box-shadow'.split(' ');
  const tags=new Set('div span p b strong i em small h1 h2 h3 h4 h5 h6 section article figure figcaption header footer ul ol li table thead tbody tfoot tr th td br hr sub sup'.split(' '));
  const lengths = /^(?:top|left|bottom|right|(?:min-|max-)?(?:width|height)|flex-basis|grid-template-columns|grid-template-rows)$/;
  const safe = value => value && value.length<=400 && /^[\p{L}\p{N} #(),.%/_+"'*-]+$/u.test(value) &&
    !/(?:url|image|expression|var|attr|env)\s*\(/i.test(value);

  function frame(root, text, start, end, inlines) {
    let origin=root.getBoundingClientRect();
    if (!origin.width || !origin.height) {
      const range=document.createRange();
      range.selectNodeContents(root);
      origin=range.getBoundingClientRect();
    }
    const width=round(origin.width), height=round(origin.height);
    if (!width || !height || width>4096 || height>8192 || root.querySelectorAll('*').length>1200) return;
    const styles=[], indices=new Map();
    let cursor=start, nodes=0;
    function styleIndex(el, style) {
      const values={};
      const typed=el.computedStyleMap?.();
      for(const prop of properties) {
        // CSS Typed OM keeps auto and percentages. Resolved pixel widths
        // alone would freeze flex rows and bar lengths at the original size.
        let value=style.getPropertyValue(prop);
        if (typed && lengths.test(prop)) {
          try { value=typed.get(prop)?.toString() || value; } catch { /* use resolved value */ }
        }
        if (prop==='position' && !['static','relative','absolute'].includes(value)) value='static';
        if (prop==='clip-path' && !/^(?:none|inset\(|polygon\(|circle\(|ellipse\()/.test(value)) continue;
        if (safe(value)) values[prop]=value;
      }
      const key=JSON.stringify(values);
      if (!indices.has(key)) { indices.set(key,styles.length); styles.push(values); }
      return indices.get(key);
    }
    function vector(svg) {
      // A shape's CTM already includes the viewBox, nested transforms and
      // scaling. Never serialize SVG nodes, hrefs, filters or event handlers.
      const origin=svg.getBoundingClientRect(), items=[];
      for(const el of svg.querySelectorAll('path,circle,ellipse,rect,line,polyline,polygon')) {
        if(el.closest('defs,clipPath,mask,symbol')) continue;
        const s=getComputedStyle(el), m=el.getScreenCTM();
        if(!m || s.display==='none'||s.visibility==='hidden'||s.opacity==='0') continue;
        const fill=color(s.fill), stroke=color(s.stroke);
        if(fill==null && stroke==null) continue;
        const tag=el.localName;
        let path;
        if(tag==='path') path=/^path\("([^"]+)"\)$/.exec(s.d)?.[1] || el.getAttribute('d');
        else if(tag==='line') path='M'+[el.x1,el.y1].map(v=>v.baseVal.value)+'L'+[el.x2,el.y2].map(v=>v.baseVal.value);
        else if(tag==='polyline'||tag==='polygon') path='M'+Array.from(el.points,p=>p.x+','+p.y).join(' ')+(tag==='polygon'?'Z':'');
        else if(tag==='rect') {
          const {x,y,width:w,height:h}=el.getBBox(),r=Math.min(el.rx.baseVal.value,w/2,h/2);
          path=r ? 'M'+(x+r)+','+y+'h'+(w-2*r)+'a'+r+','+r+' 0 0 1 '+r+','+r+'v'+(h-2*r)+'a'+r+','+r+' 0 0 1 '+(-r)+','+r+'h'+(2*r-w)+'a'+r+','+r+' 0 0 1 '+(-r)+','+(-r)+'v'+(2*r-h)+'a'+r+','+r+' 0 0 1 '+r+','+(-r)+'Z'
            : 'M'+x+','+y+'h'+w+'v'+h+'h'+(-w)+'Z';
        } else {
          const {x,y,width:w,height:h}=el.getBBox();
          path='M'+x+','+(y+h/2)+'a'+w/2+','+h/2+' 0 1 0 '+w+',0a'+w/2+','+h/2+' 0 1 0 '+(-w)+',0Z';
        }
        if(!path || path.length>32768 || !/^[MmLlHhVvCcSsQqTtAaZzEe0-9+.,\s-]+$/.test(path)) continue;
        items.push(['path',...[m.a,m.b,m.c,m.d,m.e-origin.x,m.f-origin.y].map(round),
          path,fill,stroke,parseFloat(s.strokeWidth)||0,s.strokeLinecap,s.strokeLinejoin,
          s.fillRule==='evenodd',round(Number(s.opacity)),round(Number(s.fillOpacity)),round(Number(s.strokeOpacity))]);

      }
      return [round(origin.width),round(origin.height),items];
    }

    function walk(el,depth) {
      if (depth>32 || ++nodes>1200) throw Error();
      if (el.matches(forbidden)) return;
      const s=getComputedStyle(el);
      if (s.display==='none' || s.visibility==='hidden' || s.opacity==='0') return;
      const inline=inlines?.get(el);
      if (inline) {
        const [a,b]=inline;
        if (a<cursor || b>end || text.slice(cursor,a).trim()) throw Error();
        cursor=b;
        return ['text',a,b];
      }
      const index=styleIndex(el,s);
      if (el.localName==='svg') {
        const [w,h,paths]=vector(el);
        return w && h && paths.length ? ['svg',index,w,h,paths] : null;
      }
      const tag=tags.has(el.localName) ? el.localName : s.display==='inline' ? 'span' : 'div';
      const children=[];
      for (const item of el.childNodes) {
        if (item.nodeType===1) {
          const child=walk(item,depth+1);
          if (child) children.push(child);
        } else if (item.nodeType===3 && !el.closest('[aria-hidden=true]')) {
          const value=item.data.replace(/\r\n?/g,'\n').replace(/\u00a0/g,' ');
          if (!value.trim()) {
            if (value && text.startsWith(value,cursor) && cursor+value.length<=end) {
              children.push(['text',cursor,cursor+value.length]);
              cursor+=value.length;
            }
            continue;
          }
          let from=text.indexOf(value,cursor);
          let length=value.length;
          if (from<0 || from+length>end || text.slice(cursor,from).trim()) {
            from=text.indexOf(value.trim(),cursor);
            length=value.trim().length;
          }
          if (from<cursor || from+length>end || text.slice(cursor,from).trim()) throw Error();
          cursor=from+length;
          children.push(['text',from,cursor]);
        }
      }
      return [tag,index,children];
    }
    const tree=walk(root,0);
    if (!tree || cursor===start || text.slice(cursor,end).trim()) return;
    return {start,end,width,height,tree,styles};
  }
  globalThis.__bffdRenderer={frame,math};
}
