// localStorage wrapper. Tizen keeps it across app restarts; it can throw when full.
const PREFIX = 'ss.';
const memory = Object.create(null);

export function get(key, fallback) {
  if (key in memory) return memory[key] === undefined ? fallback : memory[key];
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch (e) {
    return fallback;
  }
}

export function set(key, value) {
  try {
    if (value === undefined) localStorage.removeItem(PREFIX + key);
    else localStorage.setItem(PREFIX + key, JSON.stringify(value));
    delete memory[key];
  } catch (e) { memory[key] = value; }
}
