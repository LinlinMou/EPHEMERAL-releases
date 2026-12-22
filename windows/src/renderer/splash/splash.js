'use strict';

(function () {
  const api = window.qiniaoSplash || null;
  const progressBar = document.getElementById('progressBar');
  const progressFill = document.getElementById('progressFill');
  const progressText = document.getElementById('progressText');
  const subtitle = document.getElementById('subtitle');
  const statusText = document.getElementById('statusText');
  const statusDot = document.getElementById('statusDot');
  const errorPanel = document.getElementById('errorPanel');
  const errorText = document.getElementById('errorText');
  const retryButton = document.getElementById('retryButton');
  const quitButton = document.getElementById('quitButton');

  let total = 0;
  let best = null;
  let failed = false;

  function setProgress(percent) {
    const value = Math.max(0, Math.min(100, Number(percent) || 0));
    progressFill.style.width = `${value}%`;
    progressBar.setAttribute('aria-valuenow', String(Math.round(value)));
  }

  function setStatus(text, active) {
    statusText.textContent = text;
    statusDot.style.background = active === false ? '#9aa39b' : '#b7d47f';
    statusDot.style.animation = active === false ? 'none' : '';
  }

  function renderProgress(data) {
    if (failed || !data) return;
    if (Number.isFinite(data.total)) total = data.total;
    if (data.best) best = data.best;
    const completed = Number.isFinite(data.completed) ? data.completed : 0;
    const percent = total > 0 ? (completed / total) * 100 : 0;
    setProgress(percent);
    if (data.phase === 'jitter') {
      setStatus('测速中', true);
      progressText.textContent = `正在测速 ${completed}/${total} · 正在优化排序…`;
      return;
    }
    if (best) {
      progressText.textContent = `正在测速 ${completed}/${total} · 当前最低：${best.ip} — ${best.ttfbMs}ms`;
    } else {
      progressText.textContent = `正在测速 ${completed}/${total} · 当前最低：--`;
    }
  }

  function showError(message) {
    failed = true;
    errorPanel.hidden = false;
    errorText.textContent = message || '启动失败，请稍后重试。';
    subtitle.textContent = '测速未完成';
    setStatus('启动失败', false);
    setProgress(0);
    progressText.textContent = '测速未完成';
  }

  function reset() {
    failed = false;
    total = 0;
    best = null;
    errorPanel.hidden = true;
    errorText.textContent = '';
    subtitle.textContent = '正在为你选择最快的节点';
    setProgress(0);
    progressText.textContent = '正在准备测速…';
    setStatus('测速中', true);
  }

  if (api) {
    api.onProgress(renderProgress);
    api.onStatus((data) => {
      if (failed || !data) return;
      if (data.phase === 'applying') {
        setStatus('应用最优节点', true);
        progressText.textContent = data.text || '正在应用最优节点…';
      } else if (data.phase === 'loading') {
        setStatus('加载网页', true);
        progressText.textContent = data.text || '正在加载网页…';
      } else if (data.phase === 'jitter') {
        setStatus('测速中', true);
        progressText.textContent = `正在测速 ${data.completed || total}/${total} · 正在优化排序…`;
      } else if (data.text) {
        progressText.textContent = data.text;
      }
    });
    api.onError((data) => showError(data && data.message));
    api.onReset(reset);
    api.ready();
  }

  retryButton.addEventListener('click', () => {
    if (api) api.retry();
  });
  quitButton.addEventListener('click', () => {
    if (api) api.quit();
  });
})();