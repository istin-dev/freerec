/* FreeRec — free, local screen recorder with floating camera bubble.
   Nothing is uploaded: recording happens in your browser and you download the file. */
'use strict';

const $ = (id) => document.getElementById(id);
const QUALITY = {
  720: { w: 1280, h: 720, bps: 5e6 },
  1080: { w: 1920, h: 1080, bps: 8e6 },
  1440: { w: 2560, h: 1440, bps: 14e6 },
  2160: { w: 3840, h: 2160, bps: 30e6 }
};
const FORMATS = [
  ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'MP4 (H.264) — plays everywhere', 'mp4'],
  ['video/mp4;codecs=avc1,opus', 'MP4 (H.264 + Opus)', 'mp4'],
  ['video/mp4', 'MP4', 'mp4'],
  ['video/webm;codecs=vp9,opus', 'WebM (VP9) — smaller files', 'webm'],
  ['video/webm;codecs=vp8,opus', 'WebM (VP8)', 'webm'],
  ['video/webm', 'WebM', 'webm']
].filter(([m]) => window.MediaRecorder && MediaRecorder.isTypeSupported(m));

const prefs = JSON.parse(localStorage.getItem('freerec.prefs') || '{}');
const savePrefs = () => {
  const p = {};
  for (const id of ['camSel', 'micSel', 'quality', 'fps', 'format', 'countdown', 'bubbleShape', 'bubbleSize']) p[id] = $(id).value;
  for (const id of ['sysAudio', 'useMic', 'noiseSup']) p[id] = $(id).checked;
  p.mode = mode();
  localStorage.setItem('freerec.prefs', JSON.stringify(p));
};
const mode = () => document.querySelector('input[name=mode]:checked').value;

function showError(msg) {
  $('err').hidden = !msg;
  $('err').textContent = msg || '';
}

/* ---------------- device preview & mic meter ---------------- */
let previewStream = null;
let meterCtx = null;
let meterRaf = 0;

async function listDevices() {
  const devs = await navigator.mediaDevices.enumerateDevices();
  const fill = (sel, kind, label) => {
    const cur = sel.value || prefs[sel.id];
    sel.textContent = '';
    devs.filter((d) => d.kind === kind).forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `${label} ${i + 1}`;
      sel.appendChild(o);
    });
    if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
  };
  fill($('camSel'), 'videoinput', 'Camera');
  fill($('micSel'), 'audioinput', 'Microphone');
}

async function startPreview() {
  stopPreview();
  const wantCam = mode() !== 'screen';
  const wantMic = $('useMic').checked;
  if (!wantCam && !wantMic) return;
  try {
    previewStream = await navigator.mediaDevices.getUserMedia({
      video: wantCam ? { deviceId: $('camSel').value ? { exact: $('camSel').value } : undefined, width: 640, height: 640 } : false,
      audio: wantMic ? { deviceId: $('micSel').value ? { exact: $('micSel').value } : undefined } : false
    });
    $('camPreview').srcObject = previewStream;
    $('camPreview').style.display = wantCam ? '' : 'none';
    await listDevices();
    if (wantMic) startMeter(previewStream);
    showError('');
  } catch (e) {
    showError('Camera/mic permission needed: ' + e.message + '. Allow it in the address bar, or switch to "Screen only".');
  }
}
function stopPreview() {
  cancelAnimationFrame(meterRaf);
  if (meterCtx) { meterCtx.close(); meterCtx = null; }
  if (previewStream) previewStream.getTracks().forEach((t) => t.stop());
  previewStream = null;
  $('micLevel').style.width = '0';
}
function startMeter(stream) {
  if (!stream.getAudioTracks().length) return;
  meterCtx = new AudioContext();
  const an = meterCtx.createAnalyser();
  an.fftSize = 512;
  meterCtx.createMediaStreamSource(stream).connect(an);
  const buf = new Uint8Array(an.fftSize);
  const loop = () => {
    an.getByteTimeDomainData(buf);
    let peak = 0;
    for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
    $('micLevel').style.width = Math.min(100, (peak / 128) * 160) + '%';
    meterRaf = requestAnimationFrame(loop);
  };
  loop();
}

/* ---------------- recording ---------------- */
const R = {
  rec: null, chunks: [], streams: [], ctx: null, micGain: null, pip: null,
  startedAt: 0, pausedMs: 0, pausedAt: 0, timerIv: 0, fmt: null, micMuted: false
};
const sessionList = [];

function fmtTime(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
const elapsed = () => (R.startedAt ? (R.pausedAt || Date.now()) - R.startedAt - R.pausedMs : 0);

/* Floating camera bubble + controls (Document Picture-in-Picture: stays above all apps) */
async function openBubble(camStream) {
  const size = +$('bubbleSize').value;
  const shape = $('bubbleShape').value;
  if (window.documentPictureInPicture) {
    try {
      const w = await documentPictureInPicture.requestWindow({ width: size + 16, height: size + 64 });
      const d = w.document;
      const st = d.createElement('style');
      st.textContent = `
        html,body{margin:0;height:100%;background:#0f1115;color:#fff;font:600 13px system-ui,sans-serif;overflow:hidden}
        body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px}
        video{width:${size}px;height:${size}px;object-fit:cover;transform:scaleX(-1);
          border-radius:${shape === 'circle' ? '50%' : '18px'};border:3px solid #f43f5e}
        .bar{display:flex;gap:6px;align-items:center}
        button{all:unset;cursor:pointer;background:#222632;border-radius:8px;padding:4px 10px}
        button.stop{background:#ef4444}
        .t{font-variant-numeric:tabular-nums;min-width:52px;text-align:center}
        .no-cam video{display:none}`;
      d.head.appendChild(st);
      if (!camStream) d.body.className = 'no-cam';
      const v = d.createElement('video');
      v.autoplay = true; v.muted = true; v.playsInline = true;
      if (camStream) v.srcObject = camStream;
      const bar = d.createElement('div'); bar.className = 'bar';
      const t = d.createElement('span'); t.className = 't'; t.textContent = '00:00';
      const p = d.createElement('button'); p.textContent = '⏸'; p.title = 'Pause / resume';
      p.onclick = () => { togglePause(); p.textContent = R.pausedAt ? '▶' : '⏸'; };
      const m = d.createElement('button'); m.textContent = '🎤'; m.title = 'Mute mic';
      m.onclick = () => { toggleMute(); m.textContent = R.micMuted ? '🔇' : '🎤'; };
      const s = d.createElement('button'); s.className = 'stop'; s.textContent = '■ Stop';
      s.onclick = () => stopRecording();
      bar.append(p, m, t, s);
      d.body.append(v, bar);
      w.addEventListener('pagehide', () => { if (R.pip && R.pip.win === w) R.pip = null; });
      R.pip = { win: w, timer: t };
      return;
    } catch (e) {
      console.warn('Document PiP failed', e);
    }
  }
  if (camStream && document.pictureInPictureEnabled) {
    const v = $('camPreview');
    v.srcObject = camStream;
    try { await v.play(); await v.requestPictureInPicture(); R.pip = { video: true }; } catch (_) {}
  }
}
function closeBubble() {
  if (!R.pip) return;
  try { if (R.pip.win) R.pip.win.close(); else if (document.pictureInPictureElement) document.exitPictureInPicture(); } catch (_) {}
  R.pip = null;
}

async function countdown(n) {
  if (!n) return;
  const el = $('count');
  el.hidden = false;
  for (let i = n; i > 0; i--) {
    el.textContent = i;
    if (R.pip && R.pip.timer) R.pip.timer.textContent = 'in ' + i;
    await new Promise((r) => setTimeout(r, 1000));
  }
  el.hidden = true;
}

async function startRecording() {
  if (R.rec) return;
  showError('');
  savePrefs();
  stopPreview();
  const m = mode();
  const q = QUALITY[$('quality').value];
  const fps = +$('fps').value;
  R.fmt = FORMATS.find((f) => f[0] === $('format').value) || FORMATS[0];
  if (!R.fmt) return showError('Your browser cannot record video. Please use Chrome or Edge.');
  R.streams = [];
  R.chunks = [];
  R.micMuted = false;

  try {
    // 1. camera (needed first so the bubble can open during the click gesture)
    let cam = null;
    if (m !== 'screen') {
      cam = await navigator.mediaDevices.getUserMedia({
        video: {
          deviceId: $('camSel').value ? { exact: $('camSel').value } : undefined,
          width: { ideal: m === 'cam' ? q.w : 1280 },
          height: { ideal: m === 'cam' ? q.h : 720 },
          frameRate: { ideal: fps }
        }
      });
      R.streams.push(cam);
    }
    if (m === 'screen+cam') await openBubble(cam);
    else if (m === 'screen') await openBubble(null); // small floating controls

    // 2. screen
    let display = null;
    if (m !== 'cam') {
      display = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: fps } },
        audio: $('sysAudio').checked ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
        selfBrowserSurface: 'exclude',
        systemAudio: 'include',
        surfaceSwitching: 'include',
        monitorTypeSurfaces: 'include'
      });
      R.streams.push(display);
      display.getVideoTracks()[0].addEventListener('ended', () => stopRecording());
      const surface = display.getVideoTracks()[0].getSettings().displaySurface;
      $('recInfo').textContent =
        m === 'screen+cam' && surface !== 'monitor'
          ? 'Tip: the camera bubble is only captured when you share your "Entire screen".'
          : '';
    }

    // 3. microphone
    let mic = null;
    if ($('useMic').checked) {
      const ns = $('noiseSup').checked;
      mic = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: $('micSel').value ? { exact: $('micSel').value } : undefined,
          noiseSuppression: ns, echoCancellation: ns, autoGainControl: true
        }
      });
      R.streams.push(mic);
    }

    // 4. mix audio (system + mic)
    const audioIn = [display, mic].filter((s) => s && s.getAudioTracks().length);
    const tracks = [(display || cam).getVideoTracks()[0]];
    if (audioIn.length) {
      R.ctx = new AudioContext();
      const dest = R.ctx.createMediaStreamDestination();
      for (const s of audioIn) {
        const g = R.ctx.createGain();
        g.gain.value = 1;
        R.ctx.createMediaStreamSource(new MediaStream(s.getAudioTracks())).connect(g).connect(dest);
        if (s === mic) R.micGain = g;
      }
      tracks.push(dest.stream.getAudioTracks()[0]);
    }
    if (display && $('sysAudio').checked && !display.getAudioTracks().length)
      $('recInfo').textContent += ' No system audio: tick "Share audio" in the share dialog next time.';

    // 5. record
    await countdown(+$('countdown').value);
    const bps = q.bps * (fps >= 60 ? 1.5 : 1);
    R.rec = new MediaRecorder(new MediaStream(tracks), { mimeType: R.fmt[0], videoBitsPerSecond: bps, audioBitsPerSecond: 160000 });
    R.rec.ondataavailable = (e) => e.data && e.data.size && R.chunks.push(e.data);
    R.rec.onstop = finish;
    R.rec.start(1000);
    R.startedAt = Date.now();
    R.pausedMs = 0;
    R.pausedAt = 0;
    R.timerIv = setInterval(tickTimer, 250);

    $('setup').hidden = true;
    $('result').hidden = true;
    $('recording').hidden = false;
    $('recording').classList.remove('paused');
    $('recState').textContent = 'Recording';
    $('pauseBtn').textContent = '⏸ Pause';
    $('muteBtn').textContent = '🎤 Mute mic';
    $('muteBtn').disabled = !R.micGain;
    document.title = '● REC — FreeRec';
  } catch (e) {
    cleanup();
    $('count').hidden = true;
    showError(e.name === 'NotAllowedError' ? 'Recording cancelled (or permission denied).' : 'Could not start: ' + e.message);
    startPreview();
  }
}

function tickTimer() {
  const t = fmtTime(elapsed());
  $('timer').textContent = t;
  if (R.pip && R.pip.timer) R.pip.timer.textContent = R.pausedAt ? '⏸ ' + t : t;
}

function togglePause() {
  if (!R.rec) return;
  if (R.rec.state === 'recording') {
    R.rec.pause();
    R.pausedAt = Date.now();
    $('recording').classList.add('paused');
    $('recState').textContent = 'Paused';
    $('pauseBtn').textContent = '▶ Resume';
    document.title = '⏸ Paused — FreeRec';
  } else if (R.rec.state === 'paused') {
    R.pausedMs += Date.now() - R.pausedAt;
    R.pausedAt = 0;
    R.rec.resume();
    $('recording').classList.remove('paused');
    $('recState').textContent = 'Recording';
    $('pauseBtn').textContent = '⏸ Pause';
    document.title = '● REC — FreeRec';
  }
  tickTimer();
}

function toggleMute() {
  if (!R.micGain) return;
  R.micMuted = !R.micMuted;
  R.micGain.gain.value = R.micMuted ? 0 : 1;
  $('muteBtn').textContent = R.micMuted ? '🔇 Unmute mic' : '🎤 Mute mic';
}

function stopRecording() {
  if (R.rec && R.rec.state !== 'inactive') R.rec.stop();
}

function cleanup() {
  clearInterval(R.timerIv);
  R.streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
  R.streams = [];
  if (R.ctx) { R.ctx.close(); R.ctx = null; }
  R.micGain = null;
  closeBubble();
}

function stampName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `FreeRec-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

function finish() {
  const duration = elapsed();
  const type = R.fmt[0].split(';')[0];
  const blob = new Blob(R.chunks, { type });
  R.rec = null;
  R.startedAt = 0;
  cleanup();
  document.title = 'FreeRec — free screen recorder';

  const url = URL.createObjectURL(blob);
  const item = { url, blob, ext: R.fmt[2], name: stampName(), duration };
  sessionList.unshift(item);
  showResult(item);
  renderList();
}

function showResult(item) {
  $('recording').hidden = true;
  $('setup').hidden = true;
  $('result').hidden = false;
  const v = $('playback');
  v.src = item.url;
  // WebM from MediaRecorder has no duration header: force the browser to compute it so seeking works
  v.onloadedmetadata = () => {
    if (v.duration === Infinity) {
      v.currentTime = 1e101;
      v.ontimeupdate = () => { v.ontimeupdate = null; v.currentTime = 0; };
    }
  };
  $('fileName').value = item.name;
  $('resultInfo').textContent = `${fmtTime(item.duration)} · ${(item.blob.size / 1048576).toFixed(1)} MB · ${item.ext.toUpperCase()} · saved only on this computer when you download`;
  $('downloadBtn').onclick = () => {
    item.name = ($('fileName').value || item.name).replace(/[\\/:*?"<>|]+/g, '-');
    item.saved = true;
    const a = document.createElement('a');
    a.href = item.url;
    a.download = `${item.name}.${item.ext}`;
    a.click();
    renderList();
  };
}

function renderList() {
  $('library').hidden = !sessionList.length;
  const list = $('list');
  list.textContent = '';
  for (const it of sessionList) {
    const row = document.createElement('div');
    row.className = 'item';
    const v = document.createElement('video');
    v.src = it.url; v.muted = true; v.preload = 'metadata';
    const info = document.createElement('div');
    info.className = 'grow';
    info.textContent = `${it.name} · ${fmtTime(it.duration)} · ${(it.blob.size / 1048576).toFixed(1)} MB${it.saved ? ' · ✓ downloaded' : ''}`;
    const open = document.createElement('button');
    open.textContent = 'Open';
    open.onclick = () => showResult(it);
    row.append(v, info, open);
    list.appendChild(row);
  }
}

/* ---------------- wiring ---------------- */
(function init() {
  const fmtSel = $('format');
  for (const [mime, label] of FORMATS) {
    const o = document.createElement('option');
    o.value = mime; o.textContent = label;
    fmtSel.appendChild(o);
  }
  if (!FORMATS.length) showError('This browser cannot record. Please use Chrome or Edge.');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia)
    showError('Screen recording needs Chrome/Edge on a computer, opened from localhost or https.');

  for (const [k, v] of Object.entries(prefs)) {
    if (k === 'mode') { const r = document.querySelector(`input[name=mode][value="${v}"]`); if (r) r.checked = true; }
    else if ($(k)) { if ($(k).type === 'checkbox') $(k).checked = v; else if ([...$(k).options || []].some((o) => o.value === v)) $(k).value = v; }
  }

  document.querySelectorAll('input[name=mode]').forEach((r) => r.addEventListener('change', () => { savePrefs(); startPreview(); }));
  ['camSel', 'micSel', 'useMic'].forEach((id) => $(id).addEventListener('change', () => { savePrefs(); startPreview(); }));
  ['quality', 'fps', 'format', 'countdown', 'bubbleShape', 'bubbleSize', 'sysAudio', 'noiseSup'].forEach((id) => $(id).addEventListener('change', savePrefs));

  $('startBtn').onclick = startRecording;
  $('pauseBtn').onclick = togglePause;
  $('muteBtn').onclick = toggleMute;
  $('stopBtn').onclick = stopRecording;
  $('againBtn').onclick = () => { $('result').hidden = true; $('setup').hidden = false; startPreview(); };

  document.addEventListener('keydown', (e) => {
    if (!e.altKey) return;
    if (e.key.toLowerCase() === 'r') { e.preventDefault(); R.rec ? stopRecording() : startRecording(); }
    if (e.key.toLowerCase() === 'p') { e.preventDefault(); togglePause(); }
  });
  window.addEventListener('beforeunload', (e) => {
    if (R.rec || sessionList.some((i) => !i.saved)) { e.preventDefault(); e.returnValue = ''; }
  });
  navigator.mediaDevices && navigator.mediaDevices.addEventListener('devicechange', listDevices);

  listDevices().then(startPreview);
})();
