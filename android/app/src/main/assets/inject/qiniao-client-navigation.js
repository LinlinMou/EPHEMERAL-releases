(function installQiNiaoClientNavigation(window) {
  'use strict';

  if (!window || !window.history || window.__qiniaoClientNavigationInstalled) return;

  var history = window.history;
  var location = window.location;
  var INDEX_KEY = '__qiniaoClientIndex';
  var TRAIL_KEY = '__qiniaoClientTrail';
  var RETURN_KEY = '__qiniaoClientReturnTo';
  var nativePushState = history.pushState.bind(history);
  var nativeReplaceState = history.replaceState.bind(history);
  var nativeBack = history.back.bind(history);
  var nativeGo = history.go.bind(history);
  var activePath = currentPath();
  var activeState = copyState(history.state);
  var activeIndex = stateIndex(activeState, 0);

  function copyState(value) {
    return value && typeof value === 'object' ? Object.assign({}, value) : {};
  }

  function stateIndex(state, fallback) {
    return Number.isInteger(state && state[INDEX_KEY]) ? state[INDEX_KEY] : fallback;
  }

  function currentPath() {
    return location.pathname + location.search + location.hash;
  }

  function localPath(value) {
    if (value == null || value === '') return currentPath();
    try {
      var url = new URL(String(value), location.href);
      if (url.origin !== location.origin) return '';
      return url.pathname + url.search + url.hash;
    } catch (_) {
      return '';
    }
  }

  function decode(value) {
    try {
      return decodeURIComponent(value);
    } catch (_) {
      return value;
    }
  }

  function routeFor(path) {
    var safePath = localPath(path);
    if (!safePath) return { name: 'unknown', params: {} };
    var url = new URL(safePath, location.origin);
    var pathname = url.pathname.replace(/\/+$/, '') || '/';
    var match;

    if (pathname === '/auth') return { name: 'auth', params: {} };
    if (pathname === '/chat') return { name: 'chat', params: {} };
    if ((match = /^\/chat\/group\/([^/]+)\/settings$/.exec(pathname))) {
      return { name: 'chatSettings', params: { peerId: decode(match[1]), kind: 'group' } };
    }
    if ((match = /^\/chat\/([^/]+)\/settings$/.exec(pathname))) {
      return { name: 'chatSettings', params: { peerId: decode(match[1]), kind: 'user' } };
    }
    if ((match = /^\/chat\/group\/([^/]+)$/.exec(pathname))) {
      return { name: 'chat', params: { peerId: decode(match[1]), kind: 'group' } };
    }
    if ((match = /^\/chat\/([^/]+)$/.exec(pathname))) {
      return { name: 'chat', params: { peerId: decode(match[1]), kind: 'user' } };
    }
    if (pathname === '/settings') return { name: 'settings', params: { section: '' } };
    if (pathname === '/settings/media-cache') return { name: 'mediaCache', params: {} };
    if (/^\/settings\/[^/]+(?:\/[^/]+)?$/.test(pathname)) {
      return { name: 'settings', params: { section: pathname.slice('/settings/'.length) } };
    }
    if ((match = /^\/user\/([^/]+)$/.exec(pathname))) {
      return { name: 'user', params: { userId: decode(match[1]) } };
    }
    if (pathname === '/bots') return { name: 'bots', params: {} };
    if (pathname === '/bugs') return { name: 'bugs', params: {} };
    if (pathname === '/suggestions') return { name: 'suggestions', params: {} };
    if (pathname === '/admin') return { name: 'admin', params: {} };
    return { name: 'unknown', params: {} };
  }

  function isRoot(path) {
    var route = routeFor(path);
    return route.name === 'auth' || (route.name === 'chat' && !route.params.peerId);
  }

  function returnTrail(state, current) {
    var values = Array.isArray(state && state[TRAIL_KEY]) ? state[TRAIL_KEY] : [state && state[RETURN_KEY]];
    return values.filter(function (value) { return typeof value === 'string' && value; })
      .map(localPath)
      .filter(function (path) { return path && path !== current && routeFor(path).name !== 'unknown'; })
      .slice(-64);
  }

  function setTrail(state, trail) {
    delete state[RETURN_KEY];
    if (trail.length) state[TRAIL_KEY] = trail;
    else delete state[TRAIL_KEY];
    return state;
  }

  function trailForTarget(target, state, current) {
    if (isRoot(target)) return [];
    var trail = returnTrail(state, current);
    var index = trail.lastIndexOf(target);
    return index < 0 ? trail : trail.slice(0, index);
  }

  function trailForNavigation(target, previous) {
    if (isRoot(target)) return [];
    var trail = returnTrail(activeState, previous);
    if (routeFor(previous).name !== 'unknown') trail.push(previous);
    return trail.slice(-64);
  }

  function chatPath(peerId, kind) {
    var id = encodeURIComponent(peerId);
    return kind === 'group' ? '/chat/group/' + id : '/chat/' + id;
  }

  function parentPath(path, state) {
    var current = localPath(path);
    var route = routeFor(current);
    var trail = returnTrail(state, current);
    var remembered = trail[trail.length - 1] || '';
    var url = new URL(current || '/', location.origin);

    if (route.name === 'unknown' || isRoot(current)) return '';
    if (route.name === 'chat') return '/chat';
    if (route.name === 'chatSettings') return chatPath(route.params.peerId, route.params.kind);
    if (route.name === 'settings') {
      var sections = route.params.section.split('/').filter(Boolean);
      if (sections.length > 1) return '/settings/' + sections[0];
      if (sections.length === 1) return '/settings';
      return remembered || '/chat';
    }
    if (route.name === 'mediaCache') return remembered || '/settings';
    if (route.name === 'user') {
      var from = url.searchParams.get('from') || '';
      if (url.searchParams.get('manage') === '1') {
        var context = /^group:\d{1,20}$/.test(from) ? '?from=' + encodeURIComponent(from) : '';
        return '/user/' + encodeURIComponent(route.params.userId) + context;
      }
      if (remembered) return remembered;
      var group = /^group:(\d{1,20})$/.exec(from);
      if (group) return chatPath(group[1], 'group');
      return '/chat';
    }
    return remembered || '/chat';
  }

  function dispatchPopState(state) {
    var event;
    try {
      event = new window.PopStateEvent('popstate', { state: state });
    } catch (_) {
      event = new window.Event('popstate');
    }
    window.dispatchEvent(event);
  }

  function navigateLogicalBack() {
    var current = currentPath();
    var target = parentPath(current, history.state);
    if (!target) return false;
    var nextState = setTrail(copyState(history.state), trailForTarget(target, history.state, current));
    nextState[INDEX_KEY] = activeIndex;
    nativeReplaceState(nextState, '', target);
    activePath = currentPath();
    activeState = copyState(history.state);
    dispatchPopState(activeState);
    return true;
  }

  history.pushState = function pushClientState(state, title, url) {
    var previous = currentPath();
    var destination = localPath(url);
    var nextState = copyState(state);
    var changed = destination && destination !== previous;
    nextState[INDEX_KEY] = activeIndex + (changed ? 1 : 0);
    setTrail(nextState, changed ? trailForNavigation(destination, previous) : returnTrail(activeState, previous));
    var result = nativePushState(nextState, title, url);
    activePath = currentPath();
    activeState = copyState(nextState);
    activeIndex = stateIndex(nextState, activeIndex);
    return result;
  };

  history.replaceState = function replaceClientState(state, title, url) {
    var previous = currentPath();
    var destination = localPath(url);
    var nextState = copyState(state);
    nextState[INDEX_KEY] = activeIndex;
    setTrail(nextState, destination && destination !== previous
      ? trailForNavigation(destination, previous) : returnTrail(activeState, previous));
    var result = nativeReplaceState(nextState, title, url);
    activePath = currentPath();
    activeState = copyState(nextState);
    return result;
  };

  history.back = function clientBack() {
    if (routeFor(currentPath()).name !== 'unknown') {
      navigateLogicalBack();
      return;
    }
    return nativeBack();
  };

  history.go = function clientGo(delta) {
    if (delta === -1 && routeFor(currentPath()).name !== 'unknown') {
      navigateLogicalBack();
      return;
    }
    return nativeGo(delta);
  };

  window.addEventListener('popstate', function normalizeHistoryBack(event) {
    var arrived = currentPath();
    var state = copyState(history.state);
    var nextIndex = stateIndex(state, Math.max(0, activeIndex - 1));
    if (event.isTrusted && nextIndex < activeIndex && routeFor(activePath).name !== 'unknown') {
      var parent = parentPath(activePath, activeState) || activePath;
      setTrail(state, trailForTarget(parent, activeState, activePath));
      state[INDEX_KEY] = nextIndex;
      nativeReplaceState(state, '', parent);
      arrived = currentPath();
    }
    activePath = arrived;
    activeState = copyState(history.state);
    activeIndex = stateIndex(activeState, nextIndex);
  }, true);

  window.addEventListener('click', function handleBackButton(event) {
    if (event.defaultPrevented || (event.button != null && event.button !== 0)) return;
    var element = event.target && (event.target.closest ? event.target : event.target.parentElement);
    if (!element || !element.closest) return;
    var button = element.closest('.chat__back, .settings__back, .mcache-page__back, .user-card__back, [data-chat-settings-back]');
    if (!button) {
      var userButton = element.closest('.user-page button');
      if (userButton && /^返回(?:资料)?$/.test(userButton.textContent.trim())) button = userButton;
    }
    if (!button || button.disabled || !navigateLogicalBack()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);

  window.addEventListener('qiniao:back-request', function handleNativeBack(event) {
    var detail = event && event.detail && typeof event.detail === 'object' ? event.detail : {};
    detail.known = routeFor(currentPath()).name !== 'unknown';
    detail.handled = detail.known ? navigateLogicalBack() : false;
    if (detail.known && event.preventDefault) event.preventDefault();
  });

  var initialState = setTrail(copyState(history.state), isRoot(activePath) ? [] : returnTrail(activeState, activePath));
  initialState[INDEX_KEY] = activeIndex;
  nativeReplaceState(initialState, '', activePath);
  activeState = copyState(initialState);
  window.__qiniaoClientNavigationInstalled = true;
})(window);
