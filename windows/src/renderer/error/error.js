'use strict';

(function () {
  const params = new URLSearchParams(window.location.search);
  const message = params.get('message');
  if (message) {
    document.getElementById('message').textContent = message;
  }

  const api = window.qiniaoError || null;
  document.getElementById('retryButton').addEventListener('click', () => {
    if (api) api.retry();
  });
  document.getElementById('quitButton').addEventListener('click', () => {
    if (api) api.quit();
  });
})();