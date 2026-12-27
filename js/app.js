(function () {
  'use strict';
  const { sensitivityToJump, FLOOR_DB } = globalThis.SoundCore;
  const { inWindow, backupDue } = globalThis.Schedule;
  const $ = (id) => document.getElementById(id);

  const COOLDOWN_MS = 5000;
  const BACKUP_SECONDS = 120;
  const TEST_SECONDS = 3;
  const DIM_AFTER_MS = 12000;
  const KNOCKS = 3;
  const VERSION = '1.1';

  // ---------- Saved settings and log ----------
  const defaults = {
    sensitivity: 60, volume: 20, length: 15, start: '07:55', end: '10:00',
    backup: '09:00', backupOn: true, guard: true, mic: '',
  };
  const read = (key, fallback) => {
    try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; }
  };
  const write = (key, value) => {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: keep going */ }
  };
  const settings = { ...defaults, ...read('sound-detector.settings', {}) };
  const saved = read('sound-detector.log', []);
  let log = Array.isArray(saved) ? saved : [];

  // ---------- State ----------
  // off, starting, checking, ready (listening or waiting for the window),
  // calibrating, ringing, cooldown, trouble
  const engine = new globalThis.AudioEngine();
  let phase = 'off';
  let run = 0;            // changes on every start/stop, so stale async work can tell
  let armedAt = 0;
  let lastBackup = 0;
  let leaking = false;
  let testing = false;    // engine was started only for a test
  let recheck = false;    // headphones may have changed, check when idle
  let testUntil = 0;      // knock test: active whatever the hours
  let knocks = [];        // peak dB above background of each setup knock
  let peak = null;
  let listenFrom = 0;
  let otherAction = null;
  let ringTimer, coolTimer, retryTimer, deviceTimer, setupTimer, hintTimer;
  let ringKind = '';
  let wakeLock = null;
  let lastTouch = Date.now();
  let alertAction = null;

  const active = () => ['ready', 'ringing', 'cooldown', 'checking', 'calibrating'].includes(phase);
  const knockTest = () => Date.now() < testUntil;
  const isOpen = () => knockTest() || inWindow(new Date(), settings.start, settings.end);

  // ---------- Screen ----------
  const timeText = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const clockText = (hhmm) => {
    const [h, m] = hhmm.split(':').map(Number);
    return timeText(new Date(2000, 0, 1, h, m));
  };

  function render() {
    const now = new Date();
    const open = isOpen();
    document.body.dataset.phase = phase;
    $('clock').textContent = timeText(now);
    const text = {
      off: ['Not listening', 'Put your headphones on, then tap Start.'],
      starting: ['Starting…', 'Allow the microphone if asked.'],
      checking: ['Checking headphones…', 'You should hear soft beeps in your headphones only.'],
      ringing: ['Alarm ringing', ''],
      cooldown: ['Alarm finished', 'Listening again in a few seconds.'],
      calibrating: [`Knock ${KNOCKS} times`, `${knocks.length} of ${KNOCKS} heard. Leave a second between knocks.`],
      trouble: ['Not listening', ''],
      ready: knockTest() ? ['Testing', 'Knock on the door or call out. The alarm should ring.'] : open
        ? ['Listening', `Until ${clockText(settings.end)}`]
        : ['Waiting', `Knocks are ignored until ${clockText(settings.start)}`],
    }[phase].slice();
    if (settings.backupOn && phase === 'ready' && !knockTest()) text[1] += ` · Backup ${clockText(settings.backup)}`;
    $('status').textContent = text[0];
    $('detail').textContent = text[1];
    $('toggle').textContent = phase === 'off' || phase === 'trouble' ? 'Start' : 'Stop';
    $('check').disabled = phase !== 'ready';
    for (const id of ['test', 'knock', 'setup']) $(id).disabled = !['off', 'trouble', 'ready'].includes(phase);
    $('details').textContent = [
      `Version ${VERSION}`, `State: ${phase}${leaking ? ', heard in room' : ''}`,
      `Microphone: ${engine.track ? engine.track.label || 'unnamed' : 'off'}`,
      `Audio: ${engine.ctx ? `${engine.ctx.state}, ${engine.ctx.sampleRate} Hz, ${engine.mode}` : 'off'}`,
      `Guard: ${!settings.guard ? 'off' : engine.headsetMic ? 'headset microphone in use' : 'on'}`,
      `Volume ${settings.volume}, sensitivity ${settings.sensitivity}, hours ${settings.start} to ${settings.end}`,
      navigator.userAgent,
    ].join('\n');
    $('alarm').hidden = phase !== 'ringing';
    if (engine.running) {
      engine.command({ enabled: phase === 'ready' && open, jump: sensitivityToJump(settings.sensitivity) });
    }
    const dim = active() && !['ringing', 'calibrating'].includes(phase) && !testing && !knockTest() && Date.now() - lastTouch > DIM_AFTER_MS;
    if (dim && !document.body.classList.contains('dim')) scrollTo(0, 0);
    document.body.classList.toggle('dim', dim);
    $('night').hidden = !dim;
  }

  function setPhase(next) { phase = next; render(); }

  function showHint(text, ms = 8000) {
    $('hint').textContent = text;
    $('hint').hidden = !text;
    clearTimeout(hintTimer);
    if (text && ms) hintTimer = setTimeout(() => { $('hint').hidden = true; }, ms);
  }

  function showAlert(title, text, label, action, otherLabel, other) {
    $('alert').hidden = false;
    $('alert-title').textContent = title;
    $('alert-text').textContent = text;
    $('alert-action').hidden = !label;
    $('alert-action').textContent = label || '';
    alertAction = action || null;
    $('alert-other').hidden = !otherLabel;
    $('alert-other').textContent = otherLabel || '';
    otherAction = other || null;
  }
  function hideAlert() { $('alert').hidden = true; alertAction = null; }

  const DB_MIN = -90;
  const percent = (db) => Math.min(100, Math.max(0, ((db - DB_MIN) / -DB_MIN) * 100));
  function drawLevel({ level, background, line }) {
    $('fill').style.clipPath = `inset(0 ${100 - percent(level)}% 0 0)`;
    $('line').style.left = `${percent(line)}%`;
    $('line').style.opacity = 1;
    const over = Math.max(0, Math.round(level - Math.max(background, FLOOR_DB)));
    $('level').textContent = `${over} dB above background`;
    $('need').textContent = `Triggers at ${Math.round(sensitivityToJump(settings.sensitivity))} dB`;
  }
  function clearMeter() {
    $('fill').style.clipPath = 'inset(0 100% 0 0)';
    $('line').style.opacity = 0;
    $('level').textContent = 'Meter starts with the mic';
    $('need').textContent = '';
  }

  function drawLog() {
    $('log').replaceChildren(...log.map((entry) => {
      const li = document.createElement('li');
      const when = document.createElement('span');
      const what = document.createElement('span');
      when.textContent = new Date(entry.at).toLocaleString([], {
        weekday: 'short', hour: 'numeric', minute: '2-digit', second: '2-digit',
      });
      what.textContent = entry.what;
      li.append(when, what);
      return li;
    }));
    $('log-empty').hidden = log.length > 0;
  }
  function addLog(what) {
    log = [{ at: Date.now(), what }, ...log].slice(0, 20);
    write('sound-detector.log', log);
    drawLog();
  }

  // ---------- Wake lock ----------
  async function keepAwake() {
    if (!active() || document.visibilityState !== 'visible' || (wakeLock && !wakeLock.released)) return;
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (!active()) { lock.release(); return; }
      wakeLock = lock;
      $('wake-note').hidden = true;
    } catch {
      $('wake-note').hidden = false;
    }
  }
  function allowSleep() {
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
    $('wake-note').hidden = true;
  }

  // ---------- Start and stop ----------
  function startProblem(err) {
    const settingsHint = 'In Safari, tap the page menu next to the address, then Website Settings, and set Microphone to Allow. Then tap Try again.';
    const [title, text] = {
      NotAllowedError: ['Microphone is blocked', settingsHint],
      SecurityError: ['Microphone is blocked', settingsHint],
      NotFoundError: ['No microphone found', 'Connect one, then tap Try again.'],
      NotReadableError: ['Microphone is busy', 'Close other apps or calls that use it, then tap Try again.'],
      AudioLocked: ['Sound is locked', 'The phone paused audio. Tap Try again.'],
      Unsupported: isSecureContext
        ? ['This browser cannot listen', 'Open this page in Safari on iOS 16.4 or later.']
        : ['This page needs HTTPS', 'The microphone only works when the address starts with https://.'],
    }[err.name] || ['Could not start listening', `${err.message || err.name}. Tap Try again.`];
    showAlert(title, text, 'Try again', () => start());
  }

  /** Must be called straight from a tap, except when recovering. */
  async function start({ forTest = false, recovering = false } = {}) {
    const id = ++run;
    clearTimers();
    testing = forTest;
    testUntil = 0;
    showHint('');
    leaking = false;
    if (!recovering) { hideAlert(); armedAt = Date.now(); }
    setPhase('starting');
    try {
      await engine.start(settings.mic);
    } catch (err) {
      if (id !== run) return false;
      setPhase('trouble');
      allowSleep();
      startProblem(err);
      return false;
    }
    if (id !== run) return false;
    hideAlert();
    setPhase('checking');
    keepAwake();
    listMics();
    await checkHeadphones(id);
    return id === run;
  }

  function stop() {
    run++;
    clearTimers();
    testing = recheck = false;
    testUntil = 0;
    showHint('');
    engine.stop();
    allowSleep();
    clearMeter();
    hideAlert();
    setPhase('off');
  }

  function clearTimers() {
    [ringTimer, coolTimer, retryTimer, deviceTimer, setupTimer].forEach(clearTimeout);
  }

  engine.addEventListener('trouble', ({ detail: reason }) => {
    const id = ++run;
    const wasTest = testing;
    clearTimers();
    clearMeter();
    allowSleep();
    testing = false;
    setPhase('trouble');
    const why = {
      suspended: 'The phone paused audio, for example for a call or another app.',
      ended: 'The microphone was disconnected or taken by another app.',
      silent: 'The microphone is sending no sound at all. It may be muted.',
      stalled: 'The microphone stopped sending sound.',
    }[reason];
    showAlert('Listening stopped', `${why} Neither the detector nor the backup alarm will work until it restarts.`, 'Restart', () => start());
    if (wasTest) return;
    addLog('Listening stopped');
    // One automatic try. If the page is hidden, visibilitychange tries again later.
    retryTimer = setTimeout(() => {
      if (id === run && document.visibilityState === 'visible') start({ recovering: true });
    }, 1000);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    keepAwake();
    if (phase === 'trouble' && armedAt) start({ recovering: true });
    render();
  });

  // ---------- Headphone guard ----------
  async function checkHeadphones(id = run) {
    recheck = false;
    if (settings.guard) {
      setPhase('checking');
      const ok = await engine.headphoneCheck(settings.volume);
      if (id !== run || ok === null) return;
      leaking = !ok;
      if (leaking) leakAlert(); else hideAlert();
    } else {
      leaking = false;
      hideAlert();
    }
    setPhase('ready');
  }
  function leakAlert() {
    showAlert(
      'The alarm can be heard in the room',
      'The alarm stays silent, backup included, until this is fixed. Connect your headphones and keep them away from the phone. If they are on, pick a different microphone below.',
      'Check again', () => { if (phase === 'ready') checkHeadphones(); },
      'Turn the guard off (others may hear the alarm)', () => {
        settings.guard = $('guard').checked = false;
        save();
        if (phase === 'ready') checkHeadphones();
        else { leaking = false; hideAlert(); }
      }
    );
  }

  engine.addEventListener('leak', () => {
    if (phase !== 'ringing') return; // a check in progress reports by itself
    leaking = true;
    if (ringKind !== 'test') addLog('Silenced: heard in the room');
    leakAlert();
    recheck = true; // a voice can very rarely sound like the alarm, so check again
    endRing();
  });

  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', () => {
      if (!active()) return;
      clearTimeout(deviceTimer);
      deviceTimer = setTimeout(() => { recheck = true; listMics(); tick(); }, 1200);
    });
  }

  async function listMics() {
    const mics = await engine.microphones().catch(() => []);
    $('mic-row').hidden = mics.length < 2;
    $('mic').replaceChildren(new Option('Automatic', ''), ...mics.map((m, i) => new Option(m.label || `Microphone ${i + 1}`, m.deviceId)));
    $('mic').value = mics.some((m) => m.deviceId === settings.mic) ? settings.mic : '';
  }

  // ---------- Alarm ----------
  function ring(kind, seconds) {
    if (settings.guard && leaking) {
      return false;
    }
    engine.ring(settings.volume, settings.guard); // sound first, screen second
    ringKind = kind;
    clearTimeout(ringTimer);
    ringTimer = setTimeout(endRing, seconds * 1000);
    $('alarm-title').textContent = { sound: 'Sound at the door', backup: 'Backup alarm', test: 'Test alarm' }[kind];
    setPhase('ringing');
    return true;
  }

  function endRing() {
    if (phase !== 'ringing') return;
    clearTimeout(ringTimer);
    engine.silence();
    if (testing) {
      const heard = leaking;
      stop();
      if (heard) showAlert('The alarm can be heard in the room', 'It was cut off. Connect your headphones, then test again.');
      return;
    }
    startCooldown();
  }

  function startCooldown() {
    engine.command({ relearn: true });
    setPhase('cooldown');
    clearTimeout(coolTimer);
    coolTimer = setTimeout(() => {
      if (phase === 'cooldown') { setPhase('ready'); tick(); }
    }, COOLDOWN_MS);
  }

  engine.addEventListener('trigger', ({ detail }) => {
    if (phase !== 'ready' || !isOpen()) return;
    const wasTest = knockTest();
    const rang = ring('sound', settings.length);
    addLog(`${Math.round(detail.level)} dB, ${Math.round(detail.over)} above background${rang ? '' : ' (alarm blocked: heard in room)'}`);
    if (rang && wasTest) {
      testUntil = 0;
      showHint('It works: the sound was heard and the alarm rang. If it was too quiet, raise the alarm volume.', 20000);
    }
    if (!rang) {
      showHint('Sound heard, but the alarm was held back because it would play out loud. See the red box.', 15000);
      startCooldown();
    }
  });
  engine.addEventListener('level', ({ detail }) => {
    if (!engine.running) return;
    drawLevel(detail);
    if (phase === 'calibrating') learnKnock(detail);
    else if (phase === 'ready' && !isOpen() && detail.level > detail.line) {
      showHint(`Sound heard. No alarm, because it is outside your hours (${clockText(settings.start)} to ${clockText(settings.end)}). Use “Test a knock now” to try it.`);
    }
  });

  // ---------- Knock setup and test ----------
  /** Makes sure the app is listening and may ring. Call straight from a tap. */
  async function readyToTest() {
    if (phase !== 'ready' && !(await start())) return false;
    if (phase !== 'ready') return false;
    if (settings.guard && leaking) {
      $('alert').scrollIntoView({ block: 'center' });
      return false;
    }
    return true;
  }
  async function testKnock() {
    if (!(await readyToTest())) return;
    testUntil = Date.now() + 120000;
    showHint('');
    render();
  }
  async function setUp() {
    if (!(await readyToTest())) return;
    knocks = [];
    peak = null;
    listenFrom = Date.now() + 1200; // skip the sound of the tap itself
    showHint('Put the phone where it will stay and close the door. Then knock the way your parents do.', 0);
    setPhase('calibrating');
    clearTimeout(setupTimer);
    setupTimer = setTimeout(() => {
      if (phase !== 'calibrating') return;
      showHint(`Only ${knocks.length} of ${KNOCKS} knocks were heard. Move the phone closer to the door and try again.`, 0);
      setPhase('ready');
    }, 60000);
  }
  /** Finds the loudest moment of each knock, then sets the line well below the softest. */
  function learnKnock({ level, background }) {
    const now = Date.now();
    if (now < listenFrom) return;
    const over = level - Math.max(background, FLOOR_DB);
    if (!peak && over >= 9) peak = { over, at: now };
    if (!peak) return;
    peak.over = Math.max(peak.over, over);
    if (now - peak.at < 400) return;
    knocks.push(peak.over);
    peak = null;
    listenFrom = now + 300;
    render();
    if (knocks.length < KNOCKS) return;
    clearTimeout(setupTimer);
    const jump = Math.max(6, Math.min(...knocks) * 0.6);
    settings.sensitivity = Math.min(100, Math.max(1, Math.round((36 - jump) / 0.3)));
    $('sensitivity').value = settings.sensitivity;
    showValues();
    save();
    testUntil = now + 120000;
    showHint(`Sensitivity set to ${settings.sensitivity}. Now knock once more: the alarm should ring.`, 0);
    setPhase('ready');
  }

  async function testAlarm() {
    if (phase !== 'ready') {
      const ok = await start({ forTest: true });
      if (!ok) return;
      if (leaking) {
        stop();
        leakAlert();
        $('alert-action').hidden = true;
        $('alert-other').hidden = true;
        return;
      }
    }
    if (!ring('test', TEST_SECONDS)) $('alert').scrollIntoView({ block: 'center' });
  }

  // ---------- Clock ----------
  function tick() {
    if (!testing && settings.backupOn && (phase === 'ready' || phase === 'cooldown')) {
      const due = backupDue(new Date(), settings.backup, armedAt, lastBackup);
      if (due) {
        lastBackup = due;
        clearTimeout(coolTimer);
        const rang = ring('backup', BACKUP_SECONDS);
        addLog(rang ? 'Backup alarm' : 'Backup alarm blocked: heard in room');
        if (!rang && phase === 'cooldown') setPhase('ready');
        return;
      }
    }
    if (recheck && phase === 'ready') checkHeadphones();
    else render();
  }
  setInterval(tick, 500);

  // ---------- Controls ----------
  const save = () => { write('sound-detector.settings', settings); render(); };
  function showValues() {
    $('sensitivity-out').textContent = settings.sensitivity;
    $('volume-out').textContent = `${settings.volume}%`;
    $('volume-note').textContent = settings.volume > 60
      ? 'This can be very loud in headphones. Test it before you sleep and use the lowest level that wakes you.'
      : 'Also set the phone volume with its side buttons. Start low and raise it with Test alarm.';
  }

  for (const key of ['sensitivity', 'volume']) {
    $(key).value = settings[key];
    $(key).addEventListener('input', () => {
      settings[key] = Number($(key).value);
      if (key === 'volume') engine.setVolume(settings.volume);
      showValues();
      save();
    });
  }
  for (const key of ['start', 'end', 'backup']) {
    $(key).value = settings[key];
    $(key).addEventListener('change', () => {
      if (!$(key).value) { $(key).value = settings[key]; return; } // iPhone's picker has a Clear button
      settings[key] = $(key).value;
      if (key === 'backup' && armedAt) armedAt = Date.now();
      save();
    });
  }
  $('length').value = settings.length;
  $('length').addEventListener('change', () => { settings.length = Number($('length').value); save(); });
  $('backup-on').checked = settings.backupOn;
  $('backup-on').addEventListener('change', () => {
    settings.backupOn = $('backup-on').checked;
    if (armedAt) armedAt = Date.now();
    save();
  });
  $('guard').checked = settings.guard;
  $('guard').addEventListener('change', () => {
    settings.guard = $('guard').checked;
    save();
    if (phase === 'ready') checkHeadphones();
    else recheck = active();
  });
  $('mic').addEventListener('change', () => {
    settings.mic = $('mic').value;
    save();
    if (active() && !testing) start();
  });

  $('toggle').addEventListener('click', () => (phase === 'off' || phase === 'trouble' ? start() : stop()));
  $('test').addEventListener('click', testAlarm);
  $('knock').addEventListener('click', testKnock);
  $('setup').addEventListener('click', setUp);
  $('alert-other').addEventListener('click', () => otherAction && otherAction());
  $('check').addEventListener('click', () => { if (phase === 'ready') checkHeadphones(); });
  $('dismiss').addEventListener('click', endRing);
  $('alert-action').addEventListener('click', () => alertAction && alertAction());
  $('clear').addEventListener('click', () => { log = []; write('sound-detector.log', log); drawLog(); });

  const touched = () => { lastTouch = Date.now(); };
  document.addEventListener('pointerdown', touched);
  document.addEventListener('keydown', () => { touched(); render(); });
  document.addEventListener('scroll', touched, { passive: true });
  $('night').addEventListener('click', () => { touched(); render(); keepAwake(); });

  showValues();
  drawLog();
  render();
  if (!isSecureContext) startProblem({ name: 'Unsupported' });
  if ('serviceWorker' in navigator && isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
