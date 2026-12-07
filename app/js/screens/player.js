// Playback. Direct play whenever the TV can decode the file (hardware, zero
// server load); otherwise ask Plex for HLS with the video passed through and
// only the audio/container converted. Seeking previews locally and only
// commits once the user stops pressing, because AVPlay seeks are slow.
import { DEV } from '../config.js';
import { h, setText, setTransform, toggleClass } from '../util/dom.js';
import { createPlayer } from '../platform/player.js';
import { isTizen, setScreenSaver, supports4K } from '../platform/tizen.js';
import { session } from '../session.js';
import { clock, episodeLabel, uuid } from '../util/format.js';
import * as icons from '../ui/icons.js';
import * as router from '../router.js';
import { log, warn, error } from '../util/log.js';
import { request } from '../plex/client.js';
import { parseSubtitles, CueTrack } from '../player/subtitles.js';

import { playbackMode } from '../player/capabilities.js';

const TEXT_SUBS = { srt: 1, subrip: 1, ass: 1, ssa: 1, mov_text: 1, vtt: 1, webvtt: 1, smi: 1 };

const OSD_HIDE_MS = 4000;
const SEEK_COMMIT_MS = 900;
const TIMELINE_MS = 10000;
const BUFFER_LIMIT_MS = 25000;

function deadline(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value); }, error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function streamsOf(part, type) {
  return (part && part.Stream || []).filter(s => s.streamType === type);
}

function isEmbeddedText(sub) {
  return !!sub && sub.index != null && !sub.key && !!TEXT_SUBS[sub.codec];
}

// External .srt/.ass/.vtt files: we fetch and draw these ourselves.
function isSidecarText(sub) {
  return !!sub && !!sub.key && !!TEXT_SUBS[sub.codec];
}

function subtitleLabel(s) {
  const title = s.displayTitle && s.displayTitle !== 'Unknown' ? s.displayTitle : (s.language || '');
  const kind = (s.codec || '').toUpperCase() + (s.key ? ' · external' : '');
  return title ? title + (s.key ? ' · external' : '') : kind || 'Subtitle';
}

function cleanSubtitle(text) {
  return String(text || '')
    .replace(/\{\\[^}]*\}/g, '')        // ASS override tags
    .replace(/<[^>]+>/g, '')            // <i>, <font> ...
    .replace(/\\N/g, '\n');
}

export function PlayerScreen(initial, { offset = null } = {}) {
  const el = h('div', 'screen player');
  const stage = h('div', 'player-stage', el);
  const subs = h('div', 'subs', el);
  const spinner = h('div', 'spinner', el);
  const pauseBig = h('div', 'pause-big', el);
  pauseBig.innerHTML = icons.pause;

  const osd = h('div', 'osd', el);
  const osdTop = h('div', 'osd-top', osd);
  const osdTitle = h('div', 'osd-title', osdTop);
  const osdSub = h('div', 'osd-sub', osdTop);
  const osdBottom = h('div', 'osd-bottom', osd);
  const bar = h('div', 'osd-bar', osdBottom);
  const barFill = h('div', 'osd-fill', bar);
  const knob = h('div', 'osd-knob', bar);
  const seekLabel = h('div', 'osd-seek', knob);
  const times = h('div', 'osd-times', osdBottom);
  const tNow = h('span', 'osd-now', times);
  const tInfo = h('span', 'osd-info', times);
  const tLeft = h('span', 'osd-left', times);
  const hintEl = h('div', 'osd-hint', osdBottom);
  hintEl.innerHTML = '▼ Audio &amp; subtitles';

  const panel = h('div', 'tracks hidden', el);
  const upnext = h('div', 'upnext hidden', el);
  const errorEl = h('div', 'player-error hidden', el);

  let item = initial;
  let media = null;
  let part = null;
  let mode = 'direct';
  let generation = 0;
  let bufferTimer = 0;
  let terminalError = false;
  let opening = false;
  let switchingTracks = false;
  let transcodeSession = null;
  const uhd = supports4K();
  const server = session.server;
  let base = 0;             // HLS restarts at an offset; AVPlay time is relative to it
  let position = offset || 0;
  let duration = initial.duration || 0;
  let paused = false;
  let started = false;
  let alive = true;
  let audioStream = null;
  let subStream = null;
  let seekTarget = null;
  let seekCount = 0;
  let lastSeekAt = 0;
  let seekTimer = 0;
  let osdTimer = 0;
  let timelineTimer = 0;
  let subTimer = 0;
  let lastText = 0;
  let upnextTimer = 0;
  let nextItem = null;
  let cueTrack = null;
  let cueTimer = 0;
  let cueFor = null;
  const playSession = uuid();

  const player = createPlayer(stage, {
    onTime(ms) {
      if (!started) return;
      position = base + ms;
      if (seekTarget == null) renderProgress(position);
    },
    onBuffering(on) {
      if (!started) return;
      toggleClass(spinner, 'on', on);
      if (!on) clearTimeout(bufferTimer);
      else {
        clearTimeout(bufferTimer);
        bufferTimer = setTimeout(() => failed('Playback stopped buffering progress'), BUFFER_LIMIT_MS);
      }
    },
    onEnd() { if (started) finished(); },
    onError(msg) { failed(msg, generation); },
    onSubtitle(text, ms) {
      clearTimeout(subTimer);
      setText(subs, cleanSubtitle(text));
      if (ms > 0) subTimer = setTimeout(() => setText(subs, ''), ms);
    },
  });

  // --- OSD --------------------------------------------------------------

  function renderProgress(ms) {
    const p = duration ? Math.max(0, Math.min(1, ms / duration)) : 0;
    setTransform(barFill, 'scaleX(' + p.toFixed(4) + ')');
    setTransform(knob, 'translateX(' + Math.round(p * 1728) + 'px)');
    const now = Date.now();
    if (now - lastText > 900 || seekTarget != null) {
      lastText = now;
      setText(tNow, clock(ms));
      setText(tLeft, '−' + clock(duration - ms));
      const ends = new Date(now + (duration - ms));
      let hh = ends.getHours();
      const ampm = hh >= 12 ? 'PM' : 'AM';
      hh = hh % 12 || 12;
      const mm = ends.getMinutes();
      setText(tInfo, 'Ends at ' + hh + ':' + (mm < 10 ? '0' : '') + mm + ' ' + ampm);
    }
  }

  function showOsd(sticky) {
    toggleClass(el, 'osd-on', true);
    clearTimeout(osdTimer);
    if (!sticky && !paused) osdTimer = setTimeout(() => toggleClass(el, 'osd-on', false), OSD_HIDE_MS);
  }

  function hideOsd() {
    clearTimeout(osdTimer);
    toggleClass(el, 'osd-on', false);
  }

  function renderTitles() {
    if (item.type === 'episode') {
      setText(osdTitle, item.grandparentTitle);
      setText(osdSub, episodeLabel(item) + '   ' + item.title);
    } else {
      setText(osdTitle, item.title);
      setText(osdSub, item.year || '');
    }
  }

  // --- Timeline ---------------------------------------------------------

  function report(state) {
    if (!item.ratingKey) return;
    if (DEV && window.__ss && window.__ss.muteTimeline) return;
    server.timeline({
      ratingKey: item.ratingKey,
      key: '/library/metadata/' + item.ratingKey,
      state,
      time: Math.floor(position),
      duration: Math.floor(duration),
      'X-Plex-Session-Identifier': playSession,
    });
  }

  function startTimeline() {
    clearInterval(timelineTimer);
    timelineTimer = setInterval(() => report(paused ? 'paused' : 'playing'), TIMELINE_MS);
  }

  // --- Opening ----------------------------------------------------------

  function decideMode() {
    return playbackMode(media, audioStream, !subStream || isEmbeddedText(subStream) || isSidecarText(subStream), {
      userAgent: navigator.userAgent, isTV: isTizen, uhd,
    });
  }

  async function open(atMs) {
    const current = ++generation;
    const active = () => alive && current === generation;
    const t0 = Date.now();
    started = false;
    opening = true;
    terminalError = false;
    clearInterval(timelineTimer);
    clearTimeout(bufferTimer);
    clearTimeout(subTimer);
    setText(subs, '');
    player.close();
    stopTranscode();
    errorEl.classList.add('hidden');
    toggleClass(spinner, 'on', true);
    try {
      let url;
      if (mode === 'direct') {
        base = 0;
        url = server.url(part.key);
      } else {
        base = atMs;
        const burn = subStream && !isSidecarText(subStream);
        transcodeSession = uuid();
        url = server.transcodeUrl(item, {
          session: transcodeSession, offsetMs: atMs, directStream: mode === 'stream',
          resolution: uhd ? '3840x2160' : '1920x1080',
          subtitleStreamID: burn ? subStream.id : undefined,
        });
        const decision = await request(url.replace('/start.m3u8', '/decision'));
        if (!active()) return;
        const mc = decision.MediaContainer || {};
        if (mc.generalDecisionCode >= 2000) throw new Error('Plex refused to convert this file');
      }
      log('play', mode, media.container + '/' + media.videoCodec, 'at', clock(atMs));
      player.open(url, { uhd: uhd && media.videoResolution === '4k' });
      await deadline(player.prepare(), BUFFER_LIMIT_MS, 'Video preparation timed out');
      if (!active()) return;
      if (mode === 'direct' && atMs > 0) await deadline(player.seek(atMs), 7000, 'Seek timed out');
      if (!active()) return;
      await deadline(player.play(), 7000, 'Playback start timed out');
      if (!active()) return;
      // After prepareAsync, AVPlay track queries/selection need PLAYING or PAUSED.
      if (mode === 'direct' && !applyTracks()) throw new Error('Selected track is unavailable in Direct Play');
      syncSidecar();
      paused = false;
      started = true;
      opening = false;
      position = atMs;
      toggleClass(el, 'paused', false);
      toggleClass(spinner, 'on', false);
      log('playing after ' + (Date.now() - t0) + 'ms (' + mode + ')');
      report('playing');
      startTimeline();
    } catch (e) {
      if (active()) failed(e.message, current);
    }
  }

  // Map Plex's chosen streams onto AVPlay's track list (same file order).
  function applyTracks() {
    const tracks = player.tracks();
    const audio = streamsOf(part, 2);
    if (audioStream && audio.length > 1 && isTizen) {
      const pos = audio.indexOf(audioStream);
      if (tracks.audio[pos] == null || !player.selectAudio(tracks.audio[pos])) return false;
    }
    if (isEmbeddedText(subStream)) {
      const pos = streamsOf(part, 3).filter(isEmbeddedText).indexOf(subStream);
      return tracks.text[pos] != null && player.selectText(tracks.text[pos]);
    }
    player.selectText(null);
    clearTimeout(subTimer);
    setText(subs, '');
    return true;
  }

  // Start/stop drawing an external subtitle file for the current selection.
  function syncSidecar() {
    if (!isSidecarText(subStream)) {
      cueTrack = null;
      cueFor = null;
      clearInterval(cueTimer);
      if (!isEmbeddedText(subStream)) setText(subs, '');
      return;
    }
    if (cueFor === subStream) return;
    cueFor = subStream;
    const stream = subStream;
    cueTrack = null;
    request(server.uri + stream.key, {
      token: server.token, params: { encoding: 'utf-8' }, text: true,
    })
      .then(text => {
        if (cueFor !== stream || !alive) return;
        cueTrack = new CueTrack(parseSubtitles(text, stream.codec));
        log('subtitles loaded', stream.displayTitle, cueTrack.cues.length + ' cues');
      })
      .catch(e => {
        if (cueFor === stream) cueFor = null;
        warn('subtitle fetch failed', e.message);
      });
    clearInterval(cueTimer);
    cueTimer = setInterval(() => {
      if (cueTrack && started) setText(subs, cueTrack.at(base + player.time()));
    }, 120);
  }

  async function start() {
    try {
      const full = await server.metadata(item.ratingKey);
      if (!alive) return;
      item = full;
      duration = item.duration || duration;
      media = (item.Media || [])[0];
      part = media && media.Part && media.Part[0];
      if (!part || !part.key) throw new Error('No playable media');
      const audios = streamsOf(part, 2);
      audioStream = audios.find(s => s.selected) || audios[0] || null;
      subStream = streamsOf(part, 3).find(s => s.selected) || null;
      renderTitles();
      mode = decideMode();
      if (offset == null) offset = item.viewOffset || 0;
      position = offset;
      renderProgress(position);
      showOsd();
      await open(offset);
    } catch (e) {
      failed(e.message || String(e));
    }
  }

  function stopTranscode() {
    if (!transcodeSession) return;
    server.stopTranscode(transcodeSession);
    transcodeSession = null;
  }

  function failed(msg, current = generation) {
    if (!alive || current !== generation || terminalError) return;
    if (started) report('stopped');
    started = false;
    opening = false;
    clearInterval(timelineTimer);
    clearTimeout(bufferTimer);
    if (media && part && mode !== 'transcode') {
      // Retry once with a remux where possible, then force H.264/AAC conversion.
      const remux = mode === 'direct' && !isEmbeddedText(subStream) &&
        (media.videoCodec === 'h264' || media.videoCodec === 'hevc');
      mode = remux ? 'stream' : 'transcode';
      warn('Playback retry using ' + mode);
      open(position);
      return;
    }
    terminalError = true;
    player.close();
    stopTranscode();
    error('playback failed', msg);
    toggleClass(spinner, 'on', false);
    errorEl.classList.remove('hidden');
    setText(errorEl, 'Playback failed: ' + msg + '. Press Back to return.');
  }

  // --- Controls ---------------------------------------------------------

  function togglePause() {
    if (!started) return;
    if (paused) {
      Promise.resolve().then(() => player.play()).catch(() => failed('Could not resume playback'));
      paused = false;
      showOsd();
    } else {
      try { player.pause(); } catch (e) { failed('Could not pause playback'); return; }
      paused = true;
      showOsd(true);
    }
    toggleClass(el, 'paused', paused);
    report(paused ? 'paused' : 'playing');
  }

  function seekBy(dir) {
    if (!started) return;
    const now = Date.now();
    seekCount = now - lastSeekAt < 700 ? seekCount + 1 : 0;
    lastSeekAt = now;
    const step = seekCount < 3 ? 10000 : seekCount < 8 ? 30000 : seekCount < 16 ? 60000 : 180000;
    const from = seekTarget == null ? position : seekTarget;
    seekTarget = Math.max(0, Math.min(duration - 3000, from + dir * step));
    toggleClass(el, 'seeking', true);
    setText(seekLabel, clock(seekTarget));
    renderProgress(seekTarget);
    showOsd(true);
    clearTimeout(seekTimer);
    seekTimer = setTimeout(commitSeek, SEEK_COMMIT_MS);
  }

  async function commitSeek() {
    if (!started) return;
    const current = generation;
    clearTimeout(seekTimer);
    if (seekTarget == null) return;
    const target = seekTarget;
    seekTarget = null;
    toggleClass(el, 'seeking', false);
    showOsd();
    position = target;
    try {
      if (mode === 'direct') {
        toggleClass(spinner, 'on', true);
        await deadline(player.seek(target), 7000, 'Seek timed out');
        if (!alive || current !== generation) return;
        toggleClass(spinner, 'on', false);
        if (paused) togglePause();
      } else {
        await open(target);
      }
    } catch (e) {
      if (!alive || current !== generation) return;
      warn('seek failed, reopening', e.message);
      open(target);
    }
  }

  // --- Audio / subtitle picker ------------------------------------------

  let panelCol = 0;
  let panelIndex = [0, 0];
  let panelLists = [[], []];
  let panelStatus = '';

  function openPanel(message = '') {
    panelStatus = message;
    const audios = streamsOf(part, 2);
    const texts = streamsOf(part, 3);
    panelLists = [
      audios.map(s => ({ label: s.displayTitle || s.language || 'Track', stream: s, on: s === audioStream })),
      [{ label: 'Off', stream: null, on: !subStream }].concat(texts.map(s => ({ label: subtitleLabel(s), stream: s, on: s === subStream }))),
    ];
    panelIndex = panelLists.map(l => Math.max(0, l.findIndex(x => x.on)));
    panelCol = 0;
    renderPanel();
    panel.classList.remove('hidden');
    hideOsd();
  }

  function renderPanel() {
    panel.innerHTML = '';
    ['Audio', 'Subtitles'].forEach((name, c) => {
      const col = h('div', 'tracks-col', panel);
      const head = h('div', 'tracks-head', col);
      head.innerHTML = c === 0 ? icons.audio : icons.subtitles;
      h('span', '', head).textContent = name;
      panelLists[c].forEach((opt, i) => {
        const row = h('div', 'tracks-opt', col);
        row.textContent = opt.label;
        toggleClass(row, 'on', opt.on);
        toggleClass(row, 'focus', c === panelCol && i === panelIndex[c]);
      });
    });
    if (panelStatus) setText(h('p', 'tracks-status', panel), panelStatus);
  }

  async function choose(col, opt) {
    if (switchingTracks) return;
    switchingTracks = true;
    const current = generation;
    const oldAudio = audioStream;
    const oldSub = subStream;
    if (col === 0) audioStream = opt.stream;
    else subStream = opt.stream;
    panel.classList.add('hidden');
    try {
      await server.selectStreams(part.id, {
        audioStreamID: audioStream ? audioStream.id : undefined,
        subtitleStreamID: subStream ? subStream.id : 0,
      });
    } catch (e) {
      if (!alive || current !== generation) { switchingTracks = false; return; }
      warn('Plex could not save the track selection');
      if (mode !== 'direct' || decideMode() !== 'direct') {
        audioStream = oldAudio;
        subStream = oldSub;
        switchingTracks = false;
        openPanel('Could not switch tracks. Press OK to retry.');
        return;
      }
    }
    switchingTracks = false;
    if (!alive || current !== generation) return;
    const wanted = decideMode();
    if (wanted === 'direct' && mode === 'direct') {
      if (applyTracks()) syncSidecar();
      else failed('Selected track is unavailable in Direct Play');
    } else if (mode !== 'direct' && wanted === mode && col === 1 &&
        isSidecarText(subStream) && (!oldSub || isSidecarText(oldSub))) {
      syncSidecar();
    } else {
      mode = wanted;
      await open(position);
    }
  }

  function panelKey(action) {
    if (action === 'back' || action === 'up' && panelIndex[panelCol] === 0) { panel.classList.add('hidden'); return true; }
    if (action === 'left' || action === 'right') panelCol = action === 'left' ? 0 : 1;
    if (action === 'up') panelIndex[panelCol]--;
    if (action === 'down') panelIndex[panelCol] = Math.min(panelLists[panelCol].length - 1, panelIndex[panelCol] + 1);
    if (action === 'enter') {
      const opt = panelLists[panelCol][panelIndex[panelCol]];
      if (opt) choose(panelCol, opt);
      return true;
    }
    renderPanel();
    return true;
  }

  // --- Ending -----------------------------------------------------------

  async function nextEpisode() {
    const eps = await server.children(item.parentRatingKey);
    const i = eps.findIndex(e => e.ratingKey === item.ratingKey);
    if (i >= 0 && i < eps.length - 1) return eps[i + 1];
    const seasons = (await server.children(item.grandparentRatingKey)).filter(s => s.type === 'season');
    const si = seasons.findIndex(s => s.ratingKey === item.parentRatingKey);
    if (si >= 0 && si < seasons.length - 1) return (await server.children(seasons[si + 1].ratingKey))[0] || null;
    return null;
  }

  async function finished() {
    position = duration;
    report('stopped');
    clearInterval(timelineTimer);
    clearTimeout(bufferTimer);
    started = false;
    player.close();
    stopTranscode();
    if (item.type !== 'episode') { exit(); return; }
    try { nextItem = await nextEpisode(); } catch (e) { nextItem = null; }
    if (!alive) return;
    if (!nextItem) { exit(); return; }
    let left = 10;
    upnext.classList.remove('hidden');
    const render = () => {
      upnext.innerHTML = '';
      h('div', 'upnext-label', upnext).textContent = 'Up next in ' + left;
      h('div', 'upnext-title', upnext).textContent = episodeLabel(nextItem) + '   ' + nextItem.title;
      h('div', 'upnext-hint', upnext).textContent = 'OK to play now · Back to stop';
    };
    render();
    upnextTimer = setInterval(() => {
      left--;
      if (left <= 0) playNext();
      else render();
    }, 1000);
  }

  function playNext() {
    clearInterval(upnextTimer);
    router.replace(PlayerScreen(nextItem, { offset: 0 }));
  }

  function exit() {
    router.back();
  }

  function teardown() {
    if (!alive) return;
    alive = false;
    if (started && position < duration) report('stopped');
    [seekTimer, osdTimer, subTimer, bufferTimer].forEach(clearTimeout);
    clearInterval(timelineTimer);
    clearInterval(upnextTimer);
    clearInterval(cueTimer);
    player.destroy();
    stopTranscode();
    document.documentElement.classList.remove('playing');
    setScreenSaver(true);
    document.removeEventListener('visibilitychange', onVisibility);
  }

  function onVisibility() {
    if (document.hidden) {
      if (started && !paused) togglePause();
      player.suspend();
    } else {
      player.restore();
    }
  }

  return {
    el,
    name: 'player',
    onShow() {
      document.documentElement.classList.add('playing');
      setScreenSaver(false);
      document.addEventListener('visibilitychange', onVisibility);
      renderTitles();
      if (!started && !opening && !terminalError) start();
    },
    onKey(action) {
      if (!upnext.classList.contains('hidden')) {
        if (action === 'enter') { playNext(); return true; }
        if (action === 'back' || action === 'stop') { exit(); return true; }
        return true;
      }
      if (terminalError && (action === 'back' || action === 'stop')) { exit(); return true; }
      if (!panel.classList.contains('hidden')) return panelKey(action);
      switch (action) {
        case 'enter':
          if (seekTarget != null) commitSeek();
          else if (el.classList.contains('osd-on') || paused) togglePause();
          else showOsd();
          return true;
        case 'playpause': if (seekTarget != null) commitSeek(); else togglePause(); return true;
        case 'play': if (paused) togglePause(); return true;
        case 'pause': if (!paused) togglePause(); return true;
        case 'left': case 'rw': seekBy(-1); return true;
        case 'right': case 'ff': seekBy(1); return true;
        case 'up': case 'info': showOsd(); return true;
        case 'down': if (started && part && !switchingTracks) openPanel(); return true;
        case 'stop': exit(); return true;
        case 'back':
          if (seekTarget != null) { seekTarget = null; toggleClass(el, 'seeking', false); renderProgress(position); showOsd(); return true; }
          if (el.classList.contains('osd-on') && !paused) { hideOsd(); return true; }
          exit();
          return true;
      }
      return true;
    },
    onHide() {},
    destroy: teardown,
  };
}
