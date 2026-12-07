// Classic script, loaded before the bundle so it can report even a parse error.
(function () {
  var ready = false;
  var failed = false;
  var timer = setTimeout(function () { show('Startup timed out.'); }, 8000);

  function show(reason) {
    if (ready || failed) return;
    failed = true;
    clearTimeout(timer);
    var splash = document.getElementById('splash');
    var status = document.getElementById('startup-status');
    var engine = navigator.userAgent.match(/(?:Chrome|Chromium)\/[\d.]+/);
    splash.className = 'startup-failed';
    status.textContent = reason + ' ' + (engine ? engine[0] + '. ' : '') +
      'Press OK to retry or reinstall the latest SamSUCKS package.';
    document.addEventListener('keydown', function (event) {
      if (event.keyCode === 13) location.reload();
    });
    console.error('[SamSUCKS startup] ' + reason);
  }

  window.addEventListener('error', function (event) {
    // Desktop previews lack Samsung's bridge. The bundle can still start there.
    if (event.target && event.target.id === 'samsung-api') return;
    if (event.target === window || (event.target && event.target.id === 'app-bundle')) {
      show('SamSUCKS could not start.');
    }
  }, true);
  window.addEventListener('unhandledrejection', function () { show('SamSUCKS could not start.'); });
  window.samsucksReady = function () {
    if (failed) return;
    ready = true;
    clearTimeout(timer);
    var splash = document.getElementById('splash');
    setTimeout(function () {
      splash.classList.add('gone');
      setTimeout(function () {
        if (splash.parentNode) splash.parentNode.removeChild(splash);
      }, 400);
    }, 500);
  };
}());
