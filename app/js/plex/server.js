// Plex Media Server API, scoped to the features this client uses.
import { request, withQuery, identity } from './client.js';

const SUPPORTED_HUB_TYPES = { movie: 1, show: 1, episode: 1, season: 1, mixed: 1, clip: 1 };

export class Server {
  constructor({ uri, token, name, id }) {
    this.uri = uri;
    this.token = token;
    this.name = name;
    this.id = id;
    this.cache = new Map();
  }

  async get(path, params, { maxAge = 0 } = {}) {
    const key = withQuery(path, params);
    if (maxAge) {
      const hit = this.cache.get(key);
      if (hit && Date.now() - hit.t < maxAge) return hit.data;
    }
    const json = await request(this.uri + path, { token: this.token, params });
    const data = json.MediaContainer || json;
    if (maxAge) this.cache.set(key, { t: Date.now(), data });
    return data;
  }

  // PMS takes write parameters in the query string.
  put(path, params) {
    return request(this.uri + path, { method: 'PUT', token: this.token, params });
  }

  invalidate() {
    this.cache.clear();
  }

  // Posters/backdrops resized (and optionally blurred) by the server, so the TV
  // only ever downloads and decodes pixels it actually shows.
  image(path, width, height, { blur = 0, quality = 85, format = 'jpeg' } = {}) {
    if (!path) return '';
    return withQuery(this.uri + '/photo/:/transcode', {
      width, height, minSize: 1, upscale: 1, blur: blur || undefined,
      quality, format, url: path, 'X-Plex-Token': this.token,
    });
  }

  url(path, params) {
    return withQuery(this.uri + path, Object.assign({ 'X-Plex-Token': this.token }, params));
  }

  async sections() {
    const mc = await this.get('/library/sections', null, { maxAge: 300000 });
    return (mc.Directory || []).filter(d => d.type === 'movie' || d.type === 'show');
  }

  async hubs() {
    const mc = await this.get('/hubs', { count: 24, includeExternalMedia: 0 });
    return (mc.Hub || []).filter(h => h.size > 0 && SUPPORTED_HUB_TYPES[h.type] && h.Metadata);
  }

  async sectionHubs(sectionId) {
    const mc = await this.get('/hubs/sections/' + sectionId, { count: 24 });
    return (mc.Hub || []).filter(h => h.size > 0 && SUPPORTED_HUB_TYPES[h.type] && h.Metadata);
  }

  // params: sort, type and any filter /all takes (genre, unwatched, year, contentRating).
  async items(sectionId, start, size, params) {
    const mc = await this.get('/library/sections/' + sectionId + '/all', Object.assign({
      sort: 'titleSort',
      excludeFields: 'summary,tagline',
    }, params, {
      'X-Plex-Container-Start': start,
      'X-Plex-Container-Size': size,
    }));
    return { total: mc.totalSize != null ? mc.totalSize : mc.size, items: mc.Metadata || [] };
  }

  async metadata(ratingKey) {
    const mc = await this.get('/library/metadata/' + ratingKey, { includeOnDeck: 1, includeExtras: 0, includeMarkers: 1 });
    const item = (mc.Metadata || [])[0];
    // PMS nests OnDeck inside the show, holding one Metadata object rather than a list.
    const deck = item && item.OnDeck && item.OnDeck.Metadata;
    if (deck) item.onDeck = Array.isArray(deck) ? deck[0] : deck;
    return item;
  }

  async children(ratingKey) {
    const mc = await this.get('/library/metadata/' + ratingKey + '/children', { excludeAllLeaves: 1 });
    return mc.Metadata || [];
  }

  async search(q) {
    const mc = await this.get('/hubs/search', { query: q, limit: 30, includeCollections: 0 });
    return (mc.Hub || []).filter(h => h.size > 0 && SUPPORTED_HUB_TYPES[h.type] && h.Metadata);
  }

  // The answer carries terminationCode and terminationText once PMS has ended the session.
  timeline(params) {
    return request(this.uri + '/:/timeline', { token: this.token, params, timeout: 8000 })
      .then(json => json.MediaContainer || {}, () => ({}));
  }

  scrobble(ratingKey) {
    return request(this.uri + '/:/scrobble', {
      token: this.token, params: { identifier: 'com.plexapp.plugins.library', key: ratingKey },
    });
  }

  unscrobble(ratingKey) {
    return request(this.uri + '/:/unscrobble', {
      token: this.token, params: { identifier: 'com.plexapp.plugins.library', key: ratingKey },
    });
  }

  // HLS URL for content the TV can't direct play. Video is passed through when
  // possible; only the audio (e.g. DTS) or container gets converted.
  // maxBitrate: a cap below the file's peak makes PMS re-encode the video to fit, which a
  // remux-only server refuses (4K remuxes peak well above 100 Mbps), so on the LAN keep it out of the way.
  // subtitles: 'none', 'burn' (re-encodes the video) or 'segmented' (WebVTT rendition, video copied).
  // PMS converts the audio and subtitle streams stored on the part (selectStreams).
  transcodeUrl(item, { session, offsetMs = 0, mediaIndex = 0, maxBitrate = 1000000, resolution = '3840x2160', subtitles = 'none' } = {}) {
    const extra = [
      // The generic profile already has an HLS target, so add-transcode-target is rejected
      // ("video transcode target already exists") and HEVC could never be remuxed. Append instead.
      'append-transcode-target-codec(type=videoProfile&context=streaming&protocol=hls&videoCodec=hevc)',
      'add-direct-play-profile(type=videoProfile&container=mp4,mkv&videoCodec=h264,hevc&audioCodec=aac,ac3,eac3)',
    ];
    // Without a WebVTT target PMS can't place the subtitle in its own segments.
    if (subtitles === 'segmented') extra.push('add-transcode-target(type=subtitleProfile&context=streaming&protocol=hls&container=webvtt&subtitleCodec=webvtt)');
    return withQuery(this.uri + '/video/:/transcode/universal/start.m3u8', Object.assign({}, identity(), {
      path: '/library/metadata/' + item.ratingKey,
      mediaIndex, partIndex: 0,
      protocol: 'hls', fastSeek: 1,
      directPlay: 0, directStream: 1, directStreamAudio: 1,
      offset: Math.floor(offsetMs / 1000),
      videoQuality: 100, videoResolution: resolution, maxVideoBitrate: maxBitrate,
      subtitles, subtitleSize: 100,
      audioBoost: 100, location: 'lan', copyts: 1,
      session, 'X-Plex-Session-Identifier': session,
      'X-Plex-Client-Profile-Extra': extra.join('+'),
      'X-Plex-Token': this.token,
    }));
  }

  // The selected subtitle stream alone as Matroska, beside direct play or HLS. PMS wants a decision
  // for the same query first and a session id of its own. hasMDE=1 keeps audio the TV can't decode
  // from failing that decision; replace=true because the generic profile has an http target already.
  subtitleUrl(item, { session, offsetMs = 0 }) {
    return withQuery(this.uri + '/subtitles/:/transcode/universal/start', Object.assign({}, identity(), {
      path: '/library/metadata/' + item.ratingKey,
      mediaIndex: 0, partIndex: 0,
      protocol: 'http', directPlay: 1, hasMDE: 1,
      subtitles: 'sidecar', copyts: 1,
      offset: Math.floor(offsetMs / 1000),
      session, 'X-Plex-Session-Identifier': session,
      'X-Plex-Client-Profile-Extra': 'add-transcode-target(type=subtitleProfile&context=streaming&protocol=http&container=mkv&subtitleCodec=pgs&replace=true)',
      'X-Plex-Token': this.token,
    }));
  }

  // Selected audio/subtitle streams are stored per part on the server.
  selectStreams(partId, { audioStreamID, subtitleStreamID }) {
    return this.put('/library/parts/' + partId, { audioStreamID, subtitleStreamID, allParts: 1 }).catch(() => {});
  }

  // Where a copied HLS stream really starts, in ms: PMS cuts on the keyframe before the requested
  // offset. null until the transcoder sets it, undefined if the read failed (e.g. a non-owner token).
  realStartMs(session) {
    return request(this.uri + '/transcode/sessions/' + session, { token: this.token, timeout: 2000 }).then(json => {
      const t = ((json.MediaContainer || {}).TranscodeSession || [])[0];
      return t && t.minOffsetAvailable != null ? Math.round(t.minOffsetAvailable * 1000) : null;
    }, () => undefined);
  }

  stopTranscode(session) {
    return request(this.uri + '/video/:/transcode/universal/stop', {
      token: this.token, params: { session }, timeout: 5000,
    }).catch(() => {});
  }

  // Rejects with a 404 once PMS has ended the session.
  pingTranscode(session) {
    return request(this.uri + '/video/:/transcode/universal/ping', {
      token: this.token, params: { session }, timeout: 5000, raw: true,
    });
  }
}
