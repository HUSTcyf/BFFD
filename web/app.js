/* ==========================================================================
   大肥鱼与大肥龙 · 前端逻辑

   结构：
     状态  S          一次 /api/state 拿到的全量 + 界面自己的选择
     渲染  render*()  纯函数式，S 变了就重画，不做增量 diff（数据量小）
     动作  act*()     调接口 -> 重新拉状态 -> 重画

   轮询：只在有任务在跑时轮询 /api/state（1.5s），空闲时完全不发请求。
   ========================================================================== */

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
    composeDraft: false, // 点了「新建对话」：先显示欢迎页，不等真跑起来
    pollTimer: null,
    logOpen: false,
    logCollapsed: false,
  };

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

  async function refresh() {
    try {
      const writes = configQueue;
      await writes;
      const state = await api('/api/state');
      // 拉取状态的途中又有修改，这份配置已过时。
      if (S.state && writes !== configQueue) state.config = S.state.config;
      const configChanged = JSON.stringify(S.state?.config) !== JSON.stringify(state.config);
      const runsChanged = JSON.stringify(S.state?.runs) !== JSON.stringify(state.runs);
      const memoryChanged = JSON.stringify(S.state?.memory) !== JSON.stringify(state.memory);
      S.state = state;
      renderAll({ configChanged, runsChanged, memoryChanged });
      if (S.state.job?.running) startPolling();
      else stopPolling();
    } catch (e) {
      toast('读状态失败：' + e.message, 'err');
    }
  }

  /** 当前该显示哪条记录：选中的那条，没有就取最新一条。 */
  function currentRun() {
    if (S.composeDraft) return null;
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
    renderDevice();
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
    renderLog();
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
        const n = (r.messages || []).filter((m) => m.speaker !== 'user').length;
        const st = ['running', 'done', 'failed'].includes(r.status) ? r.status : 'stopped';
        return `
          <button class="hist-item${r.id === cur?.id ? ' is-active' : ''}" data-run="${esc(r.id)}">
            <img class="hist-avatar" src="${sp.avatar}" alt="">
            <div class="hist-body">
              <div class="hist-title">${esc(r.topic)}</div>
              <div class="hist-meta">
                <span class="hist-badge hist-badge--${st}"></span>
                <span>${n} 条发言${r.status === 'done' && r.end_reason === 'converged' ? ' · 已收敛' : ''}</span>
                <span>·</span>
                <span>${fmtTime(r.started)}</span>
              </div>
            </div>
          </button>`;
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
      label = `运行中 · ${job.elapsed}s`;
    } else if (run) {
      cls = run.status === 'done' ? 'is-done' : run.status === 'failed' ? 'is-failed' : '';
      label = run.status === 'done' ? (run.end_reason === 'converged' ? '已收敛' : '已完成') :
        run.status === 'failed' ? '中途失败' : '已停止';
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

    const msgs = run.messages || [];
    const replies = msgs.filter((m) => m.speaker !== 'user');
    const max = run.max_rounds || 0;
    const doneRounds = replies.reduce((latest, m) => Math.max(latest, Number(m.round) || 0), 0);

    $('topicTitle').textContent = run.topic;
    $('topicMeta').textContent = run.started || '';
    $('statRounds').textContent = `${doneRounds} / ${max}`;
    $('statStarter').textContent = SPEAKER[run.starter]?.name || '—';
    $('statMemory').textContent = run.use_memory ? '已注入' : '关闭';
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

    const msgs = run.messages || [];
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
              ${m.suggests_end ? '<span class="msg-end">建议收尾</span>' :
                isLatest ? '<span class="msg-new">最新</span>' : ''}
            </div>
            <div class="msg-bubble">${esc(m.text)}</div>
          </div>
        </div>`);
    });

    if (run.status === 'done' && run.end_reason && latestIdx >= 0) {
      const reason = run.end_reason === 'converged' ? '双方均建议收尾' : '已到轮数上限';
      const updates = Object.entries(run.memory_updates || {}).map(([key, ok]) =>
        `${SPEAKER[key]?.sub || key} ${ok ? '记忆已更新' : '保留原记忆'}`);
      parts.push(`<div class="end-note" role="status">
        ${reason}，对话在第 ${esc(msgs[latestIdx].round)} 轮结束
        ${updates.length ? `<small>${esc(updates.join(' · '))}</small>` : ''}
      </div>`);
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

    const hists = mem.histories || {};
    for (const [id, title] of [['cfgHistChatgpt', hists.chatgpt], ['cfgHistDeepseek', hists.deepseek]]) {
      const field = $(id);
      if (!field.defaultValue && title) field.defaultValue = title;
    }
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
    $('hintRounds').textContent = c.max_rounds ?? 5;
    $('hintConverge').textContent = c.auto_converge === false ? '关' : '开';
    $('hintStarter').textContent = SPEAKER[c.starter]?.name || '鲸鱼娘';
    $('hintMemory').textContent = c.use_memory === false ? '关' : '开';
  }

  function renderLog() {
    const job = S.state.job || {};
    const bar = $('logbar');
    // 有任务在跑就自动打开日志，空闲且用户没主动开就收起来
    if (job.running) S.logOpen = true;
    bar.hidden = !S.logOpen;
    bar.classList.toggle('is-collapsed', S.logCollapsed);

    $('logTitle').textContent = job.running
      ? `运行中 · ${job.label || ''} · ${job.elapsed}s`
      : job.stopped ? '已停止' : job.exit === 0 ? '已完成' : job.exit != null ? `已退出（code ${job.exit}）` : '运行日志';
    $('toggleLogBtn').textContent = S.logCollapsed ? '展开' : '收起';
    $('stopBtn').hidden = !job.running;

    const body = $('logBody');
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
    const topic = $('topicInput').value.trim() || $('cfgTopic').value.trim();
    if (!topic) {
      toast('先填一个主题', 'err');
      $('topicInput').focus();
      return;
    }
    try {
      if (!await saveConfig(collectConfig(), true)) return;
      await api('/api/start', { topic });
      $('topicInput').value = '';
      S.runId = null; // 看最新那条
      S.composeDraft = false; // 真跑起来了，退出草稿态
      S.logCollapsed = false;
      switchView('chat');
      startPolling();
      await refresh();
      toast('已启动，别碰手机', 'ok');
    } catch (e) {
      toast('启动失败：' + e.message, 'err');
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

  function openInitConfirm() {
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
    try {
      await api('/api/memory/init', { histories });
      S.logOpen = true;
      S.logCollapsed = false;
      startPolling();
      await refresh();
      toast('开始初始化记忆，别碰手机', 'ok');
    } catch (e) {
      toast('初始化失败：' + e.message, 'err');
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
    $('newBtn').onclick = () => {
      S.composeDraft = true;
      switchView('chat');
      renderAll();
      $('topicInput').focus();
    };

    $('startBtn').onclick = startRun;
    $('topicInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') startRun();
    });

    $('stopBtn').onclick = stopRun;
    $('toggleLogBtn').onclick = () => {
      S.logCollapsed = !S.logCollapsed;
      renderLog();
    };

    // 历史列表
    $('history').addEventListener('click', (e) => {
      const item = e.target.closest('[data-run]');
      if (!item) return;
      S.runId = item.dataset.run;
      S.composeDraft = false; // 点历史记录就退出草稿态
      switchView('chat');
      renderAll();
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
