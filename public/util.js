export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const safeUrl = (u) => (typeof u === 'string' && u.startsWith('https://') ? u : '#');
export const after = (a, b) => !!a && !!b && new Date(a) > new Date(b);
export const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
export const fmtClock = (d) => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
// Clock time alone for today; the date only when it isn't today, which also flags stale data.
export const fmtWhen = (v) => {
  const d = new Date(v);
  return d.toDateString() === new Date().toDateString() ? fmtClock(d) : fmtTime(d.toISOString());
};
