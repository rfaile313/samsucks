// Home: hero for the focused item, the nav, and Plex's home hubs as rows.
// The last hub payload is cached per server and user so a cold start paints instantly.
import { h, setText, setTransform, toggleClass, show } from '../util/dom.js';
import { Row } from '../ui/row.js';
import { useAmbience, HeroArt } from '../ui/backdrop.js';
import { TopNav } from '../ui/topnav.js';
import { Menu } from '../ui/menu.js';
import { openItemMenu, removeFromContinueWatching } from '../ui/itemmenu.js';
import { toast } from '../ui/toast.js';
import { session } from '../session.js';
import { duration, progress, episodeCode, timeLeft } from '../util/format.js';
import { isFast } from '../input.js';
import * as store from '../util/store.js';
import { openItem, playItem, openHub } from '../nav.js';
import { error, log } from '../util/log.js';

// The active row's top. Its pitch keeps the next row's heading below the fold.
const ROWS_TOP = 616;
// Format badges need the full metadata, fetched once focus has settled on a title.
const BADGES_DELAY = 400;
// /hubs keeps listing a removed title for about 5 s after the remove succeeds.
const REMOVED_HIDE_MS = 30000;
// Only this hub's items can be taken out of it; On Deck has no such action.
const isContinue = hubId => /continue/i.test(hubId);

function slimHub(hub) {
  // Keep the cache small: only fields the home screen renders.
  const keep = ['ratingKey', 'key', 'type', 'title', 'grandparentTitle', 'parentTitle', 'year', 'thumb', 'art',
    'grandparentThumb', 'grandparentArt', 'parentThumb', 'index', 'parentIndex', 'duration', 'viewOffset',
    'viewCount', 'leafCount', 'viewedLeafCount', 'childCount', 'contentRating', 'audienceRating', 'summary',
    'originallyAvailableAt', 'UltraBlurColors', 'grandparentRatingKey', 'parentRatingKey', 'Image', 'Genre'];
  return {
    hubIdentifier: hub.hubIdentifier, title: hub.title, type: hub.type,
    key: hub.key, more: hub.more, size: hub.size, totalSize: hub.totalSize,
    Metadata: hub.Metadata.map(m => {
      const o = {};
      for (const k of keep) if (m[k] !== undefined) o[k] = m[k];
      if (o.Genre) o.Genre = o.Genre.slice(0, 2).map(g => ({ tag: g.tag }));
      return o;
    }),
  };
}

// A hub with more titles than its row shows ends in a See all tile, which opens the whole hub.
// Its key is one no Plex item has, so a refresh keeps focus on it.
function rowItems(hub) {
  if (!hub.more && !(hub.totalSize > hub.size)) return hub.Metadata;
  return hub.Metadata.concat({ seeAll: true, ratingKey: 'see-all', title: 'See all', hub });
}

// Continue Watching without the titles in `keys`; left empty, it goes too.
function without(hubs, keys) {
  return hubs.map(hb => (isContinue(hb.hubIdentifier)
    ? Object.assign({}, hb, { Metadata: hb.Metadata.filter(m => !keys.has(m.ratingKey)) })
    : hb)).filter(hb => hb.Metadata.length);
}

// See all has no hero of its own: the hero keeps the row's last title.
function heroOf(row) {
  const it = row.current();
  return it && it.seeAll ? row.items[row.index - 1] : it;
}

export function heroArtPath(item) {
  if (item.type === 'episode' || item.type === 'season') return item.grandparentArt || item.art;
  return item.art;
}

export function clearLogo(item) {
  const img = (item.Image || []).find(i => i.type === 'clearLogo');
  return img ? img.url : '';
}

// Year, rating, runtime (seasons for a show), and up to `genres` genres where the item has them.
export function facts(item, genres = 2) {
  const year = item.type === 'episode' ? (item.originallyAvailableAt || '').slice(0, 4) : item.year;
  const length = item.type === 'show' && item.childCount
    ? item.childCount + (item.childCount === 1 ? ' season' : ' seasons')
    : duration(item.duration);
  const kinds = (item.Genre || []).slice(0, genres).map(g => g.tag).join(', ');
  return [year, item.contentRating, length, kinds].filter(Boolean);
}

// Resolution, then Dolby Vision or HDR, then Atmos, from the first media's streams.
export function badges(full) {
  const m = ((full && full.Media) || [])[0];
  if (!m) return [];
  const streams = (m.Part && m.Part[0] && m.Part[0].Stream) || [];
  const video = streams.find(s => s.streamType === 1) || {};
  const out = [];
  if (m.videoResolution === '4k') out.push('4K');
  if (video.DOVIPresent) out.push('DOLBY VISION');
  else if (video.colorTrc === 'smpte2084' || video.colorTrc === 'arib-std-b67') out.push('HDR');
  if (/atmos/i.test(m.audioProfile || '') || streams.some(s => s.streamType === 2 && /atmos/i.test(s.displayTitle || ''))) out.push('ATMOS');
  return out;
}

const userKey = () => (session.user && session.user.uuid) || '';

export function HomeScreen() {
  const el = h('div', 'screen home');
  const ambience = useAmbience();
  const hero = new HeroArt(el, 'hero-art home-art hero-dissolve');
  h('div', 'top-veil', el);

  const topnav = new TopNav(el, 'home');

  const info = h('div', 'hero-info', el);
  const logoBox = h('div', 'hero-logo-box', info);
  const heroLogo = h('img', 'hero-logo', logoBox);
  const heroTitle = h('h1', 'hero-title', logoBox);
  const heroMeta = h('div', 'hero-meta', info);
  // A fixed set of nodes, filled in place: a focus change creates nothing.
  const metaFacts = [];
  const metaDots = [];
  for (let i = 0; i < 4; i++) {
    if (i) metaDots.push(h('i', 'hero-dot', heroMeta));
    metaFacts.push(h('span', '', heroMeta));
  }
  const metaBadges = [0, 1, 2].map(() => h('span', 'badge', heroMeta));
  const heroEp = h('div', 'hero-ep', info);
  const epTitle = h('span', 'hero-ep-title', heroEp);
  const epCode = h('span', 'hero-ep-code', heroEp);
  const epTrack = h('i', 'hero-ep-track', heroEp);
  const epFill = h('b', '', epTrack);
  const epLeft = h('span', 'hero-ep-left', heroEp);
  const heroSummary = h('p', 'hero-summary', info);
  show(heroEp, false);
  // Hidden until a hero lands: empty, its pooled dots and badge outlines would show.
  show(info, false);

  const rowsClip = h('div', 'home-rows', el);
  rowsClip.style.top = ROWS_TOP + 'px';
  const track = h('div', 'rows-track', rowsClip);
  const skeleton = h('div', 'home-skeleton', el);
  // A message and a hint in place of the rows; when Home failed to load, Try again under them.
  const empty = h('div', 'home-empty', el);
  const emptyMsg = h('div', 'home-empty-msg', empty);
  const emptyHint = h('div', 'home-empty-hint', empty);
  const retry = h('div', 'btn', empty);
  retry.textContent = 'Try again';
  show(empty, false);
  const menu = new Menu(el);

  let rows = [];
  let offsets = [];
  let rowIndex = 0;
  let zone = 'rows';
  let failed = false;  // Home failed to load and shows Try again
  let parked = false;  // an empty Home moved focus to the nav, and the user hasn't moved since
  let loading = false; // the newest load hasn't answered yet
  let loadedAt = 0;
  let heroTimer = 0;
  let artTimer = 0;
  let badgeTimer = 0;
  let heroItem = null;
  let reportedPaint = false;
  let loads = 0;
  let alive = true;
  // The ambience is shared: a reload landing under another screen must not tint it.
  let visible = true;
  const fulls = new Map();
  // The last hubs Plex sent, and Continue Watching titles kept out of the rows: removals Plex
  // hasn't answered, and answered ones (`removed`, by time) that /hubs may still list.
  let lastHubs = [];
  const removing = new Set();
  const removed = new Map();

  function setZone(z) {
    zone = z;
    topnav.setActive(z === 'nav');
    toggleClass(retry, 'focus', failed && z === 'rows');
  }

  // '' hides it. retryable: Home failed to load, and OK loads it again.
  function setEmpty(msg, hint, retryable) {
    setText(emptyMsg, msg);
    setText(emptyHint, hint);
    show(empty, !!msg);
    if (msg) clearHero();
    failed = !!retryable;
    show(retry, failed);
    // Nothing to focus below, so the nav is the way out until rows or Try again come back.
    let z = zone;
    if (msg && !failed && z === 'rows') { z = 'nav'; parked = true; }
    else if (parked && (!msg || failed)) { z = 'rows'; parked = false; }
    if (z !== zone) setZone(z);
    else toggleClass(retry, 'focus', failed && zone === 'rows');
  }

  // Art, tint and title off, with anything still on its way to them.
  function clearHero() {
    clearTimeout(heroTimer);
    clearTimeout(artTimer);
    clearTimeout(badgeTimer);
    heroItem = null;
    show(info, false);
    hero.set('');
    if (visible) ambience.set(null);
    else ambience.remember(null);
  }

  function setMeta(item, extra) {
    const f = facts(item);
    const b = extra || [];
    metaFacts.forEach((el, i) => { show(el, i < f.length); setText(el, f[i]); });
    metaDots.forEach((el, i) => show(el, i + 1 < f.length));
    metaBadges.forEach((el, i) => { show(el, i < b.length); setText(el, b[i]); });
  }

  function showBadges(item) {
    clearTimeout(badgeTimer);
    const key = item.ratingKey;
    if (fulls.has(key)) { setMeta(item, fulls.get(key)); return; }
    const server = session.server;
    // Not through the server's cache: it never evicts, and `fulls` already keeps just the badges.
    badgeTimer = setTimeout(() => {
      if (fulls.has(key)) { if (alive && heroItem === item) setMeta(item, fulls.get(key)); return; }
      server.get('/library/metadata/' + key).then(mc => {
        const b = badges((mc.Metadata || [])[0]);
        fulls.set(key, b);
        if (alive && heroItem === item && b.length) setMeta(item, b);
      }, e => error('hero badges failed', e));
    }, BADGES_DELAY);
  }

  function showHero(item) {
    if (!item || !visible) return;
    heroItem = item;
    show(info, true);
    const server = session.server;
    const logoPath = clearLogo(item);
    show(heroLogo, !!logoPath);
    show(heroTitle, !logoPath);
    if (logoPath) heroLogo.src = server.image(logoPath, 600, 196, { format: 'png' });
    else setText(heroTitle, item.type === 'episode' ? item.grandparentTitle : item.title);

    setMeta(item, fulls.get(item.ratingKey));
    const p = progress(item);
    const episode = item.type === 'episode';
    show(heroEp, episode || p > 0);
    show(epTitle, episode);
    show(epCode, episode);
    if (episode) { setText(epTitle, item.title); setText(epCode, episodeCode(item)); }
    show(epTrack, p > 0);
    show(epLeft, p > 0);
    if (p > 0) { setTransform(epFill, 'scaleX(' + p.toFixed(3) + ')'); setText(epLeft, timeLeft(item)); }
    setText(heroSummary, item.summary || '');

    ambience.set(item.UltraBlurColors);
    clearTimeout(artTimer);
    // Only once focus rests: swapping full-size art at browsing speed cost Home a frame step on the TV.
    artTimer = setTimeout(() => hero.set(server.image(heroArtPath(item), 1920, 1080)), isFast() ? 350 : 300);
    showBadges(item);
  }

  function onFocusItem(item) {
    clearTimeout(heroTimer);
    clearTimeout(badgeTimer);
    // While a key is held, skip the text repaint until the user settles.
    if (isFast()) heroTimer = setTimeout(() => showHero(item), 160);
    else showHero(item);
  }

  function layoutRows() {
    offsets = [];
    let y = 0;
    rows.forEach(r => {
      offsets.push(y);
      setTransform(r.el, 'translateY(' + y + 'px)');
      y += r.height;
    });
  }

  // instant: the rows moved under focus without a key press, as a row came or went above it.
  // The rows themselves jump, so the track jumps with them and the focused row stays put.
  function renderRows(instant) {
    rows.forEach((r, i) => {
      r.setActive(zone === 'rows' && i === rowIndex);
      toggleClass(r.el, 'current', i === rowIndex);
      toggleClass(r.el, 'above', i < rowIndex);
    });
    const tf = 'translateY(' + (-(offsets[rowIndex] || 0)) + 'px)';
    const jump = instant && track.style.transform && track.style.transform !== tf;
    if (jump) toggleClass(track, 'now', true);
    setTransform(track, tf);
    if (jump) {
      track.getBoundingClientRect();
      toggleClass(track, 'now', false);
    }
  }

  function makeRow(hb) {
    const wide = /continue|ondeck/i.test(hb.hubIdentifier);
    const row = new Row({
      title: hb.title, kind: wide ? 'wide' : 'poster', caption: wide, items: rowItems(hb),
      onFocus: (it, r) => onFocusItem(heroOf(r)),
      onSelect: it => (it.seeAll ? openHub(it.hub) : openItem(it)),
    });
    row.hubId = hb.hubIdentifier;
    row.metadata = hb.Metadata;
    return row;
  }

  // Rows are kept by hub, so focus stays on the same hub and title when rows come or go.
  // keepKey moves focus in the current row to that title instead.
  function setHubs(raw, keepKey) {
    lastHubs = raw;
    const hubs = removing.size ? without(raw, removing) : raw;
    const cur = rows[rowIndex];
    const focusedKey = keepKey || (cur && cur.current() && cur.current().ratingKey);
    // Each old row is reused at most once, so a hub id Plex sends twice can't orphan one.
    const spare = rows.slice();
    rows = hubs.map(hb => {
      const k = spare.findIndex(r => r.hubId === hb.hubIdentifier);
      if (k < 0) return makeRow(hb);
      const row = spare.splice(k, 1)[0];
      // Untouched hubs keep their rows as they are: a remove refills only Continue Watching.
      if (row.metadata !== hb.Metadata) {
        row.metadata = hb.Metadata;
        row.setTitle(hb.title);
        row.setItems(rowItems(hb), row === cur ? focusedKey : null);
      }
      return row;
    });
    spare.forEach(r => track.removeChild(r.el));
    // Later rows paint over earlier ones, so a row's lift shadow stays under the row below.
    if (rows.some((r, i) => track.children[i] !== r.el)) rows.forEach(r => track.appendChild(r.el));
    const kept = rows.indexOf(cur);
    // A row that left hands its place to the one below; past the last row, focus goes up one.
    rowIndex = kept >= 0 ? kept : Math.min(rowIndex, Math.max(0, rows.length - 1));
    show(skeleton, false);
    // Before the render: it can hand focus back to the rows.
    if (rows.length) setEmpty('');
    else setEmpty('Nothing here yet', 'Add some media to your Plex server.');
    layoutRows();
    renderRows(true);
    // A hero still waiting on a held key would land on a title from before this refresh.
    clearTimeout(heroTimer);
    const item = rows[rowIndex] && heroOf(rows[rowIndex]);
    if (item) showHero(item);
    if (!reportedPaint && rows.length) {
      reportedPaint = true;
      log('home rows ready at ' + Math.round(performance.now()) + 'ms after page start');
    }
  }

  // Out of its row at once, and out of any reload while Plex still lists it. Focus keeps its slot,
  // on the title that moves into it; at the end, the one before. A failure puts the title back.
  function removeContinue(item) {
    const key = item.ratingKey;
    const row = rows[rowIndex];
    const i = row && isContinue(row.hubId) ? row.items.findIndex(it => it.ratingKey === key) : -1;
    const next = i >= 0 ? row.items[i + 1] : null;
    const near = next && !next.seeAll ? next : i > 0 ? row.items[i - 1] : null;
    removing.add(key);
    setHubs(lastHubs, near && near.ratingKey);
    removeFromContinueWatching(item).then(() => {
      if (!alive) return;
      removed.set(key, Date.now());
      load();
    }, e => {
      error('remove from continue watching failed', e);
      if (!alive) return;
      toast('Couldn\'t remove that from Continue Watching.');
      removing.delete(key);
      setHubs(lastHubs);
      load();
    });
  }

  // Once Plex stops listing a removed title, or after a while, it may come back, e.g. watched again.
  function releaseRemoved(hubs) {
    const cw = hubs.find(hb => isContinue(hb.hubIdentifier));
    for (const [key, at] of removed) {
      const listed = !!cw && cw.Metadata.some(m => m.ratingKey === key);
      if (listed && Date.now() - at < REMOVED_HIDE_MS) continue;
      removed.delete(key);
      removing.delete(key);
    }
  }

  async function load() {
    const server = session.server;
    const user = userKey();
    const id = ++loads;
    loadedAt = Date.now();
    loading = true;
    // Only the newest load may paint, and only for the server and user it was made for.
    const stale = () => !alive || id !== loads || session.server !== server || userKey() !== user;
    try {
      const [sections, hubs] = await Promise.all([server.sections(), server.hubs()]);
      if (stale()) return;
      releaseRemoved(hubs);
      topnav.setSections(sections);
      setHubs(hubs);
      store.set('homeCache', { server: server.id, user, sections, hubs: without(hubs, removing).map(slimHub) });
    } catch (e) {
      if (stale()) return;
      error('home load failed', e);
      if (!rows.length) {
        show(skeleton, false);
        setEmpty('Couldn\'t load Home', 'Check that ' + server.name + ' is on, then try again.', true);
      }
    } finally {
      if (id === loads) loading = false;
    }
  }

  // Try again: the skeleton while it loads, as on first launch. A timed-out load takes 15s, so
  // OK does nothing until it answers.
  function retryLoad() {
    if (loading) return;
    setEmpty('');
    buildSkeleton();
    show(skeleton, true);
    load();
  }

  // First launch on this server and profile: the shapes of Home until the hubs arrive.
  function buildSkeleton() {
    if (skeleton.firstChild) return;
    const line = (parent, cls, w) => { h('div', 'skel ' + cls, parent).style.width = w + 'px'; };
    line(skeleton, 'skel-title', 420);
    line(skeleton, 'skel-meta', 360);
    line(skeleton, 'skel-sum1', 700);
    line(skeleton, 'skel-sum2', 540);
    line(skeleton, 'skel-head', 300);
    for (let i = 0; i < 4; i++) {
      const tile = h('div', 'skel-tile', skeleton);
      tile.style.left = (96 + i * 468) + 'px';
      line(tile, 'skel-frame', 432);
      line(tile, 'skel-cap', 220);
    }
  }

  const cached = store.get('homeCache');
  if (cached && session.server && cached.server === session.server.id && cached.user === userKey()) {
    show(skeleton, false);
    topnav.setSections(cached.sections || []);
    setHubs(cached.hubs || []);
  } else {
    buildSkeleton();
    topnav.setSections([]);
  }
  load();

  return {
    el,
    name: 'home',
    onShow() {
      visible = true;
      ambience.restore();
      const item = rows[rowIndex] && heroOf(rows[rowIndex]);
      if (item) showHero(item);
      topnav.render();
      // Coming back from playback: progress and Continue Watching changed.
      if (Date.now() - loadedAt > 5000) load();
    },
    onKey(action) {
      if (menu.isOpen) return menu.onKey(action);
      if (zone === 'nav') {
        if (topnav.onKey(action)) { parked = false; return true; }
        if (action === 'down' && (rows.length || failed)) { setZone('rows'); renderRows(); return true; }
        if (action === 'back') return false;
        return true;
      }
      const row = rows[rowIndex];
      if (!row) {
        if (action === 'up') { setZone('nav'); return true; }
        if (action === 'enter') { retryLoad(); return true; }
        return false;
      }
      switch (action) {
        case 'left': row.move(-1); return true;
        case 'right': row.move(1); return true;
        case 'up':
          if (rowIndex === 0) { setZone('nav'); renderRows(); return true; }
          rowIndex--; renderRows(); onFocusItem(heroOf(rows[rowIndex])); return true;
        case 'down':
          if (rowIndex < rows.length - 1) { rowIndex++; renderRows(); onFocusItem(heroOf(rows[rowIndex])); }
          return true;
        case 'enter': row.select(); return true;
        case 'hold': {
          const it = row.current();
          if (it && it.seeAll) row.select();
          else if (it) {
            openItemMenu(menu, it, {
              changed: () => load(),
              remove: isContinue(row.hubId) ? removeContinue : null,
            });
          }
          return true;
        }
        case 'play': case 'playpause': {
          const it = row.current();
          if (it && !it.seeAll) playItem(it);
          return true;
        }
        case 'back':
          // Back from deep in the rows returns to the top first.
          if (rowIndex > 0 || row.index > 0) {
            rowIndex = 0; rows.forEach(r => r.focusIndex(0)); renderRows(); onFocusItem(heroOf(rows[0]));
            return true;
          }
          return false;
      }
      return false;
    },
    onHide() {
      visible = false;
      clearTimeout(heroTimer);
      clearTimeout(artTimer);
      clearTimeout(badgeTimer);
    },
    destroy() {
      alive = false;
      clearTimeout(heroTimer);
      clearTimeout(artTimer);
      clearTimeout(badgeTimer);
    },
  };
}
