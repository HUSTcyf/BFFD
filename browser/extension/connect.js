// Runs on the one-time local handoff tab only. Never relay messages from a web page.
if (window === window.top && /^#[a-f0-9]{64}$/.test(location.hash)) {
  const token = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  chrome.runtime.sendMessage({token}).then(status => {
    const hint = document.querySelector('#hint');
    if (hint) hint.textContent = status === 'connected' ? '已连接。请回 BFFD 控制台操作。' :
      status === 'busy' ? '此窗口已有连接。请先断开旧连接。' : '连接已过期，请回 BFFD 重试。';
  }).catch(()=>{});
}
