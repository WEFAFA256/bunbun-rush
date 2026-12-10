/* Bun Bun Rush betting shell (v3).
 * Wraps the ORIGINAL Run Bun Bun Run runner (untouched except a small event bridge in game.unx).
 * Game -> shell: "BB|..." lines arrive through Module.print (see index.html).
 * Shell -> game: drops a file named bb_<cmd> into the runner's virtual save dir; the game acks it. */
(() => {
  'use strict';

  // ------------------------------------------------------------ config
  const STORAGE_KEY = 'bunrush-adrenaline-state';
  const STAKES = [1000, 2500, 5000, 10000, 25000, 50000, 100000];
  const START_BALANCE = 100000;
  const CP_SECONDS = 7;            // checkpoint auto cash-out countdown
  const DEATH_DELAY_MS = 500;      // brief beat before the result panel (game resets behind it)
  const OPERA_LEDGES = 20;         // design choice: the 7th rung unlocks this many ledges into the last real zone
  // Levels 0-5 are the game's six REAL zones (reported by the game itself). Level 6 is the milestone above.
  const LEVELS = [
    { name: 'BOTTOM',    mult: 1,    color: '#7bd44a' },
    { name: 'PURPLE',    mult: 1.25, color: '#a45cff' },
    { name: 'WOODS',     mult: 1.6,  color: '#c98a52' },
    { name: 'CLOUDS',    mult: 2.2,  color: '#7cc8ff' },
    { name: 'SPACE',     mult: 3,    color: '#5a7bff' },
    { name: 'WIREFRAME', mult: 4.5,  color: '#00e5ff' },
    { name: 'OPERA',     mult: 7,    color: '#ff4d6d' }
  ];

  const $ = (id) => document.getElementById(id);
  const ledgeText = (n) => `${n} ${n === 1 ? 'ledge' : 'ledges'}`;
  const fmt = (n) => 'UGX ' + Math.round(n).toLocaleString('en-UG');

  // ------------------------------------------------------------ persisted wallet
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY)) || {}; } catch (e) { saved = {}; }
  const state = {
    wallet: Number.isFinite(saved.wallet) ? saved.wallet : START_BALANCE,
    stake: STAKES.includes(saved.stake) ? saved.stake : 0,
    bestWin: Number.isFinite(saved.bestWin) ? saved.bestWin : 0,
    bestLedges: Number.isFinite(saved.bestLedges) ? saved.bestLedges : 0,
    pendingStake: Number.isFinite(saved.pendingStake) ? saved.pendingStake : 0
  };
  // A reload mid-run loses the game state, so an in-flight stake can never be honoured: refund it once.
  if (state.pendingStake > 0) {
    state.wallet += state.pendingStake;
    state.pendingStake = 0;
  }
  const save = () => { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) { /* storage blocked */ } };

  // ------------------------------------------------------------ run state
  let live = false;            // a staked run is in progress
  let activeStake = 0, cashoutValue = 0, level = 0, ledges = 0, tier5Entry = null, lastPromptedZone = 0;
  let checkpointOpen = false, resultOpen = false, blocked = true;
  let timerDeadline = 0, timerInterval = null, deathTimer = null, gameReady = false;

  // ------------------------------------------------------------ layout: keep the frame exactly over the canvas
  const frame = $('frame');
  function layout() {
    const w = window.innerWidth, h = window.innerHeight, aspect = 540 / 960;
    let fw = w, fh = w / aspect;
    if (fh > h) { fh = h; fw = h * aspect; }
    frame.style.width = fw + 'px';
    frame.style.height = fh + 'px';
  }
  window.addEventListener('resize', layout);
  layout();

  // ------------------------------------------------------------ input gate (menu / checkpoint / result)
  // Blocks player input that would reach the GAME CANVAS when an overlay is open.
  // IMPORTANT #1: only events whose target is the canvas (or body/document, i.e. the
  // play area) are intercepted — taps on the betting shell's own buttons, links and
  // scrollable panels must pass through untouched, or the menu goes unresponsive.
  // IMPORTANT #2: we gate input STARTS (new presses) but NEVER input ENDS (releases).
  // The panel opens the instant the bunny lands — often while the player's finger is
  // still down from the landing tap. If the gate swallows that finger's release, the
  // runner keeps thinking the jump is HELD: after CONTINUE the bunny hops once and
  // freezes mid-jump (bats keep animating). An unmatched release is a harmless no-op
  // to the runner; a MISSING release is the mid-hop freeze. So ends always pass.
  const GATED_STARTS = ['keydown', 'keypress', 'touchstart', 'pointerdown', 'mousedown', 'touchmove', 'pointermove'];
  const ALWAYS_PASS_ENDS = ['keyup', 'touchend', 'touchcancel', 'pointerup', 'pointercancel', 'mouseup'];
  function hitsGameArea(e) {
    const t = e.target;
    if (!t || t === document || t === document.body || t === document.documentElement) return true; // bare area = game
    if (t === frame || frame.contains(t)) return false;   // betting UI owns this tap
    return true;                                          // canvas / anything else = game
  }
  GATED_STARTS.forEach((type) =>
    window.addEventListener(type, (e) => {
      if (blocked && hitsGameArea(e)) { e.stopImmediatePropagation(); e.preventDefault(); }
    }, { capture: true, passive: false }));
  // Releases are deliberately NOT gated (see IMPORTANT #2).
  function setBlocked(v) { blocked = v; }

  // ------------------------------------------------------------ shell -> game commands
  const CMDS = ['freeze', 'resume', 'heal', 'reset'];
  function send(cmd, tries = 0) {
    try {
      Module.FS_createPath('/', '_savedata', true, true);
      // Idempotent: clear EVERY pending command first, so a stale bb_freeze can never
      // survive and re-pause the game on every poll tick after a resume.
      CMDS.forEach((c) => { try { Module.FS_unlink('/_savedata/bb_' + c); } catch (e) { /* none yet */ } });
      Module.FS_createDataFile('/_savedata', 'bb_' + cmd, cmd, true, true, true);
    } catch (e) {
      if (tries < 40) setTimeout(() => send(cmd, tries + 1), 250);
    }
  }
  // Watchdog: keep re-sending a command until the game ACKs it (BB|ack|<cmd>).
  // The freeze/resume handshake goes through a polled virtual file; a single write
  // can be lost or consumed out of order, leaving the bunny stuck frozen mid-hop.
  let cmdWatchdog = null, watchedCmd = null, cmdAcked = false, bbAckState = null;
  function sendUntilAck(cmd) {
    if (cmdWatchdog) { clearInterval(cmdWatchdog); cmdWatchdog = null; }
    watchedCmd = cmd; cmdAcked = false;
    send(cmd);
    let tries = 0;
    cmdWatchdog = setInterval(() => {
      if (cmdAcked || !live ||
          (watchedCmd === 'freeze' && !checkpointOpen) ||
          (watchedCmd === 'resume' && checkpointOpen)) {
        clearInterval(cmdWatchdog); cmdWatchdog = null; return;
      }
      if (++tries <= 10) send(watchedCmd);
      else { clearInterval(cmdWatchdog); cmdWatchdog = null; }
    }, 600);
  }
  // ------------------------------------------------------------ game -> shell events
  const events = [];                       // rolling log of the game's BB| lines (debugging aid)
  function onLine(text) {
    events.push(text); if (events.length > 300) events.shift();
    lastEventAt = performance.now();         // heartbeat: the game just spoke
    const p = text.split('|');            // BB|kind|a|b
    const kind = p[1];
    if (kind === 'ack') {
      try { Module.FS_unlink('/_savedata/bb_' + p[2]); } catch (e) { /* already gone */ }
      if (cmdWatchdog && p[2] === watchedCmd) cmdAcked = true;   // watchdog: command confirmed
      // Rich ack (bridge v2): BB|ack|<cmd>|s<state>|i<image_speed>|v<visible>|a<active>
      if (p.length >= 4) {
        const m = /s(-?\d+)i(-?\d+)v(-?\d+)a(-?\d+)/.exec(text);
        if (m) bbAckState = { state: +m[1], imgSpeed: +m[2], visible: !!m[3], active: !!m[4], at: performance.now() };
      }
    } else if (kind === 'ready') {
      gameReady = true;
      if (!live) { hide('hud'); hide('checkpoint'); hide('result'); show('menu'); renderMenu(); }
    } else if (kind === 'play') {
      // Attract mode / unshelled runs are fine — the shell never interferes with the game.
      return;
    } else if (kind === 'land') {
      onLand(parseInt(p[2], 10) || 0, parseInt(p[3], 10) || 0);
    } else if (kind === 'dead') {
      onDead(parseInt(p[2], 10) || 0);
    }
  }

  function onLand(score, tier) {
    if (!live || resultOpen || score < 1) return;
    ledges = Math.max(ledges, score);       // the game's score drops if the bunny falls to a lower ledge
    if (ledges > state.bestLedges) { state.bestLedges = ledges; save(); }
    if (tier >= 5 && tier5Entry === null) tier5Entry = score;
    let target = Math.min(tier, 5);
    if (tier5Entry !== null && score - tier5Entry >= OPERA_LEDGES) target = 6;
    level = target;                          // track the best zone reached this run
    cashoutValue = Math.round(activeStake * LEVELS[level].mult);
    // Show the cash-out decision EVERY time the bunny climbs into a NEW, higher zone
    // than any zone already offered this run (not just the very first landing).
    // The game KEEPS RUNNING behind the panel (no freeze/pause at all).
    if (target > 0 && target > lastPromptedZone && !checkpointOpen && !resultOpen) {
      lastPromptedZone = target;
      openCheckpoint(target);
    } else {
      renderHud();
    }
  }

  function onDead(score) {
    if (resultOpen || !live) return;         // unshelled attract-mode deaths are none of our business
    if (checkpointOpen) {                    // died while the cash-out panel was up -> the push lost
      stopTimer(); checkpointOpen = false;
    }
    live = false;
    state.pendingStake = 0; save();
    ledges = Math.max(ledges, score);
    if (ledges > state.bestLedges) { state.bestLedges = ledges; }
    setBlocked(true);                        // stop taps reaching the game's own "play again"
    // Tear the game's own score screen (big score + curved replay arrow) down immediately:
    send('reset');
    $('canvas').classList.add('dimmed');     // fade the game out behind the loss panel
    deathTimer = setTimeout(() => showResult(false), 500);
  }

  // ------------------------------------------------------------ rendering
  function show(id) { const n = $(id); if (n) n.classList.remove('hidden'); }
  function hide(id) { const n = $(id); if (n) n.classList.add('hidden'); }

  function renderLadder() {
    const ladder = $('ladder'); ladder.innerHTML = '';
    LEVELS.forEach((item) => {
      const chip = document.createElement('span');
      chip.className = 'ladder-chip';
      chip.style.setProperty('--dot', item.color);
      chip.innerHTML = `<i class="dot"></i>${item.name} <b>${item.mult.toFixed(2).replace(/\.?0+$/, '')}x</b>`;
      ladder.appendChild(chip);
    });
  }

  function renderMenu() {
    let downgraded = false;
    if (state.stake && state.wallet < state.stake) {
      const ok = STAKES.filter((v) => v <= state.wallet);
      state.stake = ok.length ? ok[ok.length - 1] : 0; save(); downgraded = true;
    }
    $('menu-balance').textContent = fmt(state.wallet);
    $('menu-best').textContent = ledgeText(state.bestLedges);
    $('menu-best-win').textContent = state.bestWin > 0 ? fmt(state.bestWin) : '—';
    const grid = $('stake-grid'); grid.innerHTML = '';
    STAKES.forEach((value) => {
      const b = document.createElement('button');
      const affordable = state.wallet >= value;
      b.className = 'stake-btn' + (state.stake === value ? ' selected' : '') + (affordable ? '' : ' unaffordable');
      b.textContent = fmt(value); b.disabled = !affordable;
      b.addEventListener('click', () => { if (state.wallet < value) return; state.stake = value; save(); renderMenu(); });
      grid.appendChild(b);
    });
    const broke = state.wallet < STAKES[0];
    const start = $('start-btn');
    start.disabled = broke || !state.stake || state.wallet < state.stake;
    start.textContent = broke ? 'OUT OF FUNDS' : !state.stake ? 'SELECT A STAKE' : `START CLIMB • ${fmt(state.stake)}`;
    $('reset-btn').hidden = !broke; $('broke-note').hidden = !broke;
    const note = $('downgrade-note');
    if (note) note.hidden = !downgraded;
  }

  function renderHud() {
    $('hud-balance').textContent = fmt(state.wallet);
    $('hud-stake').textContent = fmt(activeStake || state.stake);
    $('hud-level').textContent = LEVELS[level].name;
    $('hud-progress').textContent = ledgeText(ledges);
    $('hud-cashout').textContent = fmt(cashoutValue);
  }

  // ------------------------------------------------------------ run lifecycle
  function startRun() {
    if (!state.stake || state.wallet < state.stake) return;
    clearTimeout(deathTimer);
    state.wallet -= state.stake;
    state.pendingStake = state.stake;        // survives a mid-run reload; refunded on next boot
    activeStake = state.stake; cashoutValue = activeStake;
    level = 0; ledges = 0; tier5Entry = null; lastPromptedZone = 0; live = true;
    checkpointOpen = false; resultOpen = false;
    stopTimer(); save();
    hide('menu'); hide('result'); hide('checkpoint'); show('hud'); renderHud();
    setBlocked(false);
  }

  function openCheckpoint(index) {
    level = index;
    cashoutValue = Math.round(activeStake * LEVELS[level].mult);
    checkpointOpen = true;
    // FREEZE the game while the cash-out decision is up so the bunny stays exactly on
    // its current ledge (and the next ledge stays reachable) instead of hopping away
    // behind the panel. We do NOT rely on a single write: sendUntilAck re-sends until
    // the game confirms, so the freeze can't be lost.
    sendUntilAck('freeze');
    setBlocked(true);                        // taps during the panel only feed the panel; the game is frozen
    const cur = LEVELS[level], next = LEVELS[level + 1];
    $('cp-level').textContent = cur.name;
    $('cp-mult').textContent = cur.mult.toFixed(2) + 'x';
    $('cp-value').textContent = fmt(cashoutValue);
    $('cp-stars').textContent = `${ledgeText(ledges)} climbed`;
    $('cp-next').textContent = next ? `Next: ${next.name} • ${next.mult.toFixed(2)}x` : 'Final level • maximum multiplier';
    show('checkpoint'); renderHud(); startTimer();
  }

  function startTimer() {
    stopTimer();
    const total = CP_SECONDS * 1000; timerDeadline = performance.now() + total;
    const wrap = $('cp-timer-wrap'), bar = $('cp-timer-bar'), label = $('cp-timer');
    wrap.classList.remove('low');
    const tick = () => {
      const rem = Math.max(0, timerDeadline - performance.now());
      label.textContent = String(Math.ceil(rem / 1000));
      bar.style.width = `${(rem / total) * 100}%`;
      if (rem <= 3000) wrap.classList.add('low');
      if (rem <= 0) { stopTimer(); cashOut(true); }
    };
    tick(); timerInterval = setInterval(tick, 100);
  }
  function stopTimer() {
    if (timerInterval !== null) { clearInterval(timerInterval); timerInterval = null; }
    $('cp-timer-wrap').classList.remove('low');
  }

  function cashOut(auto) {
    if (!checkpointOpen) return;
    stopTimer(); checkpointOpen = false; live = false;
    state.wallet += cashoutValue;
    state.pendingStake = 0;
    if (cashoutValue > state.bestWin) state.bestWin = cashoutValue;
    save();
    showResult(true, auto);
    send('reset');                           // game back to ready behind the panel (no lingering run)
    $('canvas').classList.add('dimmed');
  }

  function continueRun() {
    if (!checkpointOpen) return;
    stopTimer(); checkpointOpen = false;
    hide('checkpoint'); renderHud();
    sendUntilAck('resume');                  // unfreeze the bunny exactly where the panel caught it (watchdog guards against a lost resume)
    setBlocked(false);
  }

  function showResult(won, auto) {
    stopTimer(); resultOpen = true; setBlocked(true);
    const t = $('res-title');
    t.classList.toggle('win', won); t.classList.toggle('lose', !won);
    t.textContent = won ? 'YOU WON' : 'YOU LOST';
    $('res-amount').textContent = (won ? '+' : '-') + fmt(won ? cashoutValue : activeStake);
    $('res-sub').textContent = won
      ? `${LEVELS[level].name} • ${LEVELS[level].mult.toFixed(2)}x  •  ${ledgeText(ledges)}${auto ? '  •  AUTO CASH-OUT' : ''}`
      : (ledges > 0 ? `Fell at ${LEVELS[level].name} • ${ledgeText(ledges)}` : 'Fell at the first ledge');
    hide('hud'); hide('checkpoint'); show('result'); save(); renderMenu();
  }

  function playAgain() {
    resultOpen = false; hide('result'); show('menu'); renderMenu();
    $('canvas').classList.remove('dimmed');
  }

  function resetBalance() { state.wallet = START_BALANCE; state.stake = 0; state.bestWin = 0; save(); renderMenu(); }

  $('start-btn').addEventListener('click', startRun);
  $('cashout-btn').addEventListener('click', () => cashOut(false));
  $('continue-btn').addEventListener('click', continueRun);
  $('again-btn').addEventListener('click', playAgain);
  $('reset-btn').addEventListener('click', resetBalance);

  // ------------------------------------------------------------ diagnostics + self-heal
  // The mid-jump freeze has survived several plausible fixes, so stop guessing:
  // (a) surface every BB| event + watchdog state in a tiny on-screen console, and
  // (b) SELF-HEAL: while a staked run is live and no checkpoint/result is open, if the
  //     game goes completely silent (no BB| line) for >2s, assume the bunny is stuck
  //     and hammer 'resume' until the game acks — the watchdog makes this harmless if
  //     the game is actually fine.
  let lastEventAt = performance.now();
  function dbg(msg) {
    events.push(msg);
    if (events.length > 300) events.shift();
    lastEventAt = performance.now();
  }
  // every BB| line already flows through onLine -> lastEventAt heartbeat.
  // On-screen debug console: add ?debug=1 to the URL to see the last events live.
  if (/[?&]debug=1\b/.test(location.search)) {
    const dbgEl = document.createElement('pre');
    dbgEl.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:99999;max-height:32vh;overflow:auto;'
      + 'margin:0;padding:6px;background:rgba(0,0,0,.82);color:#7fff7f;font:10px/1.35 monospace;'
      + 'pointer-events:auto;white-space:pre-wrap;border-top:1px solid #0f0';
    (document.body || document.documentElement).appendChild(dbgEl);
    setInterval(() => {
      const snap = window.BBShell && window.BBShell.snapshot;
      dbgEl.textContent =
        'live:' + (snap ? snap.live : '?') + ' zone:' + (snap ? snap.level : '?') +
        ' cp:' + (snap ? snap.checkpointOpen : '?') + ' blocked:' + (snap ? snap.blocked : '?') +
        ' wd:' + (cmdWatchdog ? watchedCmd : 'off') + '\n' +
        events.slice(-14).join('\n');
    }, 400);
  }
  let healTries = 0;
  setInterval(() => {
    // Self-heal escalation: stuck mid-run with nothing open.
    // resume (gamePaused only) -> heal (also repairs image_speed + reactivates the
    // bunny, in case an Animation End fired mid-freeze and zeroed the animation)
    // -> reset (game's own gameReset) if even heal can't revive it.
    if (live && !checkpointOpen && !resultOpen && !cmdWatchdog &&
        performance.now() - lastEventAt > 2000) {
      const stuck = bbAckState && performance.now() - bbAckState.at < 8000;
      if (!stuck || healTries === 0) {
        dbg('SELF-HEAL: silence >2s while live -> resume');
        sendUntilAck('resume');
        healTries = 1;
      } else if (healTries === 1) {
        dbg('SELF-HEAL: still stuck -> heal (repair image_speed)');
        sendUntilAck('heal');
        healTries = 2;
      } else {
        dbg('SELF-HEAL: heal failed -> reset');
        send('reset');
        healTries = 0;
      }
    } else if (cmdWatchdog) {
      healTries = 0;
    }
  }, 1000);

  renderLadder(); renderMenu(); renderHud();

  window.BBShell = {
    onLine, send, events,
    get snapshot() { return { live, level, ledges, checkpointOpen, resultOpen, blocked, gameReady, wallet: state.wallet, activeStake, cashoutValue }; }
  };
})();
