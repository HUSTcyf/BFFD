/* 本地控制台。任务期间轮询，空闲时仅在用户操作或切回控制台后更新。 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const SPEAKER = {
    deepseek: { name: '鲸鱼娘', sub: 'DeepSeek', avatar: 'assets/whale_avatar.png' },
    chatgpt: { name: '龙娘', sub: 'ChatGPT', avatar: 'assets/dragon_avatar.png' },
  };

  // 记忆卡片的类别顺序和配色（和 memory.py 的四类对齐）
  const CATS = ['角色', '设定', '风格', '事件'];

  const runLink = () => /^#run=(\d{8}-\d{6}(?:-\d{6})?)(?:&round=([1-9]\d{0,8}))?$/.exec(location.hash);
  let initialLink = runLink();
  const S = {
    state: null, // /api/state 的返回
    view: 'chat', // chat | settings
    runId: initialLink?.[1] || null,
    starting: null, // /api/start 已受理，但子进程还没有写出新记录
    composeDraft: location.hash === '#new', // 重置后的空白页可刷新
    pollTimer: null,
    disconnected: false,
    logView: 'hidden', // hidden | collapsed | open
    action: '',
    syncNote: null,
    historyMode: '',
    historyInputs: {},
    kind: 'manual',
    drafts: {manual: '', gemini: ''},
    topics: [],
    batch: null,
    availableAt: 0,
    cooldownTimer: null,
    pickedMemory: null,
    cues: null,
    generationError: '',
  };
  const webMode = () => S.state?.config?.mode === 'browser';
  // Keep File objects in this page only. Each draft has a separate destination.
  const emptyMedia = () => ({files:[], scope:'starter', stickers:false});
  let media = {manual:emptyMedia(), gemini:emptyMedia(), topics:emptyMedia()};

  function releaseMedia() {
    media = {manual:emptyMedia(), gemini:emptyMedia(), topics:emptyMedia()};
    $('chatFiles').value = $('topicFiles').value = $('topicFileError').textContent = '';
  }

  const bytesLabel = n => n < 1024 ? n+' B' :
    n < 1024*1024 ? Math.ceil(n/1024)+' KiB' : (n/1024/1024).toFixed(1)+' MiB';
  const totalBytes = files => files.reduce((n,file)=>n+file.size,0);

  function changeFiles(key,files) {
    const draft = media[key];
    let error = '';
    if (files.length > 5 || totalBytes(files) > 12*1024*1024)
      error = '最多选择 5 个文件，合计不超过 12 MiB';
    else if (files.some(f=>!f.size)) error = '无法添加空文件';
    else if (files.some(({name})=>!name.trim() || name!==name.trim() || /[\\/:*\x00-\x1f\x7f]/.test(name) ||
        new TextEncoder().encode(name).length>255)) error = '文件名过长或包含不支持的字符';
    else if (new Set(files.map(f=>f.name)).size!==files.length) error = '有重名文件，请先移除或改名';
    if (key==='topics') $('topicFileError').textContent = error;
    if (error) return key==='topics' ? undefined : toast(error,'err');
    if (!files.length) draft.scope = 'starter';
    draft.files = files;
    draft.starter = S.state.config.starter;
    if (key==='topics') clearTopics();
    renderConnection();
  }

  function renderFiles(key, id, locked) {
    const root = $(id);
    const files = media[key].files;
    root.hidden = !files.length;
    const list = root.querySelector('.file-list');
    if (list.displayedFiles !== files) {
      list.displayedFiles = files;
      list.replaceChildren(...files.map((file,index)=>{
        const chip = document.createElement('span');
        chip.className = 'file-chip';
        const name = document.createElement('span');
        name.textContent = name.title = file.name;
        const size = document.createElement('small');
        size.textContent = bytesLabel(file.size);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = '×';
        remove.setAttribute('aria-label','移除 '+file.name);
        remove.onclick = () => changeFiles(key,files.filter((_,i)=>i!==index));
        chip.append(name,size,remove);
        return chip;
      }));
      root.querySelector('.file-total').textContent = files.length+'/5 个 · '+bytesLabel(totalBytes(files))+' / 12 MiB';
    }
    list.querySelectorAll('button').forEach(b=>b.disabled=locked);
  }

  function renderMedia(locked) {
    const web = webMode();
    if (!web && Object.values(media).some(m=>m.files.length || m.stickers)) releaseMedia();
    for (const key of ['manual','gemini']) {
      const m = media[key];
      if (m.files.length && m.starter!==S.state?.config?.starter) {
        media[key] = emptyMedia();
        toast('发起方已更改，请重新选择开局附件','err');
      }
    }
    const draft = media[S.kind];
    $('fileTools').hidden = $('topicFileTools').hidden = !web;
    $('smartStickers').setAttribute('aria-pressed',String(draft.stickers));
    $('stickerNote').hidden = !draft.stickers;
    $('stickerNote').textContent = S.state?.browser?.sticker_installed===false
      ? '未找到表情渲染器，本局仅发文字。安装请运行 npm ci --prefix browser --omit=dev'
      : '按语境配图时，把角色立绘、设定和本轮画面描述发给 Gemini 网页。每张约等 1 分钟，失败时自动使用本地模板。末轮也可生图，点评仅用模板。';
    $('attachmentScope').value = draft.scope;
    const starter = SPEAKER[S.state?.config?.starter]?.sub;
    $('attachmentScope').options[0].textContent = '仅发给 '+(starter || '发起方');
    for (const id of ['chooseChatFiles','chooseTopicFiles','chatFiles','topicFiles','smartStickers','attachmentScope'])
      $(id).disabled = locked || !web;
    renderFiles(S.kind,'chatAttachments',locked);
    renderFiles('topics','topicAttachments',locked);
  }

  async function encodeFiles(files) {
    const result = [];
    for (const file of files) {
      const data = await new Promise((resolve,reject)=>{
        const reader = new FileReader();
        reader.onerror = reader.onabort = ()=>reject(new Error('无法读取附件，请重新选择文件'));
        reader.onload = ()=>resolve(reader.result.slice(reader.result.indexOf(',')+1));
        reader.readAsDataURL(file);
      });
      const type = /^[\w.+-]{1,64}\/[\w.+-]{1,128}$/.test(file.type) ? file.type : 'application/octet-stream';
      result.push({name:file.name,type,data});
    }
    return result;
  }

  function bindMedia() {
    for (const [button,input,area,kind] of [
      ['chooseChatFiles','chatFiles','composer',()=>S.kind],
      ['chooseTopicFiles','topicFiles','topicDialog',()=>'topics']
    ]) {
      const add = files => {
        if ($(input).disabled || !files.length) return;
        const key = kind();
        changeFiles(key,[...media[key].files,...files]);
      };
      $(button).onclick = () => $(input).click();
      $(input).onchange = () => { add($(input).files); $(input).value = ''; };
      $(area).ondragover = event => {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        if (!$(input).disabled) $(area).classList.add('is-dragging');
      };
      $(area).ondragleave = event => {
        if (!$(area).contains(event.relatedTarget)) $(area).classList.remove('is-dragging');
      };
      $(area).ondrop = event => {
        $(area).classList.remove('is-dragging');
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        add(event.dataTransfer.files);
      };
    }
    $('smartStickers').onclick = () => {
      const draft = media[S.kind];
      draft.stickers = !draft.stickers;
      renderConnection();
    };
    $('attachmentScope').onchange = () => { media[S.kind].scope = $('attachmentScope').value; };
  }

  // ---------------------------------------------------------------- 工具

  function esc(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  let toastTimer = null;
  function toast(msg, kind = '') {
    const el = $('toast');
    el.textContent = msg;
    el.className = 'toast' + (kind ? ' is-' + kind : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
  }

  const connectionError = '无法连接 BFFD 本地服务，请确认 python server.py 正在运行，端口与当前页面一致。';
  async function api(path, body) {
    const opt = body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : undefined;
    const r = await fetch(path, opt).catch(() => { throw new Error(connectionError); });
    const data = await r.json().catch(() => null);
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new Error('BFFD 响应不完整，请核对当前状态后再操作。');
    if (!r.ok || data.ok === false) {
      throw Object.assign(new Error(data.error || `HTTP ${r.status}`), {rejected:true});
    }
    return data;
  }

  function fmtTime(ts) {
    if (!ts) return '';
    // "2026-12-10 01:30:00" -> "01:30"
    const m = String(ts).match(/(\d{2}:\d{2})/);
    return m ? m[1] : '';
  }

  // ---------------------------------------------------------------- 数据

  // 设置页连续改动时按操作顺序保存，避免较早的请求覆盖新值。
  let configQueue = Promise.resolve();

  // 轮询和手动操作可能同时拉取状态。旧响应不得覆盖已显示的新结果。
  let requested = 0, applied = 0;
  async function refresh() {
    const request = ++requested;
    try {
      const writes = configQueue;
      await writes;
      const state = await api('/api/state');
      if (request < applied) return;
      applied = request;
      S.disconnected = false;
      // 只在任务开始时自动展开，轮询时保留用户的收起或清空操作。
      if (state.job?.running && !S.state?.job?.running) S.logView = 'open';
      if (!S.state && state.job?.running) {
        leaveDraft();
        S.runId = state.job.record_id || null;
      }
      S.availableAt = Date.now() + (state.gemini?.cooldown || 0) * 1000;
      // 拉取状态的途中又有修改，这份配置已过时。
      if (S.state && writes !== configQueue) state.config = S.state.config;
      const configChanged = JSON.stringify(S.state?.config) !== JSON.stringify(state.config);
      let runsChanged = JSON.stringify(S.state?.runs) !== JSON.stringify(state.runs);
      if (S.starting && state.runs?.[0]?.id !== S.starting.previousId) {
        S.starting = null;
        runsChanged = true;
      }
      if (S.starting && !state.job?.running) {
        // 子进程在建档前退出时也不把上一次的回复算入本局。
        S.starting.status = state.job?.stopped ? 'stopped' : 'failed';
        runsChanged = true;
      }
      const memoryChanged = JSON.stringify(S.state?.memory) !== JSON.stringify(state.memory);
      S.state = state;
      renderAll({ configChanged, runsChanged, memoryChanged });
      if (S.state.job?.running || S.state.browser?.checking || S.state.gemini?.phase ||
          S.action === 'check' || S.action.startsWith('gemini-')) startPolling();
      else stopPolling();
    } catch (e) {
      if (request < applied) return;
      if (e.message !== connectionError) return toast('读状态失败：' + e.message, 'err');
      applied = request;
      if (!S.disconnected) toast(connectionError, 'err');
      S.disconnected = true;
      renderConnection();
      startPolling(); // 只重试读取本地状态，绝不重放登录、出题或发送请求。
    }
  }

  /** 当前该显示哪条记录：选中的那条，没有就取最新一条。 */
  function currentRun() {
    if (S.composeDraft) return null;
    if (!S.runId && S.starting) return S.starting;
    const list = S.state?.runs || [];
    if (!list.length) return null;
    if (S.runId) {
      const hit = list.find((r) => r.id === S.runId);
      if (hit) return hit;
    }
    return list[0];
  }

  // ---------------------------------------------------------------- 渲染

  function renderAll({ configChanged = false, runsChanged = true, memoryChanged = false } = {}) {
    if (!S.state) return;
    if (runsChanged) {
      renderHistory();
      renderStream();
    }
    renderTopbar();
    if (memoryChanged) renderMemory();
    if (configChanged) {
      renderConfig();
      applyUi();
    }
    renderConnection();
    renderLog();
  }

  function renderConnection() {
    const web = webMode();
    const {browser, job, config} = S.state || {};
    const sites = browser?.sites || {};
    const verifying = Object.values(sites).some(s => s.status === 'verifying');
    const restricted = Object.values(sites).some(s => ['challenge', 'forbidden'].includes(s.status));
    const checking = browser?.checking || S.action === 'check' ||
      (web && job?.running && job.mode === 'browser' && (!Object.keys(sites).length || verifying));
    const locked = !!(S.disconnected || job?.running || S.action || checking || !config || S.state?.gemini?.phase);
    $('threadBtn').disabled = locked;
    $('refreshDisplay').disabled = locked || !web || !browser?.window_open;
    for (const b of $('threadList').querySelectorAll('[data-open-thread]')) b.disabled = locked;
    const ready = Object.keys(SPEAKER).filter((k) => sites[k]?.status === 'ready').length;
    const onlyDraft = !browser?.setup && ready < 2 && Object.keys(SPEAKER).every(k =>
      sites[k]?.status === 'ready' || (sites[k]?.status === 'draft' && !sites[k].history));
    for (const b of document.querySelectorAll('#cfgMode button')) {
      const active = config?.mode === b.dataset.val;
      b.classList.toggle('is-on', active);
      b.setAttribute('aria-pressed', String(active));
    }
    document.querySelectorAll('#cfgMode button, #browserPanel button, #startBtn, #initMemBtn, #refreshSharedBtn, #resetChatBtn')
      .forEach(b => { b.disabled = locked; });
    for (const button of document.querySelectorAll('.hist-delete'))
      button.disabled = !!(S.action || browser?.checking || (job?.running && job.record_id === button.dataset.delete));
    renderGemini(locked);
    renderMedia(locked);
    renderResume(locked);
    if (S.disconnected) {
      $('modeDesc').textContent = '本地服务断开，暂时无法确认窗口状态。';
      const device = $('device');
      device.classList.remove('is-on');
      device.classList.add('is-off');
      device.querySelector('.device-text').textContent = '本地服务断开';
      device.querySelector('.device-serial').textContent = '重连中';
      device.title = $('webNotice').textContent = connectionError;
      return;
    }
    $('browserPanel').hidden = !web;
    $('splitToggle').hidden = $('splitHint').hidden = web;
    $('modeDesc').textContent = !web ? '通过 USB 调试操作手机上的两个 App。请先解锁并登录。' :
      browser?.window_open ? '普通 Chrome 扩展已连接 · 三站共用一个窗口' :
      '普通 Chrome · 在同一个窗口登录三站。扩展只需加载一次。';
    $('hintMode').textContent = web ? 'PC 网页 · 登录与连接 ↗' : '手机 ADB · 运行中请勿操作手机';
    $('startBtn').title = web ? '复用官网标签，有草稿或待发附件时暂停' : '开始对话';
    const empty = $('stream').querySelector('.empty-text');
    if (empty) empty.textContent = S.kind === 'gemini' ? '点「Gemini 出题」挑选开场，改到满意再开始。' :
      web ? '输入一个主题，让 DeepSeek 和 ChatGPT 在电脑浏览器中轮流回应。' :
      '输入一个主题，让手机上的 DeepSeek 和 ChatGPT 轮流回应。';
    $('initNote').textContent = web ? '将向两条私人会话各发送一次记忆抽取请求。请先核对链接。' :
      '过程中脚本会操作手机，请勿触碰屏幕。';
    renderHistoryFields();
    if (!web) return renderDevice();

    $('extensionSetup').hidden = !!browser?.window_open;
    $('extensionPath').value = browser?.extension_path || 'browser/extension';
    $('closeWebBtn').hidden = !browser?.window_open;
    $('connectWebBtn').hidden = !!browser?.window_open;
    $('connectWebBtn').textContent = S.action === 'connect' ? '连接中…' : '连接 Chrome';
    if (browser?.driver === 'extension' && !browser.window_open) {
      $('startBtn').disabled = $('initMemBtn').disabled = true;
      $('startBtn').title = '先在设置中连接普通 Chrome 扩展';
    }
    $('checkWebBtn').textContent = checking ? (verifying ? '等待验证…' : '检查中…') : '检查连接';
    for (const card of document.querySelectorAll('.web-provider')) {
      const login = card.querySelector('button');
      const state = sites[card.dataset.site];
      const draft = state?.status === 'draft' && !state.history && browser.window_open;
      login.textContent = draft ? '查看草稿 ↗' : state?.status === 'challenge' ? '返回原页 ↗' : '打开官网 ↗';
      login.title = draft ? '切回官网输入框，保留草稿' : '用普通 Chrome 打开或切回原标签';
      const site = SPEAKER[card.dataset.site].sub;
      login.setAttribute('aria-label', draft ? `查看 ${site} 草稿` : `打开 ${site} 官网`);
      const text = card.querySelector('.site-status');
      text.dataset.status = state?.status || '';
      text.textContent = state?.message || (checking ? '正在检查官网编辑器…' : '未检查');
    }
    const known = Object.keys(sites).length > 0;
    const el = $('device');
    el.classList.toggle('is-on', ready === 2 && !checking && !browser?.setup);
    const blocked = !!browser?.setup || (known && ready < 2 && !checking);
    el.classList.toggle('is-off', !checking && blocked);
    el.querySelector('.device-text').textContent = 'PC 网页';
    el.querySelector('.device-serial').textContent = checking ? (verifying ? '等待验证' : '检查中') :
      onlyDraft ? '请处理官网草稿' : known ? ready + ' / 2 就绪' : browser?.window_open ? '扩展已连接' : '连接 Chrome';
    const notice = S.action === 'connect' ? '请保留普通 Chrome 窗口，正在连接本地扩展…' :
      browser?.setup || (checking ? (job?.running ? '对话预检中，两站就绪后才会发送。' : '只检查页面状态，不发送消息。') :
      ready === 2 && browser?.window_open ? '两站均已就绪。保持专用窗口打开，开始前会直接核对当前页面。' :
      ready === 2 ? '两站上次检查均已就绪。每次对话开始前会重新检查。' :
      Object.values(sites).some(s => s.history) ? '请先手动处理原会话里的草稿，再初始化记忆。' :
      onlyDraft ? '检查连接和「开始对话」都会保留草稿。请先处理官网输入框里的文字和待发附件，再检查连接。' :
      Object.values(sites).some(s=>s.status === 'challenge') ?
        '已暂停。请在普通 Chrome 原标签中完成验证，保持窗口打开，再检查一次。' :
      restricted ? '官网拒绝访问。请在专用窗口核对访问权限，稍后再试。' :
      Object.values(sites).some(s => s.status === 'changed') ? '请在对应官网回到空白新对话，保留窗口并重新检查。' :
      browser?.window_open && !known ? '请在官网手动登录，保持专用窗口打开，再点「检查连接」。检查不会发送消息。' :
      known ? '部分网页尚未就绪。请根据上方提示处理后重新检查。' :
      '在 BFFD 打开的普通 Chrome 中加载扩展。已安装可直接检查连接。登录后请保持窗口打开。');
    el.title = notice;
    $('webNotice').textContent = notice;
    $('webNotice').classList.toggle('is-err', blocked);
  }

  function renderHistoryFields() {
    const mode = S.state?.config.mode;
    if (!mode || S.historyMode === mode) return;
    const web = webMode();
    const fields = { chatgpt: $('cfgHistChatgpt'), deepseek: $('cfgHistDeepseek') };
    const urls = { chatgpt: 'https://chatgpt.com/c/…', deepseek: 'https://chat.deepseek.com/a/chat/s/…' };
    if (S.historyMode) S.historyInputs[S.historyMode] = {};
    for (const [key, field] of Object.entries(fields)) {
      if (S.historyMode) S.historyInputs[S.historyMode][key] = field.value;
      field.type = web ? 'url' : 'text';
      field.placeholder = web ? urls[key] : SPEAKER[key].sub + ' 会话标题';
      field.setAttribute('aria-label', SPEAKER[key].sub + (web ? ' 私人会话链接' : ' 会话标题'));
      field.value = S.historyInputs[mode]?.[key] ?? (web ? '' : S.state.memory.histories?.[key] || '');
    }
    S.historyMode = mode;
    $('historyHint').textContent = web ? '在专用窗口打开两段历史对话，分别粘贴地址栏中的私人会话链接。分享链接不可用。' :
      '填入手机会话标题，点「初始化记忆」从这两段对话重新抽取。';
  }

  // 旧手机端偶尔会把上一轮的剪贴板内容记在对方名下。
  // 保留原始记录用于恢复核对，未核实的末轮不显示为另一方的发言。
  function pendingReply(run) {
    const msgs = run?.messages || [];
    return run?.mode !== 'browser' && run?.status === 'failed' && !run.end_reason && !run.game &&
      msgs.length > 2 && !msgs.at(-1).recovered && msgs.at(-1).text === msgs.at(-2).text;
  }

  function confirmedMessages(run) {
    const msgs = run.messages || [];
    return pendingReply(run) ? msgs.slice(0, -1) : msgs;
  }

  // 没有收到回复也可能是发送后超时，只在明确的预检失败时显示「未发送」。
  function preflightBlock(run) {
    if (run?.mode !== 'browser' || run.status !== 'failed' || run.messages?.length !== 1) return '';
    return Object.entries(run.preflight_blocked || {})
      .filter(([site]) => Object.hasOwn(SPEAKER, site))
      .map(([site, message]) => SPEAKER[site].sub + ' · ' + message).join('　');
  }

  function canResume(r) {
    if (!r?.id || !['failed','stopped'].includes(r.status) || r.end_reason || r.game || S.state.job?.running)
      return false;
    const first = r.messages?.[0];
    return r.messages?.length >= 2 || (r.mode === 'browser' && !Object.hasOwn(r,'preflight_blocked') &&
      r.messages?.length === 1 && Object.hasOwn(SPEAKER,r.starter) && first?.speaker === 'user' &&
      first.round === 0 && !first.sealed && typeof r.topic === 'string' && !!r.topic.trim() &&
      first.text?.trim() === r.topic.trim());
  }

  function renderResume(locked) {
    const r = currentRun();
    const messages = r?.messages || [];
    const cfg = S.state?.config;
    const available = canResume(r);
    const first = available && messages.length === 1;
    const link = $('firstUrl');
    link.hidden = !first || !!r.threads?.[r.starter];
    if (link.hidden || link.dataset.run !== r?.id) link.value = '';
    link.dataset.run = first ? r.id : '';
    link.readOnly = locked;
    $('startBtn').querySelector('span').textContent = available ? '另开新局' : '开始对话';
    $('resumeBar').hidden = !available;
    $('firstCheckBtn').hidden = !first;
    $('firstCheckBtn').disabled = true;
    $('resumeBtn').disabled = true;
    if (!available) return;
    const starter = SPEAKER[r.starter]?.sub;
    const peer = r.starter === 'deepseek' ? 'ChatGPT' : 'DeepSeek';
    const duplicate = pendingReply(r);
    const next = messages.length - Number(duplicate);
    const limit = cfg.max_rounds;
    const issue = !webMode() ? '请先在设置中切换到 PC 网页模式' :
      !S.state.browser?.window_open ? '请先在设置中连接 Chrome 并打开原会话' :
      next - 1 > limit ? '已记录的轮数超过当前上限，请先调整设置' : '';
    const note = S.syncNote?.id === r.id ? S.syncNote.text : '';
    if (first) {
      $('resumeTitle').textContent = `第 1 轮 · 待核对 ${starter} 回复`;
      $('resumeHint').textContent = issue || note || `请打开 ${starter} 原会话。核对只补回完整回复，不会发送消息。`;
      link.placeholder = `有多个 ${starter} 标签时，粘贴原会话链接`;
      $('firstCheckBtn').disabled = !!(locked || issue);
      return;
    }
    const agreed = cfg.auto_converge && messages.length >= 3 && messages.slice(-2).every(m=>m.suggests_end === true);
    const from = duplicate ? `第 ${next} 轮重复，先核对官网回复` :
      agreed ? '双方均建议收尾，核对后结束，不再转发' :
      next > limit ? '核对末轮后结束' : `从第 ${next} 轮继续 · ${next%2 ? starter : peer}`;
    $('resumeTitle').textContent = `${from} · 总上限 ${limit} 轮 · 自动收尾${cfg.auto_converge ? '开' : '关'}`;
    const blocked = messages.at(-1)?.sticker?.status === 'unsent';
    const payload = blocked ? '原题、公开回复和表情' : '原题和公开回复';
    const hint = r.peer_pending && next <= limit ?
      `请确认上方回复。继续后将${payload}发到 ${peer} 空白会话，不重发给 ${starter}。` +
        (blocked ? '开局附件不会重传。' : '') :
      blocked && next <= limit && !agreed && r.threads?.deepseek && r.threads?.chatgpt ?
        '请保留官网草稿。继续时核对两边原会话，正文和表情一致时复用原图，不重复上传。' :
      '继续前会核对原会话。';
    const policy = cfg.gemini_review ?
      '恢复时不读写记忆。正常结束后将主题和公开发言节选发给 Gemini 点评一次。' :
      '恢复时不读写记忆，不点评。';
    const smart = r.stickers === 'gemini' ? '本局沿用智能斗图，配图时会向 Gemini 提交立绘、设定和画面描述。' : '';
    $('resumeHint').textContent = (issue ? issue + '。' : note || hint) + smart + policy;
    $('resumeBtn').disabled = !!(locked || issue);
  }

  function renderDevice() {
    const d = S.state.device || {};
    const el = $('device');
    const txt = el.querySelector('.device-text');
    el.querySelector('.device-serial').textContent = d.connected ? d.serial : '';
    el.classList.toggle('is-on', !!d.connected);
    el.classList.toggle('is-off', !d.connected);
    if (d.connected && d.stale) {
      // 上次查到了、这次没查到：不能谎报未连接
      el.classList.remove('is-off');
      el.classList.add('is-on');
      txt.textContent = '手机已连接';
      el.title = '本次检测未响应，显示的是上一次的结果';
    } else if (d.connected) {
      txt.textContent = '手机已连接';
      el.title = d.serial;
    } else {
      txt.textContent = '手机未连接';
      el.title = d.error || 'adb devices 未检测到在线设备';
    }
  }

  function renderHistory() {
    const box = $('history');
    const list = S.state.runs || [];
    if (!list.length) {
      box.innerHTML = '<div class="hist-empty">还没有对话。<br>在下面填个主题开始第一轮。</div>';
      return;
    }
    const cur = currentRun();
    box.innerHTML = list
      .map((r) => {
        const sp = SPEAKER[r.starter] || SPEAKER.deepseek;
        const n = confirmedMessages(r).filter((m) => m.speaker !== 'user').length;
        const st = ['running', 'done', 'failed'].includes(r.status) ? r.status : 'stopped';
        const deletable = r.revision && ['done','failed','stopped'].includes(r.status);
        return `
          <div class="hist-row">
          <button class="hist-item${r.id === cur?.id ? ' is-active' : ''}" data-run="${esc(r.id)}">
            <img class="hist-avatar" src="${sp.avatar}" alt="">
            <div class="hist-body">
              <div class="hist-title">${r.mode === 'browser' ? '<span class="hist-mode">PC</span> ' : ''}${esc(r.topic)}</div>
              <div class="hist-meta">
                <span class="hist-badge hist-badge--${st}"></span>
                <span>${n} 轮${r.status === 'done' && r.end_reason === 'converged' ? ' · 已收敛' :
                  r.end_reason === 'revealed' ? ' · 已揭晓' : ''}${r.review?.status === 'done' ? ' · 点评' : ''}</span>
                <span>·</span>
                <span>${fmtTime(r.started)}</span>
              </div>
            </div>
          </button>
          ${deletable ? `<button type="button" class="hist-delete" data-delete="${esc(r.id)}"
            aria-label="删除本地会话 ${esc(r.topic)} ${esc(r.started)}" title="删除本地会话">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M3 6h18M9 6V3h6v3M5 6l1 14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1l1-14M10 10v7m4-7v7"/>
            </svg>
          </button>` : ''}
          </div>`;
      })
      .join('');
  }

  function renderTopbar() {
    const run = currentRun();
    const job = S.state.job || {};

    // 状态徽标：优先看后台任务，没有任务就看记录本身的状态
    const el = $('runState');
    const txt = $('runStateText');
    let cls = '';
    let label = '空闲';
    if (job.running) {
      cls = 'is-running';
      label = S.state.gemini?.phase === 'review' ? 'Gemini 点评中' : `运行中 · ${job.elapsed}s`;
    } else if (run) {
      cls = run.status === 'done' ? 'is-done' : run.status === 'failed' ? 'is-failed' : '';
      label = run.status === 'done' ? (run.end_reason === 'converged' ? '已收敛' : '已完成') :
        preflightBlock(run) ? '未发送' : run.status === 'failed' ? '中途失败' : '已停止';
    }
    el.className = 'run-state ' + cls;
    el.title = job.running ? job.label || '' : '';
    txt.textContent = label;

    $('topicCard').classList.toggle('is-empty', !run);
    if ($('threadDialog').open && $('threadDialog').dataset.run!==run?.id) $('threadDialog').close();
    $('threadBtn').hidden = !run?.revision || !Object.keys(run.threads || {}).length && !run.thread_ids?.gemini;
    $('topicTitle').title = run?.topic || '';
    $('topicMeta').title = run?.id || '';
    if (!run) {
      $('topicTitle').textContent = '新建对话';
      $('topicMeta').textContent = '';
      $('statRounds').textContent = '0 / 0';
      $('statStarter').textContent = '—';
      $('statMemory').textContent = '—';
      $('statChars').textContent = '0';
      $('roundTrack').innerHTML = '';
      return;
    }

    const msgs = confirmedMessages(run);
    const replies = msgs.filter((m) => m.speaker !== 'user');
    const max = run.max_rounds || 0;
    const doneRounds = replies.reduce((latest, m) => Math.max(latest, Number(m.round) || 0), 0);

    $('topicTitle').textContent = run.topic;
    $('topicMeta').textContent = run.started || '';
    $('statRounds').textContent = `${doneRounds} / ${max}`;
    $('statStarter').textContent = SPEAKER[run.starter]?.name || '—';
    // 开关开启也可能没有匹配的记忆，不能据此断言已注入。
    $('statMemory').textContent = !run.use_memory ? '关闭' : preflightBlock(run) ? '未注入' : '开启';
    // 与后端 Python 的 len 一致，非 BMP 字符（例如 🌊）只计一次。
    $('statChars').textContent = msgs.reduce((sum, m) => sum + Array.from(m.text || '').length, 0);

    const pips = [];
    for (let i = 1; i <= max; i++) {
      const c = i <= doneRounds ? 'is-done' :
        i === doneRounds + 1 && run.status === 'running' && !run.end_reason ? 'is-now' : '';
      pips.push(`<span class="round-pip ${c}"></span>`);
    }
    $('roundTrack').classList.toggle('is-dense', max > 18);
    $('roundTrack').innerHTML = pips.join('');
  }

  // 在文末时跟随最新消息。回看历史时保留已读比例，避免窗口变窄后跳回上文。
  let streamProgress = 1;
  let streamWidth = 0;
  let streamHeight = 0;
  let displayedRun = null;
  let frameCache;
  const rawReplies = new Set();

  // Load the selected record's visual structure separately from polling.
  function getFrames(run,i) {
    const message=run.messages[i];
    if (message.frames || !message.has_frames) return message.frames;
    if (!/^\d{8}-\d{6}(?:-\d{6})?$/.test(run.id)) return;
    if (frameCache?.id!==run.id || frameCache.revision!==run.revision) {
      const entry=frameCache={id:run.id,revision:run.revision};
      api('/api/runs/'+run.id).then(detail=>{
        if (frameCache!==entry || currentRun()?.id!==run.id || currentRun()?.revision!==entry.revision ||
            detail.id!==run.id) return;
        entry.messages=detail.messages;
        renderStream();
      }).catch(()=>{ entry.messages=[]; });
    }
    const match=frameCache.messages?.[i];
    if (match?.text===message.text && match.round===message.round) return match.frames;
  }

  function fitStream() {
    const box = $('stream');
    if (!box.clientWidth || !box.clientHeight) return;
    streamWidth = box.clientWidth;
    streamHeight = box.clientHeight;
    box.scrollTop = streamProgress * (box.scrollHeight - box.clientHeight);
  }

  function withSticker(run, message, slot) {
    const meta = message.sticker;
    const original = {text:message.text, image:''};
    if (!meta || !/^[0-9]{8}-[0-9]{6}(?:-[0-9]{6})?$/.test(run.id) ||
        !/^(?:[1-9][0-9]{0,8}|review)$/.test(slot)) return original;
    if (meta.status==='generating') {
      original.image = '<small class="sticker-caption" role="status">' +
        (run.status==='running' ? 'Gemini 正在画这张表情…' : '生图中断，未转发') + '</small>';
      return original;
    }
    if (meta.status==='text' || meta.missing) {
      original.image = '<small class="sticker-caption">表情仅显示文字</small>';
      return original;
    }
    const status = {local:'本地展示',sent:'已随正文提交',unsent:'正文和表情均未发送',
      unconfirmed:run.status==='running'?'等待提交':'提交未确认'};
    if (!Object.hasOwn(status,meta.status)) return original;
    const source = meta.source==='gemini' ? 'Gemini 生图 · ' : meta.source==='template' ? '本地模板 · ' : '';
    const url = '/api/runs/'+run.id+'/stickers/'+slot+'.png';
    const text = String(message.text).replace(/\n【表情[：:]([^】\n]+)】$/, (line,caption)=>
      caption===meta.caption ? '' : line).trimEnd();
    return {text,image:`<figure class="sticker">
      <a href="${url}" download="bffd-${slot}.png" title="下载表情">
        <img width="500" height="500" loading="lazy" src="${url}" alt="表情 · ${esc(meta.caption)}">
      </a><figcaption class="sticker-caption">${source}${status[meta.status]}</figcaption></figure>`};
  }

  function renderStream() {
    const box = $('stream');
    const run = currentRun();
    const runId = run?.id || null;
    const oldTop = box.scrollTop;
    const changed = displayedRun !== runId;
    if (changed) {
      streamProgress = 1;
      frameCache = null;
      rawReplies.clear();
    }
    displayedRun = runId;
    $('viewChat').classList.toggle('is-empty', !run);

    if (!run) {
      box.innerHTML = `
        <div class="empty">
          <div class="empty-avatars">
            <img src="assets/whale_avatar.png" alt="鲸鱼娘">
            <svg width="36" height="24" viewBox="0 0 36 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M5 7h26l-5-5M31 17H5l5 5"/>
            </svg>
            <img src="assets/dragon_avatar.png" alt="龙娘">
          </div>
          <div class="empty-title">让两个 AI 自己聊起来</div>
          <div class="empty-text">输入一个主题，让手机上的 DeepSeek 和 ChatGPT 轮流回应。</div>
        </div>`;
      return;
    }

    const msgs = confirmedMessages(run);
    if (!msgs.length) {
      box.innerHTML = `<div class="empty"><div class="empty-text">这条记录还没有内容。</div></div>`;
      return;
    }

    // 最后一条 AI 发言高亮
    let latestIdx = -1;
    msgs.forEach((m, i) => { if (m.speaker !== 'user') latestIdx = i; });

    const parts = [];
    let lastRound = -1;
    msgs.forEach((m, i) => {
      if (m.speaker === 'user') {
        parts.push(`
          <div class="msg--user">
            <span class="msg-tag">主 题</span>
            ${esc(m.text)}
          </div>`);
        return;
      }

      if (m.round !== lastRound && m.round > 0) {
        lastRound = m.round;
        parts.push(`<div class="round-sep" data-round="${esc(m.round)}">第 ${esc(m.round)} 轮</div>`);
      }

      const sp = SPEAKER[m.speaker] || SPEAKER.deepseek;
      const isLatest = i === latestIdx;
      const content = withSticker(run,m,m.round);
      const scene = run.stickers==='gemini' && m.sticker_scene?.match(/^【画面[：:]([^【】\r\n]+)】/u)?.[1];
      const direction = scene ? `<details class="sticker-scene"><summary>画面描述</summary>${esc(scene)}</details>` : '';
      const frames = getFrames(run,i);
      const plain = rawReplies.has(i);
      const body = plain ? esc(m.text) : window.renderReply?.(content.text,m.layout,frames) ?? esc(content.text);
      const visual = frames?.length || m.layout?.length ? '<span title="来自网页的文字、布局和矢量图形">网页排版</span>' : '';
      parts.push(`
        <div class="msg msg--${esc(m.speaker)}${isLatest ? ' is-latest' : ''}">
          <img class="msg-avatar" src="${sp.avatar}" alt="${esc(sp.name)}">
          <div class="msg-col">
            <div class="msg-head">
              <span class="msg-name">${esc(sp.name)}</span>
              <span>${esc(sp.sub)}</span>
              <span>${fmtTime(m.ts)}</span>
              ${visual}
              <button type="button" class="reply-source" data-index="${i}" aria-pressed="${plain}" title="切换网页排版和原始正文">${plain ? '排版' : '原文'}</button>
              ${m.recovered ? '<span class="msg-end">官网补回</span>' : ''}
              ${m.sealed ? '<span class="msg-end">独立交卷</span>' :
                m.suggests_end ? '<span class="msg-end">建议收尾</span>' :
                isLatest ? '<span class="msg-new">最新</span>' : ''}
            </div>
            <div class="msg-bubble">${body}</div>${content.image}${direction}
          </div>
        </div>`);
    });

    const blocked = preflightBlock(run);
    if (blocked) {
      parts.push(`<div class="end-note end-note--blocked" role="status">预检未通过，两站均未发送
        <small>${esc(blocked)}</small></div>`);
    }
    if (pendingReply(run)) {
      const last = run.messages.at(-1);
      const name = SPEAKER[last.speaker]?.sub || '本轮';
      parts.push(`<div class="round-sep" role="status">第 ${esc(last.round)} 轮 · ${name} 回复待核对</div>`);
    }

    if (run.status === 'done' && run.end_reason === 'revealed' && run.result) {
      const winner = SPEAKER[run.result.winner];
      const scores = Object.keys(SPEAKER).map(key =>
        SPEAKER[key].name + (run.result.correct[key] ? ' 猜对' : ' 未得分'));
      parts.push(`<div class="end-note" role="status">揭晓 · ${winner ? winner.name + ' 获胜' : '平局'}
        <small>${esc(scores.join('　/　'))}</small></div>`);
    } else if (run.status === 'done' && run.end_reason && latestIdx >= 0) {
      const reason = run.end_reason === 'converged' ? '双方均建议收尾' : '已到轮数上限';
      const updates = Object.entries(run.memory_updates || {}).map(([key, ok]) =>
        `${SPEAKER[key]?.sub || key} ${ok ? '记忆已更新' : '保留原记忆'}`);
      parts.push(`<div class="end-note" role="status">
        ${reason}，对话在第 ${esc(msgs[latestIdx].round)} 轮结束
        ${updates.length ? `<small>${esc(updates.join(' · '))}</small>` : ''}
      </div>`);
    }
    if (run.review) {
      const done = run.review.status === 'done';
      const content = withSticker(run,run.review,'review');
      parts.push(`<aside class="cat-review"><span class="cat-face" aria-hidden="true"></span>
        <div><b>猫娘 · Gemini ${done ? '点评' : '未完成点评'}</b>
        <p>${done ? (window.renderReplyInline?.(content.text) ?? esc(content.text)) : esc(run.review.error)}</p>${done ? content.image : ''}</div></aside>`);
    }
    box.innerHTML = parts.join('');

    if (streamProgress === 1) fitStream();
    else box.scrollTop = oldTop;
    if (initialLink?.[1] === runId && initialLink[2]) {
      const target = box.querySelector(`[data-round="${initialLink[2]}"]`);
      if (target) {
        box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top - 8;
        streamProgress = box.scrollTop / Math.max(1,box.scrollHeight-box.clientHeight);
      }
    }
    if (frameCache?.id!==runId || frameCache.messages) initialLink = null;
  }

  function renderMemory() {
    const mem = S.state.memory || {};

    const fill = (rootId, data, isShared) => {
      const root = $(rootId);
      if (!root) return;
      const facts = data?.facts || [];
      root.querySelector('[data-role="count"]').textContent = facts.length;

      const sub = root.querySelector('[data-role="sub"]');
      if (sub) {
        sub.textContent = data?.updated
          ? `更新于 ${data.updated} · 来源「${data.source_title || '—'}」`
          : '还没有记忆';
      }

      const bars = root.querySelector('[data-role="bars"]');
      if (bars) {
        const by = data?.by_category || {};
        const max = Math.max(1, ...CATS.map((c) => by[c] || 0));
        bars.innerHTML = CATS.map((c) => {
          const n = by[c] || 0;
          return `
            <div class="bar-row">
              <span class="bar-name">${c}</span>
              <span class="bar-track"><span class="bar-fill" style="width:${(n / max) * 100}%"></span></span>
              <span class="bar-num">${n}</span>
            </div>`;
        }).join('');
      }

      const box = root.querySelector('[data-role="facts"]');
      if (!facts.length) {
        box.innerHTML = '<div class="fact-empty">还没有记忆条目。跑一轮对话，或点右上角「初始化记忆」。</div>';
        return;
      }
      box.innerHTML = facts
        .map((f) => {
          const kws = (f.keywords || []).map((k) => `<span class="fact-kw">${esc(k)}</span>`).join('');
          return `
            <div class="fact">
              <div class="fact-head">
                <span class="fact-cat">${esc(f.category || '其他')}</span>
                ${kws}
              </div>
              <div class="fact-text">${esc(f.fact)}</div>
            </div>`;
        })
        .join('');
      void isShared;
    };

    fill('memDeepseek', mem.deepseek);
    fill('memChatgpt', mem.chatgpt);
    fill('memShared', mem.shared, true);

  }

  const numericSettings = {
    cfgRounds: ['max_rounds', 5], cfgTimeout: ['wait_timeout', 180],
    cfgGeminiTimeout: ['gemini_timeout', 300], cfgTopK: ['top_k', 6],
    cfgFactLen: ['max_fact_len', 60], cfgHistoryKeep: ['history_keep', 20],
  };

  function renderConfig() {
    const c = S.state.config || {};
    $('cfgTopic').value = c.topic || '';
    for (const [id, [key, fallback]] of Object.entries(numericSettings)) {
      $(id).value = c[key] ?? fallback;
    }
    $('cfgMemory').checked = c.use_memory !== false;
    $('cfgSplit').checked = c.use_split !== false;
    $('cfgConverge').checked = c.auto_converge !== false;
    $('cfgSearch').checked = c.gemini_search !== false;
    $('cfgReview').checked = !!c.gemini_review;

    document.querySelectorAll('#cfgStarter .seg-btn').forEach((b) => {
      b.classList.toggle('is-on', b.dataset.val === (c.starter || 'deepseek'));
    });

    // 只增不减的类别
    const keep = c.keep_always || ['角色', '设定'];
    $('cfgKeepAlways').innerHTML = CATS.map(
      (cat) => `<button type="button" class="chip${keep.includes(cat) ? ' is-on' : ''}" data-cat="${cat}">${cat}</button>`
    ).join('');

    renderConfigHints(c);
  }

  function renderConfigHints(c) {
    const useMemory = S.kind === 'gemini' ? S.pickedMemory ?? c.use_memory : c.use_memory;
    $('hintRounds').textContent = c.max_rounds ?? 5;
    $('hintConverge').textContent = c.auto_converge === false ? '关' : '开';
    $('hintStarter').textContent = SPEAKER[c.starter]?.name || '鲸鱼娘';
    $('hintMemory').textContent = useMemory === false ? '关' : '开';
    $('reviewHint').hidden = !c.gemini_review;
  }

  function renderLog() {
    const job = S.state.job || {};
    const bar = $('logbar');
    const body = $('logBody');
    // 运行中新建草稿仍保留停止入口，任务结束后连同标题一起隐藏。
    const cleared = S.logView === 'hidden';
    if (cleared) body.textContent = '';
    bar.hidden = cleared && !job.running;
    if (bar.hidden) {
      $('logTitle').textContent = '';
      return;
    }
    const collapsed = S.logView !== 'open';
    bar.classList.toggle('is-collapsed', collapsed);

    const reviewing = S.state.gemini?.phase === 'review';
    $('logTitle').textContent = reviewing && S.state.gemini.app_choice ? choiceHint :
      reviewing ? '对话已结束 · 等待 Gemini 点评' : job.running
      ? `运行中 · ${job.label || ''} · ${job.elapsed}s`
      : job.stopped ? '已停止' : job.exit === 0 ? '已完成' : job.exit != null ? `已退出（code ${job.exit}）` : '运行日志';
    $('toggleLogBtn').textContent = collapsed ? '展开' : '收起';
    $('stopBtn').hidden = !job.running || reviewing;
    if (cleared) return;

    const text = (job.log || []).join('\n');
    const atBottom = body.scrollTop + body.clientHeight >= body.scrollHeight - 40;
    body.textContent = text || '（还没有输出）';
    if (atBottom) body.scrollTop = body.scrollHeight;
  }

  /** 把 config.ui 写成 CSS 变量。 */
  function applyUi() {
    const ui = S.state?.config?.ui || {};
    const root = document.documentElement.style;
    root.setProperty('--deco-opacity', String(ui.bg_strength ?? 0.55));
    root.setProperty('--bubble-w', (ui.bubble_width ?? 0.72) * 100 + '%');
    root.setProperty('--font-body', (ui.font_size ?? 15) + 'px');

    $('cfgBg').value = Math.round((ui.bg_strength ?? 0.55) * 100);
    $('valBg').textContent = $('cfgBg').value + '%';
    $('cfgBubble').value = Math.round((ui.bubble_width ?? 0.72) * 100);
    $('valBubble').textContent = $('cfgBubble').value + '%';
    $('cfgFont').value = ui.font_size ?? 15;
    $('valFont').textContent = $('cfgFont').value + 'px';
  }

  // ---------------------------------------------------------------- 动作

  function switchView(view) {
    S.view = view;
    $('viewChat').hidden = view !== 'chat';
    $('viewSettings').hidden = view !== 'settings';
    $('navChat').classList.toggle('is-active', view === 'chat');
    $('navSettings').classList.toggle('is-active', view === 'settings');
    $('settingsTitle').hidden = view !== 'settings';
    $('topicCard').hidden = view !== 'chat';
    $('roundTrack').hidden = view !== 'chat';
    $('resetChatBtn').hidden = view !== 'chat';
  }

  function leaveDraft() {
    S.composeDraft = false;
    if (location.hash === '#new') history.replaceState(null, '', location.pathname + location.search);
  }

  // Only a reset topic survives reloads, never attachments or ordinary drafts.
  const resetKey = 'bffd.resetTopic';
  let trackingTopic = false;
  function storeTopic(text) {
    try {
      if (text) sessionStorage.setItem(resetKey, text);
      else sessionStorage.removeItem(resetKey);
      trackingTopic = !!text;
      return true;
    } catch {
      toast('无法在当前标签页保存题目，请先复制原题。', 'err');
      return false;
    }
  }

  function resetChat() {
    if ($('resetChatBtn').disabled || !S.state) return;
    const run = currentRun();
    if (run?.id) {
      if (!run.revision || !run.topic?.trim() || !['done','failed','stopped'].includes(run.status))
        return toast('当前记录还不能重置，请刷新后核对。', 'err');
      return askDelete(run.id, true);
    }
    // A launch can fail before creating a record. Never delete a previous run.
    const topic = run?.topic || S.drafts.manual || $('topicInput').value;
    if (Object.values(S.drafts).some(text => text.trim() && text !== topic) &&
        !window.confirm('重置会覆盖已有的未发草稿，是否继续？')) return;
    if (topic && !storeTopic(topic)) return;
    showResetDraft(topic);
  }

  function showResetDraft(topic) {
    S.composeDraft = true;
    S.runId = S.starting = S.cues = S.pickedMemory = S.syncNote = null;
    S.logView = 'hidden';
    S.drafts = {manual:topic, gemini:''};
    releaseMedia();
    clearTopics();
    $('cuePreview').replaceChildren();
    $('topicDialog').close();
    $('topicSearch').checked = S.state.config.gemini_search !== false;
    $('topicUseMemory').checked = !!S.state.config.use_memory;
    selectTopicMode('manual');
    clearTimeout(toastTimer);
    $('toast').hidden = true;
    history.replaceState(null, '', '#new');
    switchView('chat');
    renderAll();
    $('viewChat').scrollTop = $('stream').scrollTop = 0;
    $('topicInput').focus({preventScroll:true});
  }

  function startPolling() {
    if (S.pollTimer) return;
    S.pollTimer = setInterval(refresh, 1500);
  }

  function stopPolling() {
    clearInterval(S.pollTimer);
    S.pollTimer = null;
  }

  function saveConfig(patch, quiet) {
    configQueue = configQueue.then(async () => {
      try {
        const { config } = await api('/api/config', patch);
        // 用户可能已经开始编辑下一个字段，保存回执只更新摘要。
        if (S.state) S.state.config = config;
        renderConfigHints(config);
        if (canResume(currentRun())) renderConnection();
        if (!quiet) toast('配置已保存', 'ok');
        return true;
      } catch (e) {
        toast('保存失败：' + e.message, 'err');
        return false;
      }
    });
    return configQueue;
  }

  // 会提交消息的操作必须等设置写入成功。失败后展示已保存值，等用户确认后重试。
  async function requireSavedConfig() {
    const pending = configQueue;
    if (await pending !== false) return;
    if (configQueue === pending) {
      configQueue = Promise.resolve();
      renderConfig();
    }
    throw new Error('设置未保存，请重新核对');
  }

  function saveNumber(input) {
    const [key, fallback] = numericSettings[input.id];
    const n = input.valueAsNumber;
    const value = Number.isFinite(n) ? Math.min(+input.max, Math.max(+input.min, Math.trunc(n))) : fallback;
    input.value = value;
    return saveConfig({[key]: value});
  }

  async function startRun() {
    if ($('startBtn').disabled || !S.state) return;
    const topic = $('topicInput').value.trim() || (S.kind === 'manual' ? $('cfgTopic').value.trim() : '');
    if (!topic) {
      toast('先填一个主题', 'err');
      $('topicInput').focus();
      return;
    }
    const mode = S.state.config.mode;
    const draft = media[S.kind];
    S.action = 'start';
    renderConnection();
    try {
      await requireSavedConfig();
      if (S.state.config.mode !== mode) {
        await refresh();
        throw new Error('运行模式已改变，请核对后重新开始');
      }
      const body = { topic, mode, gemini_review: $('cfgReview').checked };
      if (draft !== media[S.kind]) throw new Error('设置已更改，请核对本局附件');
      if (draft.stickers) body.stickers = 'gemini';
      if (draft.files.length) {
        body.starter = draft.starter;
        body.attachment_scope = draft.scope;
        body.attachments = await encodeFiles(draft.files);
      }
      if (S.kind === 'gemini') {
        body.use_memory = S.pickedMemory ?? S.state.config.use_memory;
        body.share_topic = true;
      }
      const job = await api('/api/start', body);
      media[S.kind] = emptyMedia();
      if (S.kind === 'manual' && trackingTopic) storeTopic('');
      S.drafts[S.kind] = '';
      $('topicInput').value = '';
      if (S.kind === 'gemini') {
        S.pickedMemory = null;
        clearTopics();
      }
      renderConfigHints(S.state.config);
      S.starting = {
        previousId: S.state.runs?.[0]?.id, topic, status: 'running',
        max_rounds: S.state.config.max_rounds, starter: S.state.config.starter,
        use_memory: body.use_memory ?? S.state.config.use_memory,
        messages: [{speaker:'user', text:topic, round:0}],
      };
      S.runId = null; // 看最新那条
      leaveDraft();
      // 首次拉取新任务状态前，不能用上一局的输出重画日志。
      S.state.job = {running:true, mode, label:job.label, record_id:job.record_id, elapsed:0};
      S.logView = 'open';
      switchView('chat');
      renderAll();
      startPolling();
      await refresh();
      toast(webMode() ? '正在检查两个官网' : '已启动，别碰手机', 'ok');
    } catch (e) {
      toast('启动失败：' + e.message, 'err');
    } finally {
      S.action = '';
      renderConnection();
    }
  }

  async function stopRun() {
    try {
      await api('/api/stop', {});
      await refresh();
      toast('已停止', 'ok');
    } catch (e) {
      toast('停止失败：' + e.message, 'err');
    }
  }

  // 只响应点选历史或核对按钮，不在轮询、刷新或切回浏览器时反复读取官网。
  async function syncSelection() {
    const run = currentRun();
    if (!canResume(run) || run.id !== S.runId || S.action || !webMode() ||
        !S.state.browser?.window_open || S.state.browser.checking || S.state.gemini?.phase) return;
    S.action = 'sync';
    const link = !$('firstUrl').hidden && $('firstUrl').value.trim();
    const note = S.syncNote = {id:run.id, text:'正在核对已打开的原会话，不会发送消息…'};
    renderConnection();
    try {
      const result = await api('/api/runs/sync', {
        id:run.id, ended:run.ended || '', messages:run.messages.length, ...(link ? {first_url:link} : {}),
      });
      note.text = result.recovered === 1 || run.peer_pending ? '' :
        (result.recovered ? `已从官网补回第 ${result.recovered} 轮。` : '已核对官网原会话。');
      await refresh();
    } catch (e) {
      note.text = '本地记录未改动。' + e.message;
    } finally {
      S.action = '';
      renderConnection();
      if (S.runId && S.runId !== run.id && !S.composeDraft) syncSelection();
    }
  }

  // This dialog never accepts a URL or text as a destination. The server
  // resolves the saved provider ID against the selected record's revision.
  const siteNames = {deepseek:'DeepSeek',chatgpt:'ChatGPT',gemini:'Gemini 点评'};
  function renderThreads(run) {
    $('threadDialog').dataset.run=run.id;
    $('threadTopic').textContent = run.topic;
    const ids = run.thread_ids || {};
    $('threadList').innerHTML = Object.entries(siteNames).map(([site,name])=>{
      if (!run.threads?.[site] && !ids[site] && !(site==='gemini' && run.review?.status==='done')) return '';
      const id = typeof ids[site]==='string' && /^[A-Za-z0-9_-]{1,128}$/.test(ids[site]) ? ids[site] : '';
      const icon = site==='gemini' ? '<span class="cat-face" aria-hidden="true"></span>' :
        `<img src="${SPEAKER[site].avatar}" alt="">`;
      return `<div class="modal-hist thread-item">${icon}
        <div><b>${name}</b>${id ? `<code>${esc(id)}</code>` :
          '<small>尚未关联，请打开官网原页后更新排版</small>'}</div>
        ${id ? `<div>
          <button type="button" data-copy-thread="${site}" aria-label="复制 ${name} 会话 ID">复制 ID</button>
          <button type="button" data-open-thread="${site}" aria-label="打开 ${name} 原会话">打开 ↗</button>
        </div>` : ''}
      </div>`;
    }).join('');
    $('refreshDisplay').hidden = !Object.keys(run.threads || {}).length;
  }

  async function viewThread(site) {
    const run=currentRun();
    if (!run || S.action || !run.thread_ids?.[site]) return;
    S.action='view-thread';
    renderConnection();
    try {
      await api('/api/runs/open',{id:run.id,revision:run.revision,site});
      $('threadHint').textContent=`已在 BFFD 的 Chrome 窗口打开 ${siteNames[site]} 原会话。`;
    } catch (e) {
      $('threadHint').textContent=e.message;
    } finally {
      S.action='';
      renderConnection();
    }
  }

  async function updateDisplay() {
    const run=currentRun();
    if (!run || S.action || $('refreshDisplay').disabled) return;
    S.action='refresh-display';
    $('threadHint').textContent='正在从官网原页核对已保存的回答…';
    renderConnection();
    let status;
    try {
      const result=await api('/api/runs/refresh',{id:run.id,revision:run.revision});
      await refresh();
      status = result.supported ?
        `已核对 ${result.matched}/${result.total} 条，更新 ${result.updated} 条排版。` :
        '请在 Chrome 重新加载 BFFD 1.1.27 或更新版本后再读取排版。';
      if (result.linked) status+=`已关联 ${result.linked} 个官网会话。`;
      if (result.supported && result.total>result.matched)
        status+='未匹配的回答保留原样。可先打开原页，等消息显示后再更新。';
    } catch (e) {
      status=e.message;
    } finally {
      S.action='';
      if ($('threadDialog').open && currentRun()?.id===run.id) {
        renderThreads(currentRun());
        $('threadHint').textContent=status;
      } else toast(status);
      renderConnection();
    }
  }

  let deleteTarget;
  function askDelete(id, reset = false) {
    const run = S.state.runs.find(r => r.id === id);
    if (S.action || !run?.revision || !['done','failed','stopped'].includes(run.status)) return;
    const n = confirmedMessages(run).filter(m=>m.speaker !== 'user').length;
    const status = {done:'已完成',failed:'失败',stopped:'已停止'}[run.status];
    deleteTarget = {id, revision:run.revision, topic:reset ? run.topic : null};
    $('deleteTitle').textContent = reset ? '重置本局并保留原题？' : '删除这条本地会话？';
    $('deleteConfirm').textContent = reset ? '确认重置' : '确认删除';
    const drafts = {...S.drafts, [S.kind]:$('topicInput').value};
    const overwrite = Object.values(drafts).some(text => text.trim() && text !== run.topic);
    $('deleteNote').textContent = (reset
      ? '将移除本局本地记录、点评和表情，清空附件和候选题。原题回填到手动输入框，当前标签页刷新后仍保留。' +
        (overwrite ? '这会覆盖已有的未发草稿。' : '')
      : '将永久删除这条本地历史和其中的点评。') + '官网对话、记忆和恢复备份不受影响。';
    $('deleteTopic').textContent = run.topic;
    $('deleteMeta').textContent = `${run.started || id} · ${n} 轮 · ${status}`;
    $('deleteDialog').showModal();
  }

  async function deleteRun() {
    if (S.action || !$('deleteDialog').open || !deleteTarget) return;
    const {id, revision, topic} = deleteTarget;
    const reset = topic !== null;
    const wasCurrent = currentRun()?.id === id;
    const previous = trackingTopic ? S.drafts.manual : '';
    if (reset && ($('resetChatBtn').disabled || !wasCurrent)) {
      $('deleteDialog').close();
      return toast('当前会话已变化，请重新核对。', 'err');
    }
    if (reset && !storeTopic(topic)) {
      $('deleteDialog').close();
      return;
    }
    S.action = 'delete';
    $('deleteDialog').close();
    renderConnection();
    try {
      await api('/api/runs/delete', {id, revision});
      S.state.runs = S.state.runs.filter(r => r.id !== id);
      if (reset) {
        showResetDraft(topic);
        return;
      }
      if (wasCurrent) {
        S.runId = S.starting = S.syncNote = null;
        S.composeDraft = true;
      }
      if (S.state.job?.record_id === id) S.logView = 'hidden';
      renderAll();
      toast('本地会话已删除', 'ok');
    } catch (e) {
      // If the response was lost the deletion may have succeeded. Keep the saved topic.
      if (reset && e.rejected) storeTopic(previous);
      toast(e.message, 'err');
    } finally {
      S.action = '';
      await refresh();
      renderConnection();
    }
  }

  async function resumeRun() {
    const run = currentRun();
    if (!run || S.action || $('resumeBtn').disabled || $('resumeBar').hidden) return;
    S.action = 'resume';
    S.syncNote = null;
    renderConnection();
    try {
      await requireSavedConfig();
      const {max_rounds,auto_converge} = S.state.config;
      await api('/api/resume', {id:run.id,mode:'browser',max_rounds,auto_converge,
        gemini_review:$('cfgReview').checked,ended:run.ended || '',messages:run.messages.length});
      S.runId = run.id;
      S.starting = null;
      leaveDraft();
      S.logView = 'open';
      streamProgress = 1;
      switchView('chat');
      startPolling();
      await refresh();
      renderAll();
    } catch (e) {
      toast('恢复失败：' + e.message, 'err');
    } finally {
      S.action = '';
      renderConnection();
    }
  }

  function openInitConfirm() {
    if (webMode() && (!$('cfgHistChatgpt').value.trim() || !$('cfgHistDeepseek').value.trim())) {
      const field = !$('cfgHistChatgpt').value.trim() ? $('cfgHistChatgpt') : $('cfgHistDeepseek');
      field.focus();
      toast('请填写两个官网的私人会话链接', 'err');
      return;
    }
    $('confirmHistChatgpt').textContent = $('cfgHistChatgpt').value.trim() || '（未填）';
    $('confirmHistDeepseek').textContent = $('cfgHistDeepseek').value.trim() || '（未填）';
    $('confirmModal').hidden = false;
  }

  async function doInitMemory() {
    $('confirmModal').hidden = true;
    const histories = {
      chatgpt: $('cfgHistChatgpt').value.trim(),
      deepseek: $('cfgHistDeepseek').value.trim(),
    };
    S.action = 'init';
    renderConnection();
    try {
      await requireSavedConfig();
      await api('/api/memory/init', { histories, mode: S.state.config.mode });
      S.logView = 'open';
      startPolling();
      await refresh();
      toast(webMode() ? '正在检查网页会话' : '开始初始化记忆，别碰手机', 'ok');
    } catch (e) {
      toast('初始化失败：' + e.message, 'err');
    } finally {
      S.action = '';
      renderConnection();
    }
  }

  function showConnection() {
    switchView('settings');
    document.querySelector('.settings-scroll').scrollTop = 0;
  }

  // 测速与登录状态分开。只在用户点检查时取一次样本，慢网按实际收到的字节估算。
  let speedProbe;
  async function measureSpeed() {
    speedProbe?.abort();
    const probe = speedProbe = new AbortController();
    const out = $('netSpeed');
    out.textContent = 'Cloudflare · 测速中…';
    const size = 512 * 1024;
    const timer = setTimeout(() => probe.abort(), 8000);
    const start = performance.now();
    let first = 0, bytes = 0;
    try {
      const res = await fetch('https://speed.cloudflare.com/__down?bytes=' + size, {
        signal:probe.signal, cache:'no-store', credentials:'omit', referrerPolicy:'no-referrer', redirect:'error',
      });
      if (!res.ok || !res.body || res.headers.get('content-type')?.includes('text/html')) throw new Error();
      first = Math.round(performance.now() - start);
      const reader = res.body.getReader();
      while (bytes < size) {
        const {value,done} = await reader.read();
        if (done) break;
        bytes += value.byteLength;
      }
      if (bytes !== size) throw new Error();
    } catch {
      if (probe !== speedProbe) return;
      if (!probe.signal.aborted || !bytes) {
        out.textContent = probe.signal.aborted ? 'Cloudflare · 测速超时' : 'Cloudflare · 测速失败';
        return;
      }
    } finally {
      clearTimeout(timer);
    }
    if (probe !== speedProbe) return;
    const mbps = bytes * 8 / Math.max(1, performance.now() - start) / 1000;
    out.textContent = `Cloudflare · 首包 ${first} ms · 下载 ${mbps.toFixed(2)} Mbps` +
      (bytes < size ? '（超时估算）' : '');
  }

  async function changeConnection(action, payload) {
    if (S.action || !S.state) return;
    const viewDraft = action === 'login' && S.state.browser?.sites?.[payload.site]?.status === 'draft';
    S.action = action;
    if (action === 'check') S.state.browser.sites = {};
    renderConnection();
    let problem = '';
    try {
      if (action === 'config') {
        await saveConfig(payload);
      } else {
        await configQueue;
        if (action === 'check') {
          measureSpeed();
          renderConnection();
          startPolling();
        }
        await api('/api/browser/' + action, payload);
        if (action === 'login') toast(viewDraft ? '请手动处理官网草稿，再回来检查。' :
          '请在官网登录，保持窗口打开后检查连接。', 'ok');
        if (action === 'close') toast('已断开扩展，Chrome 和官网标签保持打开。', 'ok');
        if (action === 'connect') toast('扩展已连接，可登录三站或检查连接。','ok');
      }
    } catch (err) {
      problem = err.message;
      toast(problem, 'err');
    } finally {
      S.action = '';
      await refresh();
      renderConnection();
      if (problem) {
        $('webNotice').textContent = problem;
        $('webNotice').classList.add('is-err');
      }
    }
  }

  // Gemini 只向本次草稿提供候选题。唯一的开局入口仍是 startRun。
  const phaseText = {
    searching: '正在向 Gemini 征集公开网络灵感…', writing: '正在创作候选题…',
    check: '正在检查 Gemini…', review: '正在点评本局…', login: '正在打开 Gemini 标签页…',
  };
  const selection = () => Object.fromEntries(Object.keys(SPEAKER).map(site =>
    [site, Array.from($('cuePreview').querySelectorAll(`[data-site="${site}"]:checked`), el => el.value)]));

  const choiceHint = '请在 Gemini 标签页手动选择是否关联应用，处理后自动继续读取，请勿重发。';
  function renderGemini(locked) {
    const info = S.state?.gemini || {};
    const phase = info.phase || (S.action.startsWith('gemini-') ? S.action.slice(7) : '');
    const notice = $('geminiStatus');
    const busy = S.state?.browser?.checking || S.action === 'check' ? '正在检查双站连接，请稍后再登录' :
      S.state?.job?.running ? '当前任务结束后可登录 Gemini' : '';
    notice.textContent = S.disconnected ? connectionError + ' 正在重连…' :
      info.app_choice ? choiceHint :
      phaseText[phase] || busy || info.site?.message || '未检查';
    notice.dataset.status = S.disconnected ? 'error' : phase || (busy ? 'busy' : info.site?.status || '');
    $('geminiLogin').disabled = locked;
    $('geminiCheck').disabled = locked;
    for (const b of document.querySelectorAll('#topicModes button'))
      b.disabled = locked;
    $('startBtn').disabled = locked || (S.kind === 'gemini' && !$('topicInput').value.trim());
    $('topicInput').readOnly = S.action === 'start' || S.action === 'delete';
    const use = $('topicUseMemory').checked;
    const web = $('topicSearch').checked;
    $('cuePreview').hidden = !use;
    for (const el of $('topicDialog').querySelectorAll('input, #topicOptions button'))
      el.disabled = locked;
    const missing = use && Object.values(selection()).some(items => !items.length);
    $('topicDisclosure').textContent = (use ?
      '仅发送上方勾选的摘录，开始对话后按常规记忆规则检索和更新。' :
      '本局不用 BFFD 记忆，会请 Gemini 设计双人游戏。') +
      (web && (use || media.topics.files.length) ? '先公开取材，再另开对话创作，共请求两次。' :
        web ? '一次请求，邀请 Gemini 搜索公开网页。' : '一次请求，要求 Gemini 不联网。');
    const cooldown = Math.ceil((S.availableAt - Date.now()) / 1000);
    clearTimeout(S.cooldownTimer);
    if (cooldown > 0 && $('topicDialog').open)
      S.cooldownTimer = setTimeout(renderConnection, 1000);
    $('generateTopics').disabled = !!(locked || missing || cooldown > 0);
    const status = $('topicStatus');
    status.classList.toggle('is-err', !!S.generationError);
    status.textContent = (info.app_choice && choiceHint) || phaseText[phase] || S.generationError ||
      (missing ? '请双方各选至少一条，或取消本局记忆。' :
        cooldown > 0 ? String(cooldown) + ' 秒后可再次出题' : S.topics.length ? '点击一题放进输入框' : '');
  }

  async function geminiRequest(action, body = {}) {
    if (S.action || !S.state) return;
    S.action = 'gemini-' + (action === 'topics' ? body.web_search ? 'searching' : 'writing' : action);
    S.generationError = '';
    renderConnection();
    let problem;
    try {
      if (action === 'topics') {
        const draft = media.topics;
        await requireSavedConfig();
        if (draft.files.length) {
          if (draft!==media.topics || !webMode()) throw new Error('模式已更改，请重新选择附件');
          body = {...body,attachments:await encodeFiles(draft.files)};
        }
      } else await configQueue;
      startPolling();
      if (action === 'login') toast('请在 Gemini 标签登录后保持窗口打开。','ok');
      return await api('/api/gemini/' + action, body);
    } catch (err) {
      problem = err.message;
      if (action === 'topics') S.generationError = problem;
      else toast(problem, 'err');
    } finally {
      S.action = '';
      await refresh();
      renderConnection();
      if (problem && action !== 'topics' && !S.disconnected) $('geminiStatus').textContent = problem;
    }
  }

  function clearTopics() {
    S.topics = [];
    S.batch = null;
    S.generationError = '';
    $('topicOptions').replaceChildren();
    $('topicSources').replaceChildren();
  }

  async function showCues() {
    const box = $('cuePreview');
    box.replaceChildren();
    S.generationError = '';
    const ticket = S.cues = {};
    renderConnection();
    if (!$('topicUseMemory').checked) return;
    try {
      const {choices} = await api('/api/gemini/preview', {});
      if (ticket !== S.cues || !$('topicUseMemory').checked) return;
      box.innerHTML = Object.entries(SPEAKER).map(([site, sp]) => {
        const saved = S.batch?.selected?.[site];
        const list = choices[site].map((item,i) =>
            `<label><input type="checkbox" data-site="${site}" value="${esc(item.id)}" ${(saved ? saved.includes(item.id) : i === 0) ? 'checked' : ''}>
          <span>${esc(item.category)} · ${esc(item.text)}</span></label>`);
        return `<fieldset><legend>${sp.sub}</legend>${list.join('') || '暂无可选摘录'}</fieldset>`;
      }).join('');
      if (S.batch && JSON.stringify(S.batch.selected) !== JSON.stringify(selection())) clearTopics();
    } catch (e) {
      if (ticket !== S.cues) return;
      clearTopics();
      S.generationError = e.message;
    }
    renderConnection();
  }

  function showTopics() {
    $('topicUseMemory').checked = S.batch?.use_memory ?? S.pickedMemory ?? S.state.config.use_memory;
    $('topicSearch').checked = S.batch?.web_search ?? (S.state.config.gemini_search !== false);
    $('topicDialog').showModal();
    showCues();
  }

  async function generateTopics() {
    const use = $('topicUseMemory').checked;
    const search = $('topicSearch').checked;
    const options = {use_memory:use, web_search:search, selected:use ? selection() : undefined};
    const result = await geminiRequest('topics', options);
    if (!result) return;
    media.topics = emptyMedia();
    S.batch = options;
    S.topics = result.topics;
    const choices = S.topics.map((topic, i) => {
      const b = document.createElement('button');
      b.innerHTML = `<b>0${i+1}</b><span>${esc(topic)}</span>`;
      b.onclick = () => {
        S.pickedMemory = use;
        $('topicInput').value = S.drafts.gemini = topic;
        $('topicDialog').close();
        renderConfigHints(S.state.config);
        renderConnection();
        $('topicInput').focus();
      };
      return b;
    });
    $('topicOptions').replaceChildren(...choices);
    const sources = $('topicSources');
    sources.textContent = !search ? '本批未要求联网。' : result.sources.length ?
      'Gemini 附带的来源，内容未独立核实　' : '本批已请求联网，没有可核对的公开来源链接。';
    function link(url, name) {
      const a = document.createElement('a');
      a.href = url;
      if (a.protocol !== 'https:') return;
      a.rel = 'noopener noreferrer';
      a.target = '_blank';
      a.textContent = (name || a.hostname.replace(/^www\./,'')) + ' ↗';
      sources.append(a, ' ');
    }
    for (const url of result.sources) link(url);
    if (result.inspiration) {
      sources.append(document.createElement('br'), '本批内置玩法参考　');
      link(result.inspiration.url, result.inspiration.name);
    }
    renderConnection();
    if (!$('topicDialog').open) toast('候选题已准备好，点击「Gemini 出题」查看', 'ok');
  }

  function selectTopicMode(kind) {
    S.kind = kind;
    const input = $('topicInput');
    for (const x of $('topicModes').querySelectorAll('button'))
      x.setAttribute('aria-pressed', String(x.dataset.kind === kind));
    input.value = S.drafts[kind] || '';
    input.placeholder = kind === 'gemini' ? '选一题再编辑，点击「开始对话」发送' : '这一轮聊什么？';
    renderConfigHints(S.state.config);
    renderConnection();
  }

  function bindGemini() {
    $('topicModes').onclick = e => {
      const b = e.target.closest('[data-kind]');
      if (!b || b.disabled || !S.state) return;
      S.drafts[S.kind] = $('topicInput').value;
      selectTopicMode(b.dataset.kind);
      if (S.kind === 'gemini') showTopics();
    };
    $('topicInput').oninput = () => {
      S.drafts[S.kind] = $('topicInput').value;
      if (S.kind === 'manual' && trackingTopic) storeTopic(S.drafts.manual);
      if (S.kind === 'gemini') renderConnection();
    };
    $('topicUseMemory').onchange = () => { clearTopics(); showCues(); };
    $('cuePreview').onchange = $('topicSearch').onchange = () => { clearTopics(); renderConnection(); };
    $('dismissTopics').onclick = () => $('topicDialog').close();
    $('generateTopics').onclick = generateTopics;
    $('goGemini').onclick = () => {
      $('topicDialog').close();
      switchView('settings');
      $('musePanel').scrollIntoView({block:'center'});
    };
    for (const action of ['Login','Check'])
      $('gemini' + action).onclick = () => geminiRequest(action.toLowerCase());
    for (const [id,key] of [['cfgSearch','gemini_search'],['cfgReview','gemini_review']]) {
      $(id).onchange = async () => {
        if (!await saveConfig({[key]: $(id).checked})) $(id).checked = !!S.state.config[key];
      };
    }
  }

  // ---------------------------------------------------------------- 事件

  function bind() {
    const stream = $('stream');
    window.addEventListener('hashchange', () => {
      const link = runLink();
      if (!link || !S.state || S.state.job?.running || !S.state.runs.some(r=>r.id===link[1])) return;
      initialLink = link;
      S.runId = link[1];
      leaveDraft();
      switchView('chat');
      renderAll();
    });
    stream.addEventListener('click', event => {
      const button = event.target.closest('.reply-source');
      if (!button) return;
      const run = currentRun();
      const index = Number(button.dataset.index);
      const message = confirmedMessages(run)[index];
      const bubble = button.closest('.msg-col').querySelector('.msg-bubble');
      const plain = button.getAttribute('aria-pressed') !== 'true';
      const top = button.getBoundingClientRect().top;
      if (plain) {
        rawReplies.add(index);
        bubble.textContent = message.text;
      } else {
        rawReplies.delete(index);
        const {text} = withSticker(run,message,message.round);
        bubble.innerHTML = window.renderReply?.(text,message.layout,getFrames(run,index)) ?? esc(text);
      }
      button.setAttribute('aria-pressed',String(plain));
      button.textContent = plain ? '排版' : '原文';
      stream.scrollTop += button.getBoundingClientRect().top - top;
    });
    stream.addEventListener('scroll', () => {
      // 布局变动也会产生滚动事件，等 ResizeObserver 恢复位置后再记下进度。
      if (stream.clientWidth !== streamWidth || stream.clientHeight !== streamHeight) return;
      const range = stream.scrollHeight - streamHeight;
      if (range > 0) streamProgress = range - stream.scrollTop < 12 ? 1 : stream.scrollTop / range;
    }, { passive: true });
    new ResizeObserver(fitStream).observe(stream);

    $('navChat').onclick = () => switchView('chat');
    $('navSettings').onclick = () => switchView('settings');
    $('device').onclick = $('hintMode').onclick = showConnection;
    $('cfgMode').onclick = (e) => {
      const b = e.target.closest('button');
      if (b && !b.disabled && !b.classList.contains('is-on')) changeConnection('config', {mode: b.dataset.val});
    };
    $('checkWebBtn').onclick = () => changeConnection('check', {});
    $('connectWebBtn').onclick = () => changeConnection('connect', {});
    $('extensionsBtn').onclick = () => changeConnection('extensions', {});
    $('copyExtensionPath').onclick = async () => {
      const path = $('extensionPath');
      path.select();
      try { await navigator.clipboard.writeText(path.value); toast('扩展目录已复制','ok'); }
      catch { toast('路径已选中，请手动复制。'); }
    };
    $('closeWebBtn').onclick = () => changeConnection('close', {});
    document.querySelectorAll('.web-provider button').forEach((b) => {
      b.onclick = () => changeConnection('login', {site:b.closest('.web-provider').dataset.site});
    });
    window.addEventListener('focus', () => {
      if ((S.view === 'settings' || S.state?.browser?.window_open || S.state?.gemini?.window_open) &&
          !S.action && !S.pollTimer) refresh();
    });
    $('newBtn').onclick = () => {
      S.composeDraft = true;
      S.logView = 'hidden';
      switchView('chat');
      renderAll();
      $('topicInput').focus();
    };

    $('startBtn').onclick = startRun;
    $('resetChatBtn').onclick = resetChat;
    $('firstCheckBtn').onclick = () => {
      S.runId = currentRun()?.id;
      syncSelection();
    };
    $('resumeBtn').onclick = resumeRun;
    $('topicInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && !e.shiftKey && S.kind === 'manual') {
        e.preventDefault();
        startRun();
      }
    });
    bindGemini();
    bindMedia();

    $('stopBtn').onclick = stopRun;
    $('toggleLogBtn').onclick = () => {
      S.logView = S.logView === 'open' ? 'collapsed' : 'open';
      renderLog();
    };

    // 历史列表
    $('threadBtn').onclick = () => {
      const run=currentRun();
      if (!run) return;
      renderThreads(run);
      $('threadHint').textContent = webMode() && S.state.browser?.window_open ?
        '只核对已有回答并补充排版，不发送消息。' : '更新排版需在 PC 网页模式连接扩展。';
      $('threadDialog').showModal();
    };
    $('threadClose').onclick = () => $('threadDialog').close();
    $('refreshDisplay').onclick = updateDisplay;
    $('threadList').onclick = async e => {
      const button = e.target.closest('button');
      if (!button) return;
      if (button.dataset.openThread) return viewThread(button.dataset.openThread);
      const site=button.dataset.copyThread;
      try {
        await navigator.clipboard.writeText(currentRun().thread_ids[site]);
        $('threadHint').textContent=`已复制 ${siteNames[site]} 会话 ID。`;
      } catch {
        $('threadHint').textContent='请直接选中会话 ID 复制。';
      }
    };
    $('deleteCancel').onclick = () => $('deleteDialog').close();
    $('deleteConfirm').onclick = deleteRun;
    $('deleteDialog').onclose = () => { deleteTarget = null; };
    $('history').addEventListener('click', (e) => {
      const remove = e.target.closest('[data-delete]');
      if (remove) return askDelete(remove.dataset.delete);
      const item = e.target.closest('[data-run]');
      if (!item) return;
      if (S.action !== 'sync') S.syncNote = null;
      S.runId = item.dataset.run;
      leaveDraft();
      switchView('chat');
      renderAll();
      syncSelection();
    });

    // 初始化记忆
    $('initMemBtn').onclick = openInitConfirm;
    $('confirmCancel').onclick = () => { $('confirmModal').hidden = true; };
    $('confirmOk').onclick = doInitMemory;
    $('confirmModal').addEventListener('click', (e) => {
      if (e.target === $('confirmModal')) $('confirmModal').hidden = true;
    });

    $('refreshSharedBtn').onclick = async () => {
      try {
        await api('/api/memory/refresh', {});
        await refresh();
        toast('共享层已重建', 'ok');
      } catch (e) {
        toast('重建失败：' + e.message, 'err');
      }
    };

    // 只提交改动的字段，避免旧页面覆盖另一个控制台刚保存的设置。
    $('cfgTopic').onchange = () => saveConfig({topic: $('cfgTopic').value.trim()});
    for (const id of Object.keys(numericSettings)) {
      $(id).onchange = () => saveNumber($(id));
    }
    for (const [id, key] of [['cfgMemory','use_memory'], ['cfgSplit','use_split'], ['cfgConverge','auto_converge']]) {
      $(id).onchange = () => saveConfig({[key]: $(id).checked});
    }

    $('cfgStarter').addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn');
      if (!b) return;
      document.querySelectorAll('#cfgStarter .seg-btn').forEach((x) => x.classList.toggle('is-on', x === b));
      saveConfig({starter: b.dataset.val});
    });

    $('cfgKeepAlways').addEventListener('click', (e) => {
      const c = e.target.closest('.chip');
      if (!c) return;
      c.classList.toggle('is-on');
      saveConfig({keep_always: [...document.querySelectorAll('#cfgKeepAlways .chip.is-on')].map(chip => chip.dataset.cat)});
    });

    // 外观滑块：拖动时实时预览，松手才存
    const sliders = {cfgBg: ['bg_strength', 100], cfgBubble: ['bubble_width', 100], cfgFont: ['font_size', 1]};
    Object.entries(sliders).forEach(([id, [key, scale]]) => {
      const el = $(id);
      el.addEventListener('input', () => {
        const ui = {
          bg_strength: parseInt($('cfgBg').value, 10) / 100,
          bubble_width: parseInt($('cfgBubble').value, 10) / 100,
          font_size: parseInt($('cfgFont').value, 10),
        };
        const root = document.documentElement.style;
        root.setProperty('--deco-opacity', String(ui.bg_strength));
        root.setProperty('--bubble-w', ui.bubble_width * 100 + '%');
        root.setProperty('--font-body', ui.font_size + 'px');
        $('valBg').textContent = $('cfgBg').value + '%';
        $('valBubble').textContent = $('cfgBubble').value + '%';
        $('valFont').textContent = $('cfgFont').value + 'px';
      });
      el.addEventListener('change', () => saveConfig({ui: {[key]: el.valueAsNumber / scale}}, true));
    });

    // 步进器
    document.querySelectorAll('.step-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const input = b.parentElement.querySelector('input');
        input.value = (input.valueAsNumber || 0) + Number(b.dataset.step);
        saveNumber(input);
      });
    });

    // Esc 关弹窗
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') $('confirmModal').hidden = true;
    });
  }

  // ---------------------------------------------------------------- 启动

  bind();
  try {
    const saved = sessionStorage.getItem(resetKey);
    if (saved) {
      trackingTopic = true;
      $('topicInput').value = S.drafts.manual = saved;
    }
  } catch { /* Storage can be disabled for this origin. */ }
  switchView('chat');
  refresh();
})();
