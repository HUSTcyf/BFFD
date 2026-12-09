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

  async function refresh() {
    try {
      S.state = await api('/api/state');
      renderAll();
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

  function renderAll() {
    if (!S.state) return;
    renderDevice();
    renderHistory();
    renderTopbar();
    renderStream();
    renderMemory();
    renderConfig();
    renderLog();
    applyUi();
  }

  function renderDevice() {
    const d = S.state.device || {};
    const el = $('device');
    const txt = el.querySelector('.device-text');
    el.classList.toggle('is-on', !!d.connected);
    el.classList.toggle('is-off', !d.connected);
    if (d.connected && d.stale) {
      // 上次查到了、这次没查到：不能谎报未连接
      el.classList.remove('is-off');
      el.classList.add('is-on');
      txt.textContent = `手机已连接 · ${d.serial}`;
      el.title = '本次检测未响应，显示的是上一次的结果';
    } else if (d.connected) {
      txt.textContent = `手机已连接 · ${d.serial}`;
      el.title = '';
    } else {
      txt.textContent = '手机未连接（adb devices 看不到）';
      el.title = d.error || '';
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
        const st = r.status === 'running' ? 'running' : r.status === 'done' ? 'done' : 'failed';
        return `
          <button class="hist-item${r.id === cur?.id ? ' is-active' : ''}" data-run="${esc(r.id)}">
            <img class="hist-avatar" src="${sp.avatar}" alt="">
            <div class="hist-body">
              <div class="hist-title">${esc(r.topic)}</div>
              <div class="hist-meta">
                <span class="hist-badge hist-badge--${st}"></span>
                <span>${n} 条发言</span>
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
      label = `运行中 · ${job.label || ''} · ${job.elapsed}s`;
    } else if (run) {
      cls = run.status === 'done' ? 'is-done' : run.status === 'failed' ? 'is-failed' : '';
      label = run.status === 'done' ? '已完成' : run.status === 'failed' ? '中途失败' : '已停止';
    }
    el.className = 'run-state ' + cls;
    txt.textContent = label;

    if (!run) {
      $('topicTitle').textContent = '还没有对话';
      $('topicMeta').textContent = '在下方填一个主题开始';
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
    // 每一轮产生 2 条发言（一来一回），所以完成的轮数 = 发言数 / 2 向上取整
    const doneRounds = Math.min(max, Math.ceil(replies.length / 2));

    $('topicTitle').textContent = run.topic;
    $('topicMeta').textContent = `${run.started || ''} · 记录 ${run.id}`;
    $('statRounds').textContent = `${doneRounds} / ${max}`;
    $('statStarter').textContent = SPEAKER[run.starter]?.name || '—';
    $('statMemory').textContent = run.use_memory ? '已注入' : '关闭';
    $('statChars').textContent = msgs.reduce((a, m) => a + (m.text || '').length, 0);

    const pips = [];
    for (let i = 1; i <= max; i++) {
      const c = i <= doneRounds ? 'is-done' : i === doneRounds + 1 && run.status === 'running' ? 'is-now' : '';
      pips.push(`<span class="round-pip ${c}"></span>`);
    }
    $('roundTrack').innerHTML = pips.join('');
  }

  function renderStream() {
    const box = $('stream');
    const run = currentRun();

    if (!run) {
      box.innerHTML = `
        <div class="empty">
          <div class="empty-avatars">
            <img src="assets/whale_avatar.png" alt="">
            <img src="assets/dragon_avatar.png" alt="">
          </div>
          <div class="empty-title">让两个 AI 自己聊起来</div>
          <div class="empty-text">
            填一个主题，脚本会驱动手机上的 DeepSeek 和 ChatGPT 互传回答。<br>
            左边是鲸鱼娘，右边是龙娘，最新的发言会高亮。
          </div>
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
              ${isLatest ? '<span class="msg-new">最新</span>' : ''}
            </div>
            <div class="msg-bubble">${esc(m.text)}</div>
          </div>
        </div>`);
    });

    box.innerHTML = parts.join('');

    // 滚到最新那条
    const latest = box.querySelector('.msg.is-latest');
    if (latest) latest.scrollIntoView({ block: 'end', behavior: 'smooth' });
    else box.scrollTop = box.scrollHeight;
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
    if (hists.chatgpt) $('cfgHistChatgpt').value = hists.chatgpt;
    if (hists.deepseek) $('cfgHistDeepseek').value = hists.deepseek;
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

    document.querySelectorAll('#cfgStarter .seg-btn').forEach((b) => {
      b.classList.toggle('is-on', b.dataset.val === (c.starter || 'deepseek'));
    });

    // 只增不减的类别
    const keep = c.keep_always || ['角色', '设定'];
    $('cfgKeepAlways').innerHTML = CATS.map(
      (cat) => `<button type="button" class="chip${keep.includes(cat) ? ' is-on' : ''}" data-cat="${cat}">${cat}</button>`
    ).join('');

    // 底部提示跟着配置走
    $('hintRounds').textContent = c.max_rounds ?? 5;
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
      : job.exit === 0 ? '已完成' : job.exit != null ? `已退出（code ${job.exit}）` : '运行日志';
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
    // 设置页不显示当前 topic —— 那是对话视图的东西，
    // 放在设置页只会占掉首屏空间，把记忆卡片挤下去。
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

  async function saveConfig(patch, quiet) {
    try {
      await api('/api/config', patch);
      await refresh();
      if (!quiet) toast('配置已保存', 'ok');
    } catch (e) {
      toast('保存失败：' + e.message, 'err');
    }
  }

  function collectConfig() {
    const starter = document.querySelector('#cfgStarter .seg-btn.is-on')?.dataset.val || 'deepseek';
    const keep = [...document.querySelectorAll('#cfgKeepAlways .chip.is-on')].map((c) => c.dataset.cat);
    return {
      topic: $('cfgTopic').value.trim(),
      max_rounds: Math.max(1, parseInt($('cfgRounds').value, 10) || 5),
      starter,
      use_memory: $('cfgMemory').checked,
      use_split: $('cfgSplit').checked,
      wait_timeout: Math.max(30, parseInt($('cfgTimeout').value, 10) || 180),
      top_k: Math.max(1, parseInt($('cfgTopK').value, 10) || 6),
      max_fact_len: Math.max(20, parseInt($('cfgFactLen').value, 10) || 60),
      history_keep: Math.max(1, parseInt($('cfgHistoryKeep').value, 10) || 20),
      keep_always: keep,
      ui: {
        bg_strength: parseInt($('cfgBg').value, 10) / 100,
        bubble_width: parseInt($('cfgBubble').value, 10) / 100,
        font_size: parseInt($('cfgFont').value, 10),
      },
    };
  }

  async function startRun() {
    const topic = $('topicInput').value.trim();
    if (!topic) {
      toast('先填一个主题', 'err');
      $('topicInput').focus();
      return;
    }
    try {
      await api('/api/config', collectConfig());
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
    const cfgIds = ['cfgTopic', 'cfgRounds', 'cfgTimeout', 'cfgTopK', 'cfgFactLen', 'cfgHistoryKeep'];
    cfgIds.forEach((id) => {
      $(id).addEventListener('change', () => saveConfig(collectConfig()));
    });
    $('cfgMemory').addEventListener('change', () => saveConfig(collectConfig()));
    $('cfgSplit').addEventListener('change', () => saveConfig(collectConfig()));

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
  refresh().then(() => {
    if (S.state?.job?.running) startPolling();
  });
})();
