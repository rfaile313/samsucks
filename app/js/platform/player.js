// Video backend: Samsung AVPlay (hardware decode, plays straight to the video
// plane under the web layer) on the TV, <video> in a desktop browser.
//
// listener: { onTime(ms), onBuffering(bool), onEnd(), onError(msg), onSubtitle(text, durationMs) }

function avplayBackend(container, listener) {
  const av = webapis.avplay;
  const obj = document.createElement('object');
  obj.type = 'application/avplayer';
  obj.className = 'av-object';
  container.appendChild(obj);
  let opened = false;
  let generation = 0;
  let pendingError = null;

  const api = {
    open(url, { uhd = false } = {}) {
      api.close();
      av.open(url);
      opened = true;
      av.setDisplayRect(0, 0, 1920, 1080);
      try { av.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX'); } catch (e) {}
      if (uhd) {
        try { av.setStreamingProperty('SET_MODE_4K', 'TRUE'); } catch (e) { /* not a UHD panel */ }
      }
      const current = generation;
      const active = callback => (...args) => { if (opened && current === generation) callback(...args); };
      av.setListener({
        onbufferingstart: active(() => listener.onBuffering(true)),
        onbufferingprogress: () => {},
        onbufferingcomplete: active(() => listener.onBuffering(false)),
        oncurrentplaytime: active(ms => listener.onTime(ms)),
        onstreamcompleted: active(() => listener.onEnd()),
        onerror: active(() => {
          if (pendingError) pendingError(new Error('AVPlay could not prepare the stream'));
          else listener.onError('AVPlay could not play the stream');
        }),
        onevent: () => {},
        onsubtitlechange: active((duration, text) => listener.onSubtitle(text, Number(duration))),
        ondrmevent: () => {},
      });
    },
    prepare() {
      return new Promise((resolve, reject) => {
        const finish = error => {
          if (pendingError !== finish) return;
          pendingError = null;
          if (error) reject(error);
          else resolve();
        };
        pendingError = finish;
        try {
          av.prepareAsync(() => finish(), () => finish(new Error('AVPlay could not prepare the stream')));
        } catch (e) { finish(e); }
      });
    },
    play() { av.play(); },
    pause() { av.pause(); },
    seek(ms) {
      return new Promise((resolve, reject) => av.seekTo(Math.max(1, Math.floor(ms)), resolve, () => reject(new Error('AVPlay could not seek'))));
    },
    time() {
      try { return av.getCurrentTime(); } catch (e) { return 0; }
    },
    state() {
      try { return av.getState(); } catch (e) { return 'NONE'; }
    },
    tracks() {
      let info = [];
      try { info = av.getTotalTrackInfo() || []; } catch (e) {}
      return {
        audio: info.filter(t => t.type === 'AUDIO').map(t => t.index),
        text: info.filter(t => t.type === 'TEXT').map(t => t.index),
      };
    },
    selectAudio(avIndex) {
      try { av.setSelectTrack('AUDIO', avIndex); return true; } catch (e) { return false; }
    },
    selectText(avIndex) {
      try {
        if (avIndex == null) { av.setSilentSubtitle(true); return true; }
        av.setSelectTrack('TEXT', avIndex);
        av.setSilentSubtitle(false);
        return true;
      } catch (e) { return false; }
    },
    suspend() { try { av.suspend(); } catch (e) {} },
    restore() { try { av.restore(); } catch (e) {} },
    close() {
      if (!opened) return;
      opened = false;
      generation++;
      if (pendingError) pendingError(new Error('Playback was closed'));
      try { av.stop(); } catch (e) {}
      try { av.close(); } catch (e) {}
    },
    destroy() {
      api.close();
      if (obj.parentNode) obj.parentNode.removeChild(obj);
    },
  };
  return api;
}

function videoBackend(container, listener) {
  const v = document.createElement('video');
  v.className = 'av-object';
  container.appendChild(v);
  v.addEventListener('timeupdate', () => listener.onTime(v.currentTime * 1000));
  v.addEventListener('waiting', () => listener.onBuffering(true));
  v.addEventListener('playing', () => listener.onBuffering(false));
  v.addEventListener('ended', () => listener.onEnd());
  v.addEventListener('error', () => { if (!preparing && v.getAttribute('src')) listener.onError('Browser video error'); });
  let preparing = false;
  return {
    open(url) { v.src = url; },
    prepare() {
      return new Promise((resolve, reject) => {
        preparing = true;
        const cleanup = () => {
          preparing = false;
          v.removeEventListener('loadedmetadata', loaded);
          v.removeEventListener('error', failed);
        };
        const loaded = () => { cleanup(); resolve(); };
        const failed = () => { cleanup(); reject(new Error('Browser video could not load')); };
        v.addEventListener('loadedmetadata', loaded);
        v.addEventListener('error', failed);
        v.load();
      });
    },
    play() { return v.play(); },
    pause() { v.pause(); },
    seek(ms) { v.currentTime = ms / 1000; return Promise.resolve(); },
    time() { return v.currentTime * 1000; },
    state() { return v.paused ? 'PAUSED' : 'PLAYING'; },
    tracks() { return { audio: [], text: [] }; },
    selectAudio() { return false; },
    selectText() { return false; },
    suspend() {},
    restore() {},
    close() { v.removeAttribute('src'); v.load(); },
    destroy() { v.removeAttribute('src'); if (v.parentNode) v.parentNode.removeChild(v); },
  };
}

export function createPlayer(container, listener) {
  if (typeof webapis !== 'undefined' && webapis.avplay) return avplayBackend(container, listener);
  return videoBackend(container, listener);
}
