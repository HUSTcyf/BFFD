// Runs in an offline provider fixture only. Capture the bytes received by the page.
export function mockGeminiArt() {
  document.querySelector('.send-button').addEventListener('click',()=>{
    const frame=document.createElement('generated-image');
    const canvas=document.createElement('canvas');
    canvas.width=canvas.height=512;
    const ctx=canvas.getContext('2d');
    ctx.fillStyle='#5983db';
    ctx.fillRect(0,0,512,512);
    const img=new Image();
    img.src=canvas.toDataURL();
    frame.append(img);
    document.querySelector('model-response').append(frame);
  });
}

export async function mountDeepSeekDraft({text,data}) {
  const form=document.querySelector('form');
  const editor=form.querySelector('textarea');
  form.querySelector('[aria-disabled]').className='ds-button ds-button--primary ds-button--filled ds-button--circle';
  editor.value=text;
  editor.dispatchEvent(new Event('input',{bubbles:true}));
  const image=new Image();
  image.src='data:image/png;base64,'+data;
  image.alt='bffd-chatgpt-2.png';
  const root=document.createElement('div');
  form.before(root);
  root.innerHTML='<div class="ds-loading">...</div><div class="strip"></div>';
  root.querySelector('.strip').append(image);
  root.append(form);
  await image.decode();
  window.fileChanges=0;
  for (const type of ['change','drop']) form.addEventListener(type,()=>window.fileChanges++);
  form.querySelector('[aria-disabled]').addEventListener('click',()=>image.remove());
}

// Same picker mix as the observed ChatGPT composer. No real provider content.
export function installChatGptPickers() {
  const image = document.querySelector('form input[type=file]');
  image.accept='image/*';
  window.pickerChanges=[];
  image.addEventListener('change',()=>window.pickerChanges.push('image'));
  for (const kind of ['any','capture','mixed']) {
    const other=image.cloneNode();
    if(kind==='capture') other.setAttribute('capture','environment');
    else other.accept=kind==='mixed' ? '.pdf,image/png,.docx' : '';
    other.onchange=()=>window.pickerChanges.push(kind);
    image.before(other);
  }
}

export function installMockUploads(mode = 'input') {
  const area = document.querySelector('form,input-area-v2');
  const editor = area.querySelector('textarea,[contenteditable]');
  const send = area.querySelector('[aria-disabled],.send-button');
  const gpt = location.hostname === 'chatgpt.com';
  const gemini = !!document.querySelector('input-area-v2');
  const uploads = window.uploads = [];
  let files = [], previews = [];
  function attach(data) {
    files = Array.from(data);
    if (mode === 'ignored') return;
    for (const file of files) {
      if (mode === 'image-only' && file.type==='image/png') {
        const image = new Image();
        image.src=URL.createObjectURL(file);
        previews.push(image);
        setTimeout(()=>area.append(image),420);
        continue;
      }
      const card = document.createElement(gemini ? 'file-preview' : 'div');
      if (gpt) card.dataset.testid = 'attachment-chip';
      else if (!gemini) card.className = 'ds-file-card';
      card.textContent = mode === 'wrong' ? 'someone-else.txt' : file.name;
      card.setAttribute('aria-busy','true');
      area.append(card);
      previews.push(card);
      if (mode === 'error') card.innerHTML += '<span role="alert">文件上传失败</span>';
      setTimeout(() => card.setAttribute('aria-busy','false'), 420);
    }
  }
  if (mode === 'drop') {
    editor.ondrop = event => { event.preventDefault(); attach(event.dataTransfer.files); };
  } else {
    const input = document.createElement('input');
    input.type = 'file';
    input.hidden = true;
    input.multiple = true;
    input.onchange = () => { attach(input.files); input.value = ''; };
    area.append(input);
  }
  send.addEventListener('click', () => {
    const items = [];
    uploads.push({busy:previews.some(card=>card.getAttribute('aria-busy') === 'true'), items});
    for (const file of files) {
      const record = {name:file.name,type:file.type};
      items.push(record);
      file.arrayBuffer().then(async data => {
        record.bytes = Array.from(new Uint8Array(data,0,Math.min(data.byteLength,16)));
        if (data.byteLength>16) record.size = data.byteLength;
        if (data.byteLength>=1024*1024) {
          const hash = await crypto.subtle.digest('SHA-256',data);
          record.sha256 = Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,'0')).join('');
        }
      });
    }
    const cards = previews;
    files = []; previews = [];
    setTimeout(() => {
      const rows = document.querySelectorAll('.whitespace-pre-wrap,.ds-user-message,.query-text');
      for (const card of cards) rows[rows.length - 1].prepend(card);
    });
  },true);
}
