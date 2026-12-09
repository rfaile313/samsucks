// Playback. Direct play whenever the TV can decode the file (hardware, zero
// server load); otherwise ask Plex for HLS with the video passed through and
// only the audio/container converted. Seeking previews locally and only
// commits once the user stops pressing, because AVPlay seeks are slow.
import { DEV } from '../config.js';
import { h, setText, setTransform, toggleClass, show } from '../util/dom.js';
import { createPlayer } from '../platform/player.js';
import { setScreenSaver, supports4K } from '../platform/tizen.js';
import { session } from '../session.js';
import { clock, episodeCode, duration as runtime, uuid } from '../util/format.js';
import * as icons from '../ui/icons.js';
import * as router from '../router.js';
import { log, warn, error } from '../util/log.js';
import { request } from '../plex/client.js';
import { parseSubtitles, CueTrack } from '../player/subtitles.js';
import { createImageSubs } from '../player/imagesubs.js';
import { load as loadImage } from '../ui/images.js';
import * as store from '../util/store.js';
import { Menu } from '../ui/menu.js';
import { toast } from '../ui/toast.js';
import { clearLogo } from './home.js';

// What a 2022 Samsung (Tizen 6.5) decodes natively. No DTS on 2018+ models.
const DIRECT = {
  container: { mp4: 1, m4v: 1, mov: 1, mkv: 1, webm: 1, ts: 1, mpegts: 1, avi: 1 },
  video: { h264: 1, hevc: 1, vp9: 1, av1: 1, mpeg4: 1, mpeg2video: 1, vc1: 1 },
  audio: { aac: 1, ac3: 1, eac3: 1, mp3: 1, mp2: 1, flac: 1, opus: 1, vorbis: 1, pcm: 1 },
};
const TEXT_SUBS = { srt: 1, subrip: 1, ass: 1, ssa: 1, mov_text: 1, vtt: 1, webvtt: 1, smi: 1 };

const OSD_HIDE_MS = 4000;
const SEEK_COMMIT_MS = 900;
const TIMELINE_MS = 10000;
// A second dropped connection inside this window counts as a real failure.
const RECOVER_GAP_MS = 60000;
// PMS's terminationCode for its "Terminate Sessions Paused for Longer Than" limit.
const PAUSED_TOO_LONG = 2008;
const UPNEXT_ART_W = 480;
const UPNEXT_ART_H = 270;
const PLAY = 1; // the play/pause button's place in the controls
const NOT_4K = 'Subtitle not shown: it would force a 4K re-encode';
const NOT_AVAILABLE = 'This subtitle isn\'t available for this file';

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

// Embedded PGS at 4K: the app draws it from a stream of its own, so the video plays untouched.
function isDrawnImage(sub, media) {
  return !!sub && sub.index != null && !sub.key && sub.codec === 'pgs' && media.videoResolution === '4k';
}

// The subtitle deliveries an HLS open tries in order; the first the server accepts wins.
// Burning in re-encodes the video, which runs below realtime at 4K, so 4K never burns.
function subtitlePlan(sub, media) {
  if (!sub || isSidecarText(sub) || isDrawnImage(sub, media)) return ['none'];
  const burn = media.videoResolution === '4k' ? [] : ['burn'];
  return (isEmbeddedText(sub) ? ['segmented'] : []).concat(burn, 'none');
}

// A server that can't segment a subtitle may still answer success, so look where it put the stream.
function delivered(mc, subtitles, sub) {
  if (mc.generalDecisionCode >= 2000) return false;
  if (subtitles !== 'segmented') return true;
  const m = (mc.Metadata || [])[0];
  const p = m && m.Media && m.Media[0] && m.Media[0].Part && m.Media[0].Part[0];
  return streamsOf(p, 3).some(s => s.location === 'segments-subs' && String(s.id) === String(sub.id));
}

// An external text file matching an embedded text subtitle (same language, same SDH/forced
// flags), e.g. one extracted next to the MKV. Over HLS the app draws it, so the server
// converts no subtitle.
function sidecarTwin(part, sub) {
  const same = s => isSidecarText(s) && s.languageCode === sub.languageCode && !!s.forced === !!sub.forced;
  const candidates = streamsOf(part, 3).filter(same);
  return candidates.find(s => !!s.hearingImpaired === !!sub.hearingImpaired) || candidates[0] || null;
}

const subtitlePrefKey = () => 'subtitlePref.' + ((session.user && session.user.uuid) || '');

// Titles too: many files leave the flags unset and only say it there.
const isSdh = s => !!s.hearingImpaired || /\b(sdh|cc)\b/i.test(s.title || '');
const isForced = s => !!s.forced || /\b(forced|signs)\b/i.test(s.title || '');

function rememberSubtitle(s) {
  store.set(subtitlePrefKey(), s
    ? { language: s.languageCode || '', sdh: isSdh(s), forced: isForced(s), title: s.title || '' }
    : false);
}

function selectedSubtitle(part) {
  return streamsOf(part, 3).find(s => s.selected) || null;
}

// The profile's last choice in the player, matched to this file's tracks. Plex's own selection
// stands until there is a choice, and for a file without a match.
function preferredSubtitle(part, media) {
  const want = store.get(subtitlePrefKey(), null);
  if (want === false) return null;
  const selected = selectedSubtitle(part);
  if (!want) return selected;
  const isText = s => isEmbeddedText(s) || isSidecarText(s);
  const score = s => (isText(s) ? 8 : 0) + (isSdh(s) === want.sdh ? 4 : 0) +
    (s === selected ? 2 : 0) + ((s.title || '') === want.title ? 1 : 0);
  return streamsOf(part, 3)
    .filter(s => (s.languageCode || '') === want.language && isForced(s) === want.forced)
    // 4K never burns, so an image subtitle the app doesn't draw would show nothing.
    .filter(s => isText(s) || isDrawnImage(s, media) || media.videoResolution !== '4k')
    .sort((a, b) => score(b) - score(a))[0] || selected;
}

function subtitleLabel(s) {
  const title = s.displayTitle && s.displayTitle !== 'Unknown' ? s.displayTitle : (s.language || '');
  const kind = (s.codec || '').toUpperCase() + (s.key ? ' · external' : '');
  return title ? title + (s.key ? ' · external' : '') : kind || 'Subtitle';
}

// Settings owns the prefs object; a missing key means its default.
function autoplayNext() {
  const prefs = store.get('prefs', null);
  return !(prefs && prefs.autoplayNext === false);
}

function upnextSeconds() {
  const prefs = store.get('prefs', null);
  return (prefs && prefs.upnextSeconds) || 10;
}

function button(parent, icon, label) {
  const b = h('div', 'btn', parent);
  b.innerHTML = icon;
  h('span', '', b).textContent = label;
  return b;
}

function cleanSubtitle(text) {
  return String(text || '')
    .replace(/\0/g, '')                 // AVPlay NUL-terminates HLS WebVTT cues
    .replace(/<br\s*\/?>/gi, '\n')      // HLS WebVTT cues arrive with <br> for line breaks
    .replace(/\{\\[^}]*\}/g, '')        // ASS override tags
    .replace(/<[^>]+>/g, '')            // <i>, <font> ...
    .replace(/\\N/g, '\n');
}

export function PlayerScreen(initial, { offset = null } = {}) {
  const el = h('div', 'screen player');
  const stage = h('div', 'player-stage', el);
  const subs = h('div', 'subs', el);
  const imageCanvas = h('canvas', 'image-subs', el);
  const spinner = h('div', 'spinner', el);
  const pauseBig = h('div', 'pause-big', el);
  pauseBig.innerHTML = icons.pause;

  const osd = h('div', 'osd', el);
  h('img', 'osd-scrim-top', osd).src = 'img/scrim-top.png';
  h('img', 'osd-scrim-bottom', osd).src = 'img/scrim-bottom.png';
  const osdTitle = h('div', 'osd-title', osd);
  const logoBox = h('div', 'osd-logo-box', osdTitle);
  const osdLogo = h('img', 'osd-logo', logoBox);
  const osdName = h('div', 'osd-name', logoBox);
  const osdSub = h('div', 'osd-sub', osdTitle);
  const bar = h('div', 'osd-bar', osd);
  const barFill = h('div', 'osd-fill', bar);
  const knob = h('div', 'osd-knob', bar);
  const seekLabel = h('div', 'osd-seek', knob);
  const times = h('div', 'osd-times', osd);
  const tNow = h('span', 'osd-now', times);
  const tInfo = h('span', 'osd-info', times);
  const tLeft = h('span', 'osd-left', times);
  const controls = h('div', 'osd-controls', osd);

  const upnext = h('div', 'upnext hidden', el);
  const skipBtn = h('div', 'btn skip hidden', el);
  const errorEl = h('div', 'player-error hidden', el);
  const menu = new Menu(el);

  let item = initial;
  let media = null;
  let part = null;
  let mode = 'direct';
  let triedFallback = false;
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
  // A committed seek's target until the player is there; what it reports meanwhile is stale.
  let seekLanding = null;
  // The last committed target. A seek lands on the keyframe before it, so a step from where it
  // landed could fall short of the next keyframe and land in the same place again.
  let committed = null;
  // Play/pause was pressed while a seek was pending, so its commit keeps that state.
  let pauseTouched = false;
  let osdTimer = 0;
  let timelineTimer = 0;
  let subTimer = 0;
  // AVPlay sends a text cue once, at its start, so it must stay up through a pause: it is
  // hidden by playback time, never wall-clock time.
  let subEnd = 0;
  let lastText = 0;
  let upnextTimer = 0;
  // 'credits': the card sits over the still-playing credits. 'end': the file is done.
  let upnextMode = null;
  let ending = false; // the file is done; only Back and Stop apply until the next screen
  let nextItem = null;
  let cueTrack = null;
  let cueTimer = 0;
  let cueFor = null;
  // What the open HLS session carries: { audio, subtitles, sub }, sub only if the server delivers it.
  let carried = null;
  let noticed = null;       // the subtitle selection the not-shown notice went out for
  let textPending = false;  // AVPlay refused the subtitle right after play; one retry on the next time update
  let markers = [];
  let creditsMarker = null;
  let skipFor = null;
  let nextLookup = null;
  let switching = false;
  let openSeq = 0;
  let opening = false;
  // The connection or the server's session is gone: the next play or seek reopens.
  let stale = false;
  let recoveredAt = 0;
  // Focus inside the OSD: the seek bar, or the button row under it.
  let zone = 'bar';
  let btnIndex = 0;
  let upnextIndex = 0;
  let upnextButtons = [];
  let upnextLabel = null;
  let upnextCd = null;
  let skipLabel = '';
  const playSession = uuid();

  // Back 10s, play/pause, forward 10s, then Audio and subtitles and Next episode at the right.
  const fwd = h('div', 'btn osd-fwd');
  h('span', '', fwd).textContent = '10s';
  fwd.insertAdjacentHTML('beforeend', icons.restart);
  const buttons = [
    { el: button(controls, icons.restart, '10s'), run: () => seekBy(-1, 10000) },
    { el: h('div', 'btn osd-play', controls), run: togglePause },
    { el: controls.appendChild(fwd), run: () => seekBy(1, 10000) },
    { el: button(controls, icons.subtitles, 'Audio and subtitles'), run: () => { if (part) openPanel(); } },
  ];
  buttons[3].el.classList.add('osd-tracks');
  if (initial.type === 'episode') {
    buttons.push({ el: button(controls, icons.next, 'Next episode'), run: () => jumpEpisode(1) });
  }
  const playBtn = buttons[PLAY].el;
  playBtn.innerHTML = icons.pause;
  playBtn._paused = false;
  btnIndex = PLAY;
  setSkip('Skip intro');

  const player = createPlayer(stage, {
    onTime(ms) {
      if (!started || seekLanding != null) return;
      if (textPending) {
        textPending = false;
        if (!selectTracks()) {
          // AVPlay would otherwise show the file's first text track.
          player.selectText(null);
          if (isEmbeddedText(subStream)) subtitleNotice(NOT_AVAILABLE);
        }
      }
      position = base + ms;
      if (seekTarget == null) {
        renderProgress(position);
        updateSkip(position);
      }
    },
    onBuffering(on) { toggleClass(spinner, 'on', on); },
    onEnd() { finished(); },
    // An open or a seek in flight reports its own failure.
    onError(msg) { if (alive && started && !opening && seekLanding == null && !ending) recover(msg); },
    onSubtitle(text, ms) {
      if (textPending) return; // a cue of AVPlay's own pick
      setText(subs, cleanSubtitle(text));
      subEnd = ms > 0 ? player.time() + ms : 0;
      armSubHide();
    },
  });

  function armSubHide() {
    clearTimeout(subTimer);
    if (subEnd) subTimer = setTimeout(() => setText(subs, ''), Math.max(0, subEnd - player.time()));
  }

  // AVPlay reports stale time until a seek lands.
  const images = createImageSubs(imageCanvas, {
    time: () => started && seekLanding == null ? base + player.time() : null,
    onFail: () => subtitleNotice(NOT_AVAILABLE),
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

  // from: the zone to focus when this reveals a hidden OSD.
  function showOsd(sticky, from) {
    // The OSD and the credits card never share the screen; the card returns only when the credits are entered again.
    if (upnextMode === 'credits') hideUpNext();
    if (!el.classList.contains('osd-on')) {
      zone = from || 'bar';
      renderFocus();
    }
    toggleClass(el, 'osd-on', true);
    clearTimeout(osdTimer);
    if (!sticky && !paused) osdTimer = setTimeout(hideOsd, OSD_HIDE_MS);
  }

  function setZone(z) {
    if (zone === z) return;
    zone = z;
    renderFocus();
  }

  function renderFocus() {
    buttons.forEach((b, i) => toggleClass(b.el, 'focus', zone === 'buttons' && i === btnIndex));
    toggleClass(el, 'osd-buttons', zone === 'buttons');
  }

  function setPaused(p) {
    paused = p;
    toggleClass(el, 'paused', p);
    if (playBtn._paused === p) return;
    playBtn._paused = p;
    playBtn.innerHTML = p ? icons.play : icons.pause;
  }

  function hideOsd() {
    clearTimeout(osdTimer);
    toggleClass(el, 'osd-on', false);
  }

  // The show's or movie's clear logo, else its name; the tile's item has no logo until the
  // full metadata arrives.
  function renderTitles() {
    const logoPath = clearLogo(item);
    show(osdLogo, !!logoPath);
    show(osdName, !logoPath);
    if (logoPath) {
      const url = session.server.image(logoPath, 320, 96, { format: 'png' });
      if (osdLogo.getAttribute('src') !== url) osdLogo.src = url;
    } else {
      setText(osdName, item.type === 'episode' ? item.grandparentTitle : item.title);
    }
    setText(osdSub, item.type === 'episode' ? episodeCode(item) + '  ·  ' + item.title : (item.year || ''));
  }

  function setSkip(label) {
    if (label === skipLabel) return;
    skipLabel = label;
    skipBtn.innerHTML = label === 'Skip intro' ? icons.next : icons.check;
    h('span', '', skipBtn).textContent = label;
  }

  function flashHint(msg) {
    toast(msg);
    showOsd();
  }

  // --- Timeline ---------------------------------------------------------

  function report(state) {
    if (!item.ratingKey) return Promise.resolve({});
    if (DEV && window.__ss && window.__ss.muteTimeline) return Promise.resolve({});
    return session.server.timeline({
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
    timelineTimer = setInterval(tick, TIMELINE_MS);
  }

  async function tick() {
    const { terminationCode, terminationText } = await report(paused ? 'paused' : 'playing');
    if (!terminationCode || !alive || !timelineTimer || !paused || stale) return;
    log('server ended the paused session:', terminationText);
    stale = true;
    stopTimeline();
  }

  // PMS answers 503 for the file of a session it terminated until that session reports stopped.
  function stopTimeline() {
    if (!timelineTimer) return Promise.resolve({});
    clearInterval(timelineTimer);
    timelineTimer = 0;
    return report('stopped');
  }

  // --- Opening ----------------------------------------------------------

  function decideMode() {
    const directOk = DIRECT.container[media.container] && DIRECT.video[media.videoCodec] &&
      (!audioStream || DIRECT.audio[audioStream.codec]);
    // A subtitle needs HLS only to be burned in.
    const burns = subtitlePlan(subStream, media)[0] === 'burn';
    return directOk && !burns ? 'direct' : 'hls';
  }

  // Only the latest open reports: one it replaced fails as AVPlay closes under it, and AVPlay
  // can report one failure twice, through onerror and the rejected prepare.
  async function open(atMs, opts) {
    const seq = ++openSeq;
    opening = true;
    try {
      await openAt(seq, atMs, opts);
    } catch (e) {
      if (alive && seq === openSeq) throw e;
    } finally {
      if (seq === openSeq) opening = false;
    }
  }

  async function openAt(seq, atMs, { stayPaused = false } = {}) {
    const server = session.server;
    const live = () => alive && seq === openSeq;
    const t0 = Date.now();
    started = false;
    carried = null;
    textPending = false;
    clearTimeout(subTimer);
    subEnd = 0;
    setText(subs, '');
    errorEl.classList.add('hidden');
    toggleClass(spinner, 'on', true);
    if (stale) {
      const ended = await stopTimeline();
      if (!live()) return;
      stale = false;
      // Any other code means someone stopped this stream, so it must not resume by itself.
      if (ended.terminationCode && ended.terminationCode !== PAUSED_TOO_LONG) throw new Error(ended.terminationText);
    }
    let url;
    if (mode === 'direct') {
      base = 0;
      url = server.url(part.key);
    } else {
      base = atMs;
      preferTwin();
      // PMS 1.42+ rejects start.m3u8 unless a decision was made for the session first.
      const decide = async () => (await request(url.replace('/start.m3u8', '/decision'))).MediaContainer || {};
      let mc, subtitles;
      for (subtitles of subtitlePlan(subStream, media)) {
        url = server.transcodeUrl(item, { session: playSession, offsetMs: atMs, subtitles });
        mc = await decide();
        if (!live()) return;
        if (subtitles === 'none' || delivered(mc, subtitles, subStream)) break;
        warn('server refused subtitles=' + subtitles + ':', mc.transcodeDecisionText || mc.generalDecisionText || '');
      }
      if (mc.generalDecisionCode && mc.generalDecisionCode >= 2000) throw new Error(mc.generalDecisionText || 'Server refused to convert this file');
      carried = { audio: audioStream, subtitles, sub: subtitles === 'none' ? null : subStream };
    }
    noticeIfDropped();
    syncImages(atMs);
    log('play', mode, item.title, media.container + '/' + media.videoCodec + '/' + (audioStream && audioStream.codec), 'at', clock(atMs));
    player.open(url, { uhd: media.videoResolution === '4k' && supports4K() });
    await player.prepare();
    if (!live()) return;
    if (mode === 'direct') {
      if (atMs > 0) await player.seek(atMs);
      if (!live()) return;
    } else {
      // AVPlay counts from the stream's first frame, which sits up to a keyframe gap before atMs.
      let real = await server.realStartMs(playSession);
      for (let i = 0; real === null && i < 2 && live(); i++) {
        await new Promise(r => setTimeout(r, 150));
        real = await server.realStartMs(playSession);
      }
      if (!live()) return;
      if (real != null) base = real;
      else warn('real start unknown, clock may run ahead by a keyframe gap');
    }
    syncSidecar();
    if (!player.play()) throw new Error('AVPlay refused to play');
    // AVPlay takes a track only once playing, and an HLS track list can lag behind play().
    textPending = !selectTracks();
    if (stayPaused) player.pause();
    setPaused(stayPaused);
    started = true;
    position = mode === 'direct' ? atMs : base;
    toggleClass(spinner, 'on', false);
    log('playing after ' + (Date.now() - t0) + 'ms (' + mode + ')' + (mode === 'direct' ? '' : ' from ' + base / 1000 + 's, asked ' + atMs / 1000 + 's'));
    report(stayPaused ? 'paused' : 'playing');
    startTimeline();
  }

  // False when AVPlay refused the subtitle choice.
  function selectTracks() {
    if (mode === 'direct') return applyTracks();
    return carried.subtitles !== 'segmented' || showText();
  }

  // Map Plex's chosen streams onto AVPlay's track list (same file order).
  function applyTracks() {
    const t = player.tracks();
    if (audioStream && t.audio.length > 1) {
      const pos = streamsOf(part, 2).indexOf(audioStream);
      if (pos >= 0 && t.audio[pos] != null) player.selectAudio(t.audio[pos]);
    }
    if (isEmbeddedText(subStream)) {
      const pos = streamsOf(part, 3).filter(isEmbeddedText).indexOf(subStream);
      return pos >= 0 && t.text[pos] != null && player.selectText(t.text[pos]);
    }
    setText(subs, '');
    return player.selectText(null);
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
    fetch(session.server.url(stream.key, { encoding: 'utf-8' }))
      .then(r => r.text())
      .then(text => {
        if (cueFor !== stream || !alive) return;
        cueTrack = new CueTrack(parseSubtitles(text, stream.codec));
        log('subtitles loaded', stream.displayTitle, cueTrack.cues.length + ' cues');
      })
      .catch(e => warn('subtitle fetch failed', e.message));
    clearInterval(cueTimer);
    cueTimer = setInterval(() => {
      if (cueTrack && started) setText(subs, cueTrack.at(base + player.time()));
    }, 120);
  }

  // Starts beside playback, never in front of it; a position already held costs nothing.
  function syncImages(atMs) {
    if (isDrawnImage(subStream, media)) images.show(item, subStream, atMs);
    else images.stop();
  }

  // Over HLS only: direct play shows the embedded track itself.
  function preferTwin() {
    const twin = isEmbeddedText(subStream) && sidecarTwin(part, subStream);
    if (!twin) return;
    log('using external twin of embedded subtitle:', twin.displayTitle);
    subStream = twin;
  }

  // A segmented subtitle reaches AVPlay as the HLS text rendition; once selected, its cues
  // arrive through onSubtitle.
  function showText() {
    const t = player.tracks();
    return t.text.length > 0 && player.selectText(t.text[0]);
  }

  // Once per subtitle selection, not on every seek reopen.
  function subtitleNotice(text) {
    if (noticed === subStream) return;
    noticed = subStream;
    toast(text);
  }

  // The selected subtitle is shown neither by AVPlay, the HLS session nor the app.
  function noticeIfDropped() {
    if (!subStream || isSidecarText(subStream) || isDrawnImage(subStream, media)) return;
    const shown = mode === 'direct' ? isEmbeddedText(subStream) : !!carried.sub;
    if (!shown) subtitleNotice(media.videoResolution === '4k' ? NOT_4K : NOT_AVAILABLE);
  }

  async function start() {
    try {
      const full = await session.server.metadata(item.ratingKey);
      if (!alive) return;
      item = full;
      duration = item.duration || duration;
      // Only the credits that run to the end; earlier ones can precede a post-credits scene.
      const credits = (item.Marker || []).filter(m => m.type === 'credits');
      creditsMarker = credits.find(m => m.final) || credits[credits.length - 1] || null;
      markers = (item.Marker || []).filter(m => m.type === 'intro').concat(creditsMarker || []);
      media = (item.Media || [])[0];
      part = media && media.Part && media.Part[0];
      if (!part) throw new Error('No playable media');
      const audios = streamsOf(part, 2);
      audioStream = audios.find(s => s.selected) || audios[0] || null;
      subStream = preferredSubtitle(part, media);
      renderTitles();
      mode = decideMode();
      if (offset == null) offset = item.viewOffset || 0;
      position = offset;
      renderProgress(position);
      showOsd();
      // PMS converts the streams stored on the part, so an HLS open must wait for the write.
      if (subStream !== selectedSubtitle(part)) {
        await session.server.selectStreams(part.id, { subtitleStreamID: subStream ? subStream.id : 0 });
        if (!alive) return;
      }
      await open(offset);
    } catch (e) {
      failed(e.message || String(e));
    }
  }

  function failed(msg) {
    if (!alive || ending) return;
    if (mode === 'direct' && !triedFallback && media) {
      // The file looked direct-playable but the TV choked: let Plex convert it.
      warn('direct play failed (' + msg + '), falling back to HLS');
      triedFallback = true;
      mode = 'hls';
      open(position, { stayPaused: paused }).catch(e => failed(e.message));
      return;
    }
    showError(msg);
  }

  function showError(msg) {
    if (!alive || ending) return;
    error('playback failed', msg);
    stopCountdown();
    stopTimeline();
    images.stop();
    toggleClass(spinner, 'on', false);
    errorEl.classList.remove('hidden');
    setText(errorEl, 'Playback failed: ' + msg);
  }

  // A dropped connection mid-file, typically after a long pause: reopen where it was, in the
  // same mode. Paused, it waits for Play so nothing reconnects in the background.
  // Other errors still mean the TV can't play the file.
  function recover(msg) {
    stale = true;
    if (!/CONNECTION|NETWORK|TIMEOUT/.test(msg)) { failed(msg); return; }
    if (Date.now() - recoveredAt < RECOVER_GAP_MS) { showError(msg); return; }
    warn('playback error (' + msg + '), reopening at ' + clock(position));
    if (!paused) { reconnect(); return; }
    toggleClass(spinner, 'on', false);
  }

  function reconnect() {
    recoveredAt = Date.now();
    stale = true;
    open(position).catch(e => showError(e.message));
  }

  // --- Controls ---------------------------------------------------------

  function togglePause() {
    if (!started) return;
    if (seekTarget != null || seekLanding != null) pauseTouched = true;
    if (paused) {
      setPaused(false);
      showOsd();
      if (stale || !player.play()) { reconnect(); return; }
      armSubHide();
    } else {
      player.pause();
      clearTimeout(subTimer);
      setPaused(true);
      showOsd(true);
    }
    report(paused ? 'paused' : 'playing');
  }

  // fixed: a 10s pill's step, which leaves focus on the pill. Arrows speed up and focus the bar.
  function seekBy(dir, fixed) {
    if (!started && seekLanding == null) return;
    if (seekTarget == null && seekLanding == null) pauseTouched = false;
    const now = Date.now();
    seekCount = now - lastSeekAt < 700 ? seekCount + 1 : 0;
    lastSeekAt = now;
    const step = fixed || (seekCount < 3 ? 10000 : seekCount < 8 ? 30000 : seekCount < 16 ? 60000 : 180000);
    const from = seekTarget != null ? seekTarget : seekLanding != null ? seekLanding :
      committed != null && position < committed ? committed : position;
    seekTarget = Math.max(0, Math.min(duration - 3000, from + dir * step));
    toggleClass(el, 'seeking', true);
    setText(seekLabel, clock(seekTarget));
    renderProgress(seekTarget);
    showOsd(true);
    if (!fixed) setZone('bar');
    clearTimeout(seekTimer);
    seekTimer = setTimeout(commitSeek, SEEK_COMMIT_MS);
  }

  async function commitSeek() {
    clearTimeout(seekTimer);
    if (seekTarget == null) return;
    // One seek at a time: a newer target waits for the one in flight to land.
    if (seekLanding != null) { seekTimer = setTimeout(commitSeek, SEEK_COMMIT_MS); return; }
    const target = seekTarget;
    seekTarget = null;
    seekLanding = target;
    committed = target;
    toggleClass(el, 'seeking', false);
    showOsd();
    position = target;
    try {
      // A dropped connection may never answer a seek, so that reopens instead.
      if (mode === 'direct' && !stale) {
        toggleClass(spinner, 'on', true);
        syncImages(target);
        await player.seek(target);
        toggleClass(spinner, 'on', false);
        seekLanding = null;
        // A seek resumes playback, unless pause was pressed while it was pending.
        if (paused && !pauseTouched) togglePause();
      } else {
        await open(target, { stayPaused: paused && pauseTouched });
        seekLanding = null;
      }
    } catch (e) {
      seekLanding = null;
      warn('seek failed, reopening', e.message);
      stale = true;
      open(target, { stayPaused: paused && pauseTouched }).catch(err => failed(err.message));
    }
  }

  function cancelSeek() {
    clearTimeout(seekTimer);
    seekTarget = null;
    toggleClass(el, 'seeking', false);
    renderProgress(position);
    showOsd();
  }

  // --- Skip intro / credits ---------------------------------------------

  function updateSkip(ms) {
    // Hide a second early so the button doesn't flash up right as the marker ends.
    const m = markers.find(x => !x.dismissed && ms >= x.startTimeOffset && ms < x.endTimeOffset - 1000) || null;
    if (m === skipFor) return;
    // The card outlasts the file's final credits, but not credits a post-credits scene follows,
    // and never a position before the credits (a seek can land there with the card up).
    if (upnextMode === 'credits' && !(creditsMarker.final && ms >= creditsMarker.startTimeOffset)) hideUpNext();
    skipFor = m;
    // An episode's credits get the up-next card instead, once the next episode is known.
    const episodeCredits = !!m && m.type === 'credits' && item.type === 'episode';
    toggleClass(skipBtn, 'hidden', !m || episodeCredits);
    if (!m) return;
    if (m.type === 'intro') { setSkip('Skip intro'); return; }
    if (!episodeCredits) { setSkip('Mark watched'); return; }
    lookupNext().then(ep => {
      if (skipFor !== m || ending || !alive) return;
      // Not while the viewer is seeking, paused, away, or in the controls or track panel; the
      // next timeupdate decides again.
      const busy = seekTarget != null || paused || document.hidden ||
        el.classList.contains('osd-on') || menu.isOpen;
      if (busy) { skipFor = null; return; }
      if (ep) { nextItem = ep; showUpNext('credits'); return; }
      setSkip('Mark watched');
      toggleClass(skipBtn, 'hidden', false);
    });
  }

  function skip() {
    const m = skipFor;
    m.dismissed = true;
    updateSkip(position);
    if (m.type === 'credits') { doneAndNext(); return; }
    seekTarget = Math.min(m.endTimeOffset, duration - 3000);
    commitSeek();
  }

  async function doneAndNext() {
    ending = true;
    started = false;
    clearTimeout(seekTimer);
    seekTarget = null;
    player.close();
    images.stop();
    position = duration;
    stopTimeline();
    session.server.scrobble(item.ratingKey).catch(e => warn('scrobble failed', e.message));
    toggleClass(spinner, 'on', true);
    const ep = await lookupNext();
    if (!alive) return;
    if (ep) router.replace(PlayerScreen(ep, { offset: 0 }));
    else exit();
  }

  // --- Audio / subtitle picker ------------------------------------------

  function openPanel() {
    const audios = streamsOf(part, 2);
    const texts = streamsOf(part, 3);
    const audio = audios.map(s => ({ label: s.displayTitle || s.language || 'Track', current: s === audioStream, run: () => choose(0, s) }));
    const subtitles = [{ label: 'Off', current: !subStream, run: () => choose(1, null) }]
      .concat(texts.map(s => ({ label: subtitleLabel(s), current: s === subStream, run: () => choose(1, s) })));
    menu.open({
      title: 'Audio and subtitles',
      sub: item.type === 'episode' ? episodeCode(item) + '  ·  ' + item.title : item.title,
      items: (audio.length ? [{ heading: 'Audio' }].concat(audio) : []).concat([{ heading: 'Subtitles' }], subtitles),
    });
    toggleClass(el, 'menu-on', true);
    hideOsd();
  }

  async function choose(col, stream) {
    const server = session.server;
    if (col === 0) audioStream = stream;
    else {
      // A retrying download would read the new stored selection and report its own stream refused.
      if (stream !== subStream) images.stop();
      subStream = stream;
      noticed = null;
      rememberSubtitle(stream);
    }
    // PMS converts the streams stored on the part, so a reopen must wait for the write.
    await server.selectStreams(part.id, {
      audioStreamID: audioStream ? audioStream.id : undefined,
      subtitleStreamID: subStream ? subStream.id : 0,
    });
    if (!alive) return;
    const wanted = decideMode();
    if (wanted === 'hls') preferTwin();
    const sub = subtitlePlan(subStream, media)[0] === 'none' ? null : subStream;
    const sameSession = !!carried && carried.audio === audioStream && carried.sub === sub;
    if (wanted === 'direct' && mode === 'direct') {
      applyTracks();
      syncSidecar();
      syncImages(position);
      noticeIfDropped();
    } else if (mode === 'hls' && wanted === 'hls' && sameSession) {
      syncSidecar();
      syncImages(position);
      noticeIfDropped();
    } else {
      mode = wanted;
      triedFallback = false;
      await open(position).catch(e => failed(e.message));
    }
  }

  // --- Ending -----------------------------------------------------------

  // dir: 1 = next, -1 = previous, crossing season boundaries.
  async function siblingEpisode(dir) {
    const server = session.server;
    const eps = await server.children(item.parentRatingKey);
    const i = eps.findIndex(e => e.ratingKey === item.ratingKey);
    if (i >= 0 && eps[i + dir]) return eps[i + dir];
    const seasons = (await server.children(item.grandparentRatingKey)).filter(s => s.type === 'season');
    const si = seasons.findIndex(s => s.ratingKey === item.parentRatingKey);
    const season = si >= 0 && seasons[si + dir];
    if (!season) return null;
    const list = await server.children(season.ratingKey);
    return (dir > 0 ? list[0] : list[list.length - 1]) || null;
  }

  // Shared by the credits button and the end-of-file up-next card. Failures aren't cached.
  function lookupNext() {
    if (item.type !== 'episode') return Promise.resolve(null);
    if (!nextLookup) nextLookup = siblingEpisode(1).catch(e => { nextLookup = null; warn('next episode lookup failed', e.message); return null; });
    return nextLookup;
  }

  async function jumpEpisode(dir) {
    if (item.type !== 'episode' || switching) return;
    switching = true;
    toggleClass(spinner, 'on', true);
    let ep = null;
    try { ep = dir > 0 ? await lookupNext() : await siblingEpisode(dir); } catch (e) { warn('episode lookup failed', e.message); }
    switching = false;
    if (!alive) return;
    if (!ep) {
      toggleClass(spinner, 'on', !started);
      flashHint(dir > 0 ? 'No next episode' : 'No previous episode');
      return;
    }
    router.replace(PlayerScreen(ep, { offset: 0 }));
  }

  async function finished() {
    if (ending) return; // Play now already reported stopped and is opening the next episode
    ending = true;
    started = false;
    // A seek still waiting to commit would reopen the closed player and end it twice.
    clearTimeout(seekTimer);
    seekTarget = null;
    position = duration;
    stopTimeline();
    player.close();
    images.stop();
    hideOsd();
    if (item.type !== 'episode') { exit(); return; }
    // The credits card stays as it is, countdown and focus included; only Watch credits no longer applies.
    if (upnextMode === 'credits') {
      upnextMode = 'end';
      upnextButtons[1].lastChild.textContent = 'Close';
      toggleClass(el, 'ended', true);
      return;
    }
    nextItem = await lookupNext();
    if (!alive) return;
    if (!nextItem) { exit(); return; }
    showUpNext('end');
  }

  function showUpNext(mode) {
    stopCountdown();
    upnextMode = mode;
    hideOsd();
    if (menu.isOpen) menu.close();
    toggleClass(el, 'menu-on', false);
    upnext.innerHTML = '';
    const art = h('div', 'tile-frame upnext-art', upnext);
    loadImage(h('img', 'tile-img', art), session.server.image(nextItem.thumb || nextItem.art, UPNEXT_ART_W, UPNEXT_ART_H));
    h('div', 'upnext-title', upnext).textContent = (nextItem.index != null ? nextItem.index + '. ' : '') + nextItem.title;
    h('div', 'upnext-meta', upnext).textContent = [episodeCode(nextItem), runtime(nextItem.duration)].filter(Boolean).join('  ·  ');
    const actions = h('div', 'upnext-actions', upnext);
    upnextButtons = [button(actions, icons.play, 'Play now'), button(actions, '', mode === 'credits' ? 'Watch credits' : 'Close')];
    upnextLabel = upnextButtons[0].lastChild;
    upnextIndex = 0;
    renderUpnextFocus();
    toggleClass(el, 'ended', mode === 'end');
    toggleClass(el, 'upnext-on', true);
    upnext.classList.remove('hidden');
    // Credits that a scene follows get no countdown, or autoplay would skip the scene.
    const countdown = autoplayNext() && (mode === 'end' || creditsMarker.final);
    if (!countdown) return;
    let left = upnextSeconds();
    setText(upnextLabel, 'Play in ' + left + 's');
    // What is left of it, a layer in the Play button that shrinks on the compositor.
    upnextCd = h('i', 'upnext-cd');
    upnextCd.style.animationDuration = left + 's';
    upnextButtons[0].insertBefore(upnextCd, upnextButtons[0].firstChild);
    upnextTimer = setInterval(() => {
      left--;
      if (left <= 0) playNext();
      else setText(upnextLabel, 'Play in ' + left + 's');
    }, 1000);
  }

  function renderUpnextFocus() {
    upnextButtons.forEach((b, i) => toggleClass(b, 'focus', i === upnextIndex));
  }

  function stopCountdown() {
    if (!upnextTimer) return;
    clearInterval(upnextTimer);
    upnextTimer = 0;
    setText(upnextLabel, 'Play now');
    if (upnextCd) upnextCd.remove();
    upnextCd = null;
  }

  function hideUpNext() {
    stopCountdown();
    upnextMode = null;
    upnext.classList.add('hidden');
    toggleClass(el, 'upnext-on', false);
  }

  // For the rest of this file: seeking back into the credits doesn't bring the card back.
  function watchCredits() {
    creditsMarker.dismissed = true;
    hideUpNext();
    updateSkip(position);
  }

  // An arrow means the viewer has taken over, so the countdown stops.
  function upnextKey(action) {
    const credits = upnextMode === 'credits';
    switch (action) {
      case 'left': case 'right':
        stopCountdown();
        upnextIndex = action === 'left' ? 0 : 1;
        renderUpnextFocus();
        return true;
      case 'up': stopCountdown(); if (credits) showOsd(); return true;
      case 'down': stopCountdown(); return true;
      case 'rw': case 'ff': if (credits) seekBy(action === 'ff' ? 1 : -1); return true;
      case 'enter':
        if (upnextIndex === 0) playNext();
        else if (credits) watchCredits();
        else exit();
        return true;
      case 'play': playNext(); return true;
      // Over the credits, play/pause still pauses; togglePause opens the OSD, which hides the card.
      case 'playpause': if (credits) togglePause(); else playNext(); return true;
      case 'pause': if (credits) togglePause(); return true;
      case 'info': if (credits) showOsd(); return true;
      case 'back': if (credits) watchCredits(); else exit(); return true;
      case 'stop': exit(); return true;
    }
    return true;
  }

  function playNext() {
    clearInterval(upnextTimer);
    upnextTimer = 0;
    if (!alive) return;
    if (upnextMode === 'credits') {
      hideUpNext();
      doneAndNext();
    } else {
      router.replace(PlayerScreen(nextItem, { offset: 0 }));
    }
  }

  function exit() {
    router.back();
  }

  function teardown() {
    if (!alive) return;
    alive = false;
    stopTimeline();
    [seekTimer, osdTimer, subTimer].forEach(clearTimeout);
    clearInterval(upnextTimer);
    clearInterval(cueTimer);
    images.stop();
    player.destroy();
    if (mode === 'hls') session.server.stopTranscode(playSession);
    document.documentElement.classList.remove('playing');
    setScreenSaver(true);
    document.removeEventListener('visibilitychange', onVisibility);
  }

  function onVisibility() {
    if (document.hidden) {
      // Autoplay must not open the next episode while another app is in front.
      stopCountdown();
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
      if (!started) start();
    },
    onKey(action) {
      if (!upnext.classList.contains('hidden')) return upnextKey(action);
      if (ending) {
        if (action === 'back' || action === 'stop') exit();
        return true;
      }
      if (menu.isOpen) {
        menu.onKey(action);
        toggleClass(el, 'menu-on', menu.isOpen);
        // Back returns to the button that opened it.
        if (!menu.isOpen && action === 'back') showOsd(false, 'buttons');
        return true;
      }
      if (zone === 'buttons' && el.classList.contains('osd-on')) {
        switch (action) {
          case 'left': case 'right':
            btnIndex = Math.max(0, Math.min(buttons.length - 1, btnIndex + (action === 'left' ? -1 : 1)));
            renderFocus();
            showOsd();
            return true;
          case 'back':
            if (seekTarget != null) { cancelSeek(); return true; }
            setZone('bar');
            showOsd();
            return true;
          case 'up': setZone('bar'); showOsd(); return true;
          case 'down': showOsd(); return true;
          case 'enter': buttons[btnIndex].run(); return true;
        }
      }
      if (skipFor && seekTarget == null && !skipBtn.classList.contains('hidden')) {
        if (action === 'enter') { skip(); return true; }
        if (action === 'back' && !el.classList.contains('osd-on')) {
          skipFor.dismissed = true;
          updateSkip(position);
          return true;
        }
      }
      switch (action) {
        case 'pageup': jumpEpisode(1); return true;
        case 'pagedown': jumpEpisode(-1); return true;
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
        case 'up':
          if (el.classList.contains('osd-on') && !paused && seekTarget == null) hideOsd();
          else showOsd();
          return true;
        case 'info': showOsd(); return true;
        case 'down':
          // The controls open on play/pause.
          if (!el.classList.contains('osd-on')) btnIndex = PLAY;
          showOsd(false, 'buttons');
          setZone('buttons');
          return true;
        case 'stop': exit(); return true;
        case 'back':
          if (seekTarget != null) { cancelSeek(); return true; }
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
