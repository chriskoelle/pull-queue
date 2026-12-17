// The terminal pane: one xterm, attached to whichever PR's Claude session is selected.

// Web links only: Claude also prints file:// links to local paths, which a page can't (and shouldn't) open.
const openLink = (uri) => { if (/^https?:\/\//i.test(uri)) window.open(uri, '_blank', 'noopener'); };

export function createTerminal(el, { token }) {
  const term = new window.Terminal({
    // Claude Code marks links with OSC 8 escapes. xterm's default handler asks with confirm() and then navigates a
    // blank window, which the desktop app (rightly) refuses to open, so clicking did nothing there.
    linkHandler: { activate: (_e, uri) => openLink(uri) },
    fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
    fontSize: 13,
    lineHeight: 1.15,
    cursorBlink: true,
    scrollback: 20000,
    macOptionIsMeta: true,
    theme: { background: '#151514', foreground: '#ecece8', cursor: '#ecece8', selectionBackground: '#3d4a63' },
  });
  const fit = new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new window.WebLinksAddon.WebLinksAddon((_e, uri) => openLink(uri)));
  term.open(el);
  // The default DOM renderer redraws every visible row as elements on each scroll step, which makes
  // scrolling a tall pane with deep scrollback slow and jumpy. Fall back to it if WebGL is unavailable or lost.
  try {
    const webgl = new window.WebglAddon.WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch { /* DOM renderer */ }

  let ws = null;
  let key = null;
  let onExit = () => {};
  const send = (m) => { if (ws?.readyState === 1) ws.send(JSON.stringify(m)); };
  term.onData((d) => send({ t: 'in', d }));
  // ⌘ line editing as in Terminal and iTerm, sent as the readline keys Claude Code understands.
  const CMD_KEYS = { Backspace: '\x15', ArrowLeft: '\x01', ArrowRight: '\x05' }; // ⌃U, ⌃A, ⌃E
  // ⌘↩ and ⇧↩ add a line to the prompt. xterm sends both as a plain ↩, which submits, so send ⌃J (newline) instead.
  const newline = (e) => e.key === 'Enter' && !e.ctrlKey && !e.altKey && (e.metaKey !== e.shiftKey);
  term.attachCustomKeyEventHandler((e) => {
    const seq = newline(e) ? '\n' : e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && CMD_KEYS[e.key];
    if (!seq) return true;
    if (e.type === 'keydown') { e.preventDefault(); send({ t: 'in', d: seq }); }
    return false;
  });
  // When the app has mouse reporting on (Claude's fullscreen TUI), xterm scales small pixel deltas by 0.3 and
  // floors them, so slow mouse-wheel notches often send nothing and scrolling stutters. Send the SGR wheel report
  // ourselves: the first event after a pause always scrolls, and a continuous stream scrolls once per WHEEL_PX.
  const WHEEL_PX = 10, WHEEL_GAP_MS = 120;
  let wheelAcc = 0, wheelAt = -Infinity, wheelDir = 0;
  term.attachCustomWheelEventHandler((e) => {
    if (term.modes.mouseTrackingMode === 'none' || !e.deltaY || e.shiftKey) return true;
    if (term._core?.coreMouseService?.activeEncoding !== 'SGR') return true;
    e.preventDefault();
    const dir = Math.sign(e.deltaY);
    const fresh = e.timeStamp - wheelAt > WHEEL_GAP_MS || dir !== wheelDir;
    wheelAt = e.timeStamp;
    wheelDir = dir;
    wheelAcc = (fresh ? 0 : wheelAcc) + (e.deltaMode === 0 ? Math.abs(e.deltaY) : WHEEL_PX);
    if (!fresh && wheelAcc < WHEEL_PX) return false;
    wheelAcc = 0;
    const r = term.element.querySelector('.xterm-screen').getBoundingClientRect();
    const col = Math.min(term.cols, Math.max(1, Math.floor(((e.clientX - r.left) / r.width) * term.cols) + 1));
    const row = Math.min(term.rows, Math.max(1, Math.floor(((e.clientY - r.top) / r.height) * term.rows) + 1));
    send({ t: 'in', d: `\x1b[<${dir < 0 ? 64 : 65};${col};${row}M` });
    return false;
  });
  term.onResize(({ cols, rows }) => send({ t: 'resize', cols, rows }));
  // Clicking into the terminal or returning to the window makes this the viewer whose size the session uses.
  term.textarea?.addEventListener('focus', () => send({ t: 'focus' }));
  window.addEventListener('focus', () => send({ t: 'focus' }));

  // While the layout animates, refitting every frame would resize the session each time and make Claude redraw.
  let heldUntil = 0;
  const refit = () => { if (Date.now() < heldUntil) return; if (el.offsetWidth && el.offsetHeight) { try { fit.fit(); } catch { /* hidden */ } } };
  const holdFit = (ms) => { heldUntil = Date.now() + ms; setTimeout(refit, ms + 20); };
  new ResizeObserver(refit).observe(el);
  refit();

  function detach() {
    if (ws) { ws.onclose = null; ws.close(); }
    ws = null;
    key = null;
    term.reset();
    // The WebGL renderer can keep the old session's backgrounds on screen after a reset; repaint every row.
    term.refresh(0, term.rows - 1);
  }

  function attach(k, { exit } = {}) {
    if (k === key && ws && ws.readyState <= 1) return;
    detach();
    key = k;
    onExit = exit || (() => {});
    const sock = new WebSocket(`ws://${location.host}/ws/term?key=${encodeURIComponent(k)}&token=${encodeURIComponent(token)}`);
    ws = sock;
    sock.onopen = () => { refit(); send({ t: 'resize', cols: term.cols, rows: term.rows }); };
    sock.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.t === 'replay') {
        term.write(m.d);
        if (m.exited) term.write(`\r\n\x1b[2m[session ended${m.code ? ` with code ${m.code}` : ''}]\x1b[0m\r\n`);
      } else if (m.t === 'out') term.write(m.d);
      else if (m.t === 'exit') { term.write(`\r\n\x1b[2m[session ended${m.code ? ` with code ${m.code}` : ''}]\x1b[0m\r\n`); onExit(); }
    };
    sock.onclose = () => { if (ws === sock) ws = null; };
  }

  return {
    attach,
    detach,
    get key() { return key; },
    focus: () => term.focus(),
    blur: () => term.blur(),
    size: () => ({ cols: term.cols, rows: term.rows }),
    refit,
    holdFit,
    hasFocus: () => el.contains(document.activeElement),
  };
}
