// Shared request plumbing for plex.tv and Plex Media Server.
import { VERSION } from '../config.js';
import { deviceInfo } from '../platform/tizen.js';
import * as store from '../util/store.js';
import { uuid } from '../util/format.js';

export const PRODUCT = 'SamSUCKS';

let clientId = store.get('clientId');
if (!clientId) {
  clientId = uuid();
  store.set('clientId', clientId);
}
export { clientId };

const device = deviceInfo();

// Identity params, also needed as query params on URLs we hand to AVPlay
// (which can't send headers).
export function identity() {
  return {
    'X-Plex-Product': PRODUCT,
    'X-Plex-Version': VERSION,
    'X-Plex-Client-Identifier': clientId,
    'X-Plex-Platform': device.platform,
    'X-Plex-Platform-Version': device.version,
    'X-Plex-Device': device.model,
    'X-Plex-Device-Name': device.name,
    'X-Plex-Model': device.model,
  };
}

export function query(params) {
  const parts = [];
  for (const k in params) {
    const v = params[k];
    if (v === undefined || v === null || v === '') continue;
    parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
  }
  return parts.join('&');
}

export function withQuery(url, params) {
  const q = query(params);
  if (!q) return url;
  return url + (url.indexOf('?') === -1 ? '?' : '&') + q;
}

export class HttpError extends Error {
  constructor(status, url) {
    super('HTTP ' + status + ' from ' + url.split('?')[0].replace(/^https?:\/\/[^/]+/, ''));
    this.status = status;
  }
}

// XHR supplies a native timeout even on Chromium 63, where fetch cannot abort.
export function request(url, { method = 'GET', token, params, timeout = 15000, body, text = false } = {}) {
  const full = withQuery(url, params);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, full, true);
    xhr.timeout = timeout;
    const headers = Object.assign({ Accept: text ? '*/*' : 'application/json' }, identity());
    if (token) headers['X-Plex-Token'] = token;
    Object.keys(headers).forEach(key => xhr.setRequestHeader(key, headers[key]));
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new HttpError(xhr.status, url));
        return;
      }
      try { resolve(text ? xhr.responseText : xhr.responseText ? JSON.parse(xhr.responseText) : {}); }
      catch (e) { reject(new Error('Invalid Plex response')); }
    };
    xhr.onerror = () => reject(new Error('Could not reach Plex'));
    xhr.ontimeout = () => reject(new Error('Plex request timed out'));
    xhr.onabort = () => reject(new Error('Plex request was cancelled'));
    xhr.send(body == null ? null : body);
  });
}
