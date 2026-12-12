/* 本地控制台。任务期间轮询，空闲时仅在用户操作或切回专用窗口后更新。 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const SPEAKER = {
    deepseek: { name: '鲸鱼娘', sub: 'DeepSeek', avatar: 'assets/whale_avatar.png' },
    chatgpt: { name: '龙娘', sub: 'ChatGPT', avatar: 'assets/dragon_avatar.png' },
  };

  // 记忆卡片的类别顺序和配色（和 memory.py 的四类对齐）
  const CATS = ['角色', '设定', '风格', '事件'];

  const S = {
    state: null, // /api/state 的返回
    view: 'chat', // chat | settings
    runId: null, // 当前选中的历史记录 id；null = 看最新那条
    starting: null, // /api/start 已受理，但子进程还没有写出新记录
    composeDraft: location.hash === '#new', // 重置后的空白页可刷新
    pollTimer: null,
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

  async function api(path, body) {
    const opt = body
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : undefined;
    const r = await fetch(path, opt);
    const data = await r.json().catch(() => ({ error: '返回不是 JSON' }));
    if (!r.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${r.status}`);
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
          S.state.gemini?.manual || S.action === 'check' || S.action.startsWith('gemini-')) startPolling();
      else stopPolling();
    } catch (e) {
      if (request >= applied) toast('读状态失败：' + e.message, 'err');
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
    const locked = !!(job?.running || S.action || checking || !config || S.state?.gemini?.phase);
    const ready = Object.keys(SPEAKER).filter((k) => sites[k]?.status === 'ready').length;
    const onlyDraft = !browser?.setup && ready < 2 && Object.keys(SPEAKER).every(k =>
      sites[k]?.status === 'ready' || (sites[k]?.status === 'draft' && !sites[k].history));
    for (const b of document.querySelectorAll('#cfgMode button')) {
      const active = config?.mode === b.dataset.val;
      b.classList.toggle('is-on', active);
      b.setAttribute('aria-pressed', String(active));
    }
    document.querySelectorAll('#cfgMode button, #browserPanel button, #cfgHeadless, #startBtn, #initMemBtn, #refreshSharedBtn, #resetChatBtn')
      .forEach(b => { b.disabled = locked; });
    for (const button of document.querySelectorAll('.hist-delete'))
      button.disabled = !!(S.action || browser?.checking || (job?.running && job.record_id === button.dataset.delete));
    renderGemini(locked);
    renderResume(locked);
    $('browserPanel').hidden = !web;
    $('splitToggle').hidden = $('splitHint').hidden = web;
    $('modeDesc').textContent = web ? '独立 Chrome 连接两个官网，无需手机或 ADB。' :
      '通过 USB 调试操作手机上的两个 App。请先解锁并登录。';
    $('hintMode').textContent = web ? 'PC 网页 · 登录与连接 ↗' : '手机 ADB · 运行中请勿操作手机';
    $('startBtn').title = web ? '清空两站新会话的输入内容和待发附件，再发送本题' : '开始对话';
    const empty = $('stream').querySelector('.empty-text');
    if (empty) empty.textContent = S.kind === 'gemini' ? '点「Gemini 出题」挑选开场，改到满意再开始。' :
      web ? '输入一个主题，让 DeepSeek 和 ChatGPT 在电脑浏览器中轮流回应。' :
      '输入一个主题，让手机上的 DeepSeek 和 ChatGPT 轮流回应。';
    $('initNote').textContent = web ? '将向两条私人会话各发送一次记忆抽取请求。请先核对链接。' :
      '过程中脚本会操作手机，请勿触碰屏幕。';
    renderHistoryFields();
    if (!web) return renderDevice();

    $('cfgHeadless').checked = !!config.browser_headless;
    $('closeWebBtn').hidden = !browser?.window_open;
    $('visibleCheckBtn').hidden = !config.browser_headless || checking || !restricted;
    $('checkWebBtn').textContent = checking ? (verifying ? '等待验证…' : '检查中…') : '检查连接';
    for (const card of document.querySelectorAll('.web-provider')) {
      const login = card.querySelector('button');
      const state = sites[card.dataset.site];
      const draft = state?.status === 'draft' && !state.history && browser.window_open && !config.browser_headless;
      login.textContent = draft ? '查看草稿 ↗' : config.browser_headless ? '切换并登录 ↗' : '打开官网 ↗';
      login.title = draft ? '切回官网输入框，保留草稿' :
        config.browser_headless ? '切换到有窗口模式并打开官网，设置会保存' : '打开或切回本次登录标签页';
      const site = SPEAKER[card.dataset.site].sub;
      login.setAttribute('aria-label', draft ? `查看 ${site} 草稿` : `打开 ${site} 登录页`);
      const text = card.querySelector('.site-status');
      text.dataset.status = state?.status || '';
      text.textContent = state?.message || (checking ? '正在检查官网编辑器…' : '未检查');
    }
    const known = Object.keys(sites).length > 0;
    const el = $('device');
    el.classList.toggle('is-on', ready === 2 && !checking && !browser?.setup);
    const blocked = !!browser?.setup || (known && ready < 2 && !onlyDraft && !checking);
    el.classList.toggle('is-off', !checking && blocked);
    el.querySelector('.device-text').textContent = 'PC 网页';
    el.querySelector('.device-serial').textContent = checking ? (verifying ? '等待验证' : '检查中') :
      onlyDraft ? '开局清空草稿' : known ? ready + ' / 2 就绪' : '未检查';
    const notice = browser?.setup || (checking ? (job?.running ? '对话预检中，两站就绪后才会发送。' : '只检查页面状态，不发送消息。') :
      ready === 2 && browser?.window_open ? '两站均已就绪。保持专用窗口打开，开始前会直接核对当前页面。' :
      ready === 2 ? '两站上次检查均已就绪。每次对话开始前会重新检查。' :
      Object.values(sites).some(s => s.history) ? '请先手动处理原会话里的草稿，再初始化记忆。' :
      onlyDraft ? '检查连接会保留草稿。点「开始对话」会清空两站新会话中的文字和待发附件，需要保留的内容请先另存。' :
      restricted && config.browser_headless ? '已登录也可能需要官网验证。「切换到有窗口检查」会关闭后台模式并保存，只检查连接。' :
      sites.chatgpt?.status === 'challenge' || sites.deepseek?.status === 'challenge' ?
        '保持专用窗口打开，在原页面按官网提示操作。验证后再点「检查连接」，无需刷新。' :
      restricted ? '官网拒绝访问。请在专用窗口核对访问权限，稍后再试。' :
      Object.values(sites).some(s => s.status === 'changed') ? '请在对应官网回到空白新对话，保留窗口并重新检查。' :
      browser?.window_open && !known ? '请在官网手动登录，保持专用窗口打开，再点「检查连接」。检查不会发送消息。' :
      known ? '部分网页尚未就绪。请根据上方提示处理后重新检查。' :
      config.browser_headless ? '点击「切换并登录」会关闭后台模式并保存，在有窗口模式下完成登录。' :
      '日常 Chrome 中已登录的账号不会自动带入。检查连接不会发送消息。');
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
    return !!r?.id && ['failed','stopped'].includes(r.status) && !r.end_reason &&
      !r.game && r.messages?.length >= 2 && !S.state.job?.running;
  }

  function renderResume(locked) {
    const r = currentRun();
    const messages = r?.messages || [];
    const cfg = S.state?.config;
    const available = canResume(r);
    $('resumeBar').hidden = !available;
    $('resumeBtn').disabled = true;
    if (!available) return;
    const duplicate = pendingReply(r);
    const next = messages.length - Number(duplicate);
    const limit = cfg.max_rounds;
    const issue = !webMode() || cfg.browser_headless ? '请先在设置中切换到 PC 网页有窗口模式' :
      !S.state.browser?.window_open ? '请先在设置中打开两个官网，选中各自的原会话' :
      next - 1 > limit ? '已记录的轮数超过当前上限，请先调整设置' : '';
    const agreed = cfg.auto_converge && messages.length >= 3 && messages.slice(-2).every(m=>m.suggests_end === true);
    const from = duplicate ? `第 ${next} 轮重复，先核对官网回复` :
      agreed ? '双方均建议收尾，核对后结束，不再发送' :
      next > limit ? '核对末轮后结束' : `从第 ${next} 轮继续`;
    $('resumeTitle').textContent = `${from} · 总上限 ${limit} 轮 · 自动收尾${cfg.auto_converge ? '开' : '关'}`;
    const note = S.syncNote?.id === r.id ? S.syncNote.text : '';
    $('resumeHint').textContent = issue ? issue + '。本次不读写记忆，不点评。' :
      note || '仅在两个官网的原会话中续聊。本次不读写记忆，不点评。';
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

  function fitStream() {
    const box = $('stream');
    if (!box.clientWidth || !box.clientHeight) return;
    streamWidth = box.clientWidth;
    streamHeight = box.clientHeight;
    box.scrollTop = streamProgress * (box.scrollHeight - box.clientHeight);
  }

  function renderStream() {
    const box = $('stream');
    const run = currentRun();
    const runId = run?.id || null;
    const oldTop = box.scrollTop;
    const changed = displayedRun !== runId;
    if (changed) streamProgress = 1;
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
        parts.push(`<div class="round-sep">第 ${m.round} 轮</div>`);
      }

      const sp = SPEAKER[m.speaker] || SPEAKER.deepseek;
      const isLatest = i === latestIdx;
      parts.push(`
        <div class="msg msg--${esc(m.speaker)}${isLatest ? ' is-latest' : ''}">
          <img class="msg-avatar" src="${sp.avatar}" alt="${esc(sp.name)}">
          <div class="msg-col">
            <div class="msg-head">
              <span class="msg-name">${esc(sp.name)}</span>
              <span>${esc(sp.sub)}</span>
              <span>${fmtTime(m.ts)}</span>
              ${m.recovered ? '<span class="msg-end">官网补回</span>' : ''}
              ${m.sealed ? '<span class="msg-end">独立交卷</span>' :
                m.suggests_end ? '<span class="msg-end">建议收尾</span>' :
                isLatest ? '<span class="msg-new">最新</span>' : ''}
            </div>
            <div class="msg-bubble">${esc(m.text)}</div>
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
      parts.push(`<aside class="cat-review"><span class="cat-face" aria-hidden="true"></span>
        <div><b>猫娘 · Gemini ${done ? '点评' : '未完成点评'}</b>
        <p>${esc(done ? run.review.text : run.review.error)}</p></div></aside>`);
    }
    box.innerHTML = parts.join('');

    if (streamProgress === 1) fitStream();
    else box.scrollTop = oldTop;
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

  function renderConfig() {
    const c = S.state.config || {};
    $('cfgTopic').value = c.topic || '';
    $('cfgRounds').value = c.max_rounds ?? 5;
    $('cfgTimeout').value = c.wait_timeout ?? 180;
    $('cfgTopK').value = c.top_k ?? 6;
    $('cfgFactLen').value = c.max_fact_len ?? 60;
    $('cfgHistoryKeep').value = c.history_keep ?? 20;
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

  function resetChat() {
    if ($('resetChatBtn').disabled || !S.state) return;
    S.composeDraft = true;
    S.runId = S.starting = S.cues = S.pickedMemory = S.syncNote = null;
    S.logView = 'hidden';
    S.drafts = {manual:'', gemini:''};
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
        if (!quiet) toast('配置已保存', 'ok');
        return true;
      } catch (e) {
        toast('保存失败：' + e.message, 'err');
        return false;
      }
    });
    return configQueue;
  }

  function numberSetting(id, fallback) {
    const input = $(id);
    const n = input.valueAsNumber;
    return Number.isFinite(n) ? Math.min(+input.max, Math.max(+input.min, Math.trunc(n))) : fallback;
  }

  function collectConfig() {
    const starter = document.querySelector('#cfgStarter .seg-btn.is-on')?.dataset.val || 'deepseek';
    const keep = [...document.querySelectorAll('#cfgKeepAlways .chip.is-on')].map((c) => c.dataset.cat);
    return {
      topic: $('cfgTopic').value.trim(),
      max_rounds: numberSetting('cfgRounds', 5),
      starter,
      use_memory: $('cfgMemory').checked,
      use_split: $('cfgSplit').checked,
      auto_converge: $('cfgConverge').checked,
      wait_timeout: numberSetting('cfgTimeout', 180),
      top_k: numberSetting('cfgTopK', 6),
      max_fact_len: numberSetting('cfgFactLen', 60),
      history_keep: numberSetting('cfgHistoryKeep', 20),
      keep_always: keep,
      ui: {
        bg_strength: parseInt($('cfgBg').value, 10) / 100,
        bubble_width: parseInt($('cfgBubble').value, 10) / 100,
        font_size: parseInt($('cfgFont').value, 10),
      },
    };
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
    S.action = 'start';
    renderConnection();
    try {
      const pendingSettings = configQueue;
      if (await pendingSettings === false) {
        if (configQueue === pendingSettings) configQueue = Promise.resolve();
        await refresh();
        throw new Error('设置未保存，请重新核对');
      }
      if (S.state.config.mode !== mode) {
        await refresh();
        throw new Error('运行模式已改变，请核对后重新开始');
      }
      const body = { topic, mode, gemini_review: $('cfgReview').checked };
      if (S.kind === 'gemini') {
        body.use_memory = S.pickedMemory ?? S.state.config.use_memory;
        body.share_topic = true;
      }
      const job = await api('/api/start', body);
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

  // 只响应用户点选历史，不在轮询、刷新或切回浏览器时反复读取官网。
  async function syncSelection() {
    const run = currentRun();
    if (!canResume(run) || run.id !== S.runId || S.action || !webMode() || S.state.config.browser_headless ||
        !S.state.browser?.window_open || S.state.browser.checking || S.state.gemini?.phase) return;
    S.action = 'sync';
    const note = S.syncNote = {id:run.id, text:'正在核对已打开的原会话，不会发送消息…'};
    renderConnection();
    try {
      const result = await api('/api/runs/sync', {
        id:run.id, ended:run.ended || '', messages:run.messages.length,
      });
      note.text = (result.recovered ? `已从官网补回第 ${result.recovered} 轮` : '已核对官网原会话') +
        '。恢复时不读写记忆，不点评。';
      await refresh();
    } catch (e) {
      note.text = '本地记录未改动。' + e.message;
    } finally {
      S.action = '';
      renderConnection();
      if (S.runId && S.runId !== run.id && !S.composeDraft) syncSelection();
    }
  }

  let deleteTarget;
  function askDelete(id) {
    const run = S.state.runs.find(r => r.id === id);
    if (S.action || !run?.revision || !['done','failed','stopped'].includes(run.status)) return;
    const n = confirmedMessages(run).filter(m=>m.speaker !== 'user').length;
    const status = {done:'已完成',failed:'失败',stopped:'已停止'}[run.status];
    deleteTarget = {id, revision:run.revision};
    $('deleteTopic').textContent = run.topic;
    $('deleteMeta').textContent = `${run.started || id} · ${n} 轮 · ${status}`;
    $('deleteDialog').showModal();
  }

  async function deleteRun() {
    if (S.action || !$('deleteDialog').open || !deleteTarget) return;
    const target = deleteTarget;
    S.action = 'delete';
    $('deleteDialog').close();
    renderConnection();
    try {
      await api('/api/runs/delete', target);
      if (currentRun()?.id === target.id) {
        S.runId = S.starting = S.syncNote = null;
        S.composeDraft = true;
      }
      if (S.state.job?.record_id === target.id) S.logView = 'hidden';
      S.state.runs = S.state.runs.filter(r => r.id !== target.id);
      renderAll();
      toast('本地会话已删除', 'ok');
    } catch (e) {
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
    const {max_rounds,auto_converge} = S.state.config;
    S.action = 'resume';
    S.syncNote = null;
    renderConnection();
    try {
      if (await configQueue === false) throw new Error('请先确认设置已保存');
      await api('/api/resume', {id:run.id,mode:'browser',max_rounds,auto_converge,
        ended:run.ended || '',messages:run.messages.length});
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
      await configQueue;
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

  async function changeConnection(action, payload, showWindow = false) {
    if (S.action || !S.state) return;
    const viewDraft = action === 'login' && !showWindow && S.state.browser?.sites?.[payload.site]?.status === 'draft';
    S.action = action;
    if (action === 'check') S.state.browser.sites = {};
    renderConnection();
    let problem = '';
    try {
      if (action === 'config') {
        await saveConfig(payload);
      } else {
        await configQueue;
        if (showWindow && !await saveConfig({browser_headless: false}, true)) return;
        if (action === 'check') {
          renderConnection();
          startPolling();
        }
        await api('/api/browser/' + action, payload);
        if (action === 'login') toast(viewDraft ? '请手动处理官网草稿，再回来检查。' :
          '请在官网登录，保持窗口打开后检查连接。', 'ok');
        if (action === 'close') toast('专用窗口已关闭，登录资料已保留。', 'ok');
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
    check: '正在检查 Gemini…', review: '正在点评本局…', login: '正在打开登录窗口…',
  };
  const selection = () => Object.fromEntries(Object.keys(SPEAKER).map(site =>
    [site, Array.from($('cuePreview').querySelectorAll(`[data-site="${site}"]:checked`), el => el.value)]));

  const choiceHint = '请在 Gemini 窗口手动选择是否关联应用，处理后自动继续读取，请勿重发。';
  function renderGemini(locked) {
    const info = S.state?.gemini || {};
    const phase = info.phase || (S.action.startsWith('gemini-') ? S.action.slice(7) : '');
    const login = info.manual;
    const notice = $('geminiStatus');
    notice.textContent = info.app_choice ? choiceHint : login ? '登录完成后请关闭普通 Chrome 窗口' :
      phaseText[phase] || info.site?.message || '未检查';
    notice.dataset.status = phase || (login ? 'login' : info.site?.status || '');
    $('geminiClose').hidden = !info.window_open;
    $('geminiLogin').disabled = !!(locked || login || info.window_open);
    $('geminiCheck').disabled = !!(locked || login);
    $('geminiClose').disabled = locked;
    for (const b of document.querySelectorAll('#topicModes button'))
      b.disabled = locked;
    $('startBtn').disabled = locked || (S.kind === 'gemini' && !$('topicInput').value.trim());
    $('topicInput').readOnly = S.action === 'start';
    const use = $('topicUseMemory').checked;
    const web = $('topicSearch').checked;
    $('cuePreview').hidden = !use;
    for (const el of $('topicDialog').querySelectorAll('input, #topicOptions button'))
      el.disabled = locked;
    const missing = use && Object.values(selection()).some(items => !items.length);
    $('topicDisclosure').textContent = (use ?
      '仅发送上方勾选的摘录，开始对话后按常规记忆规则检索和更新。' :
      '本局不用 BFFD 记忆，会请 Gemini 设计双人游戏。') +
      (web && use ? '先公开取材，再另开对话创作，共请求两次。' :
        web ? '一次请求，邀请 Gemini 搜索公开网页。' : '一次请求，要求 Gemini 不联网。');
    const cooldown = Math.ceil((S.availableAt - Date.now()) / 1000);
    clearTimeout(S.cooldownTimer);
    if (cooldown > 0 && $('topicDialog').open)
      S.cooldownTimer = setTimeout(renderConnection, 1000);
    $('generateTopics').disabled = !!(locked || missing || login || cooldown > 0);
    const status = $('topicStatus');
    status.classList.toggle('is-err', !!S.generationError);
    status.textContent = (info.app_choice && choiceHint) || phaseText[phase] || S.generationError ||
      (login ? '请先关闭手动登录窗口' : missing ? '请双方各选至少一条，或取消本局记忆。' :
        cooldown > 0 ? String(cooldown) + ' 秒后可再次出题' : S.topics.length ? '点击一题放进输入框' : '');
  }

  async function geminiRequest(action, body = {}) {
    if (S.action || !S.state) return;
    S.action = 'gemini-' + (action === 'topics' ? body.web_search ? 'searching' : 'writing' : action);
    S.generationError = '';
    renderConnection();
    let problem;
    try {
      await configQueue;
      startPolling();
      return await api('/api/gemini/' + action, body);
    } catch (err) {
      problem = err.message;
      if (action === 'topics') S.generationError = problem;
      else toast(problem, 'err');
    } finally {
      S.action = '';
      await refresh();
      renderConnection();
      if (problem && action !== 'topics') $('geminiStatus').textContent = problem;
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
    $('topicInput').oninput = () => { if (S.kind === 'gemini') renderConnection(); };
    $('topicUseMemory').onchange = () => { clearTopics(); showCues(); };
    $('cuePreview').onchange = $('topicSearch').onchange = () => { clearTopics(); renderConnection(); };
    $('dismissTopics').onclick = () => $('topicDialog').close();
    $('generateTopics').onclick = generateTopics;
    $('goGemini').onclick = () => {
      $('topicDialog').close();
      switchView('settings');
      $('musePanel').scrollIntoView({block:'center'});
    };
    for (const action of ['Login','Check','Close'])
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
    $('cfgHeadless').onchange = () => changeConnection('config', {browser_headless: $('cfgHeadless').checked});
    $('checkWebBtn').onclick = () => changeConnection('check', {});
    $('closeWebBtn').onclick = () => changeConnection('close', {});
    $('visibleCheckBtn').onclick = () => changeConnection('check', {}, true);
    document.querySelectorAll('.web-provider button').forEach((b) => {
      b.onclick = () => changeConnection('login', {site: b.closest('.web-provider').dataset.site},
        !!S.state.config.browser_headless);
    });
    window.addEventListener('focus', () => {
      if (S.state?.browser?.window_open && !S.action && !S.pollTimer) refresh();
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
    $('resumeBtn').onclick = resumeRun;
    $('topicInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing && !e.shiftKey && S.kind === 'manual') {
        e.preventDefault();
        startRun();
      }
    });
    bindGemini();

    $('stopBtn').onclick = stopRun;
    $('toggleLogBtn').onclick = () => {
      S.logView = S.logView === 'open' ? 'collapsed' : 'open';
      renderLog();
    };

    // 历史列表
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

    // 配置：失焦或改动后保存
    $('cfgTopic').addEventListener('change', () => saveConfig(collectConfig()));
    const numbers = {
      cfgRounds: 'max_rounds', cfgTimeout: 'wait_timeout', cfgTopK: 'top_k',
      cfgFactLen: 'max_fact_len', cfgHistoryKeep: 'history_keep',
    };
    Object.entries(numbers).forEach(([id, key]) => {
      $(id).addEventListener('change', () => {
        const config = collectConfig();
        $(id).value = config[key];
        saveConfig(config);
      });
    });
    $('cfgMemory').addEventListener('change', () => saveConfig(collectConfig()));
    $('cfgSplit').addEventListener('change', () => saveConfig(collectConfig()));
    $('cfgConverge').addEventListener('change', () => saveConfig(collectConfig()));

    $('cfgStarter').addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn');
      if (!b) return;
      document.querySelectorAll('#cfgStarter .seg-btn').forEach((x) => x.classList.toggle('is-on', x === b));
      saveConfig(collectConfig());
    });

    $('cfgKeepAlways').addEventListener('click', (e) => {
      const c = e.target.closest('.chip');
      if (!c) return;
      c.classList.toggle('is-on');
      saveConfig(collectConfig());
    });

    // 外观滑块：拖动时实时预览，松手才存
    ['cfgBg', 'cfgBubble', 'cfgFont'].forEach((id) => {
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
      el.addEventListener('change', () => saveConfig(collectConfig(), true));
    });

    // 步进器
    document.querySelectorAll('.step-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const input = b.parentElement.querySelector('input');
        const step = parseInt(b.dataset.step, 10);
        const min = parseInt(input.min, 10) || 0;
        const max = parseInt(input.max, 10) || 999;
        const cur = parseInt(input.value, 10) || 0;
        input.value = Math.min(max, Math.max(min, cur + step));
        saveConfig(collectConfig());
      });
    });

    // Esc 关弹窗
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') $('confirmModal').hidden = true;
    });
  }

  // ---------------------------------------------------------------- 启动

  bind();
  switchView('chat');
  refresh();
})();
