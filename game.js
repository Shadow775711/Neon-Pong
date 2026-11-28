/* =========================================================================
   NEON PONG — vanilla JS game engine (HTML5 Canvas 2D)
   No external libraries, no assets. Procedural graphics + Web Audio sounds.
   ========================================================================= */
'use strict';

(function () {
  const canvas = document.getElementById('game-canvas');
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;

  /* ----------------------------------------------------------------------
     Configuration
  ---------------------------------------------------------------------- */
  const CFG = {
    winScore: 7,
    paddleW: 14,
    paddleH: 90,
    paddleSpeed: 520,        // px / second
    ballR: 11,
    ballStartSpeed: 380,     // px / second
    ballSpeedInc: 22,        // added per paddle hit
    maxBallSpeed: 720,
    minVX: 190,              // keep a horizontal component (no near-vertical)
    maxAngle: 0.72,          // max reflect angle in radians (~41deg)
    maxTrail: 14,
    substeps: 8,             // collision substeps (tunneling guard)
    aiReaction: 0.06,        // seconds of AI prediction lead
  };

  const DIFFICULTY = {
    easy:   { error: 55, speed: 360, react: 0.16, jitter: 0.5 },
    normal: { error: 26, speed: 460, react: 0.09, jitter: 0.25 },
    hard:   { error: 10, speed: 560, react: 0.04, jitter: 0.08 },
  };

  const MODE = {
    single: { p2Human: false },
    double: { p2Human: true },
  };

  /* ----------------------------------------------------------------------
     State machine
  ---------------------------------------------------------------------- */
  const State = {
    MENU: 'menu',
    SERVE: 'serve',   // countdown / awaiting serve
    PLAY: 'play',
    PAUSED: 'paused',
    GAMEOVER: 'gameover',
  };

  let state = State.MENU;
  let mode = 'single';
  let difficulty = 'easy';
  let score = [0, 0];
  let winScore = CFG.winScore;

  /* ----------------------------------------------------------------------
     Entities
  ---------------------------------------------------------------------- */
  const left = { x: 26, y: H / 2 - CFG.paddleH / 2, target: H / 2 - CFG.paddleH / 2 };
  const right = { x: W - 26 - CFG.paddleW, y: H / 2 - CFG.paddleH / 2, target: H / 2 - CFG.paddleH / 2 };

  const ball = {
    x: W / 2, y: H / 2, vx: 0, vy: 0, r: CFG.ballR,
    speed: CFG.ballStartSpeed,
    trail: [],
    spin: 0,
  };

  const particles = [];

  /* countdown / shake */
  let countdown = 0;
  let countdownNum = 3;
  let shake = 0;
  let shakeX = 0, shakeY = 0;

  /* ----------------------------------------------------------------------
     Input
  ---------------------------------------------------------------------- */
  const keys = { w: false, s: false, up: false, down: false };
  const pressed = {}; // edge detection

  const GAME_KEYS = ['w', 'a', 's', 'd', 'arrowup', 'arrowdown', ' ', 'r', 'm', 'p', 'escape'];

  window.addEventListener('keydown', function (e) {
    const k = e.key.toLowerCase();
    // Prevent page scrolling for gameplay keys
    if (GAME_KEYS.includes(k)) {
      e.preventDefault();
    }

    if (pressed[k] === false) pressed[k] = true;
    // held keys (paddle movement) — set true on press, false on keyup
    if (keys[k] !== undefined) keys[k] = true;

    // audio init on first interaction
    if (!AudioEngine.ctx) AudioEngine.init();

    if (state === State.MENU) {
      if (k === ' ') startGame();
      return;
    }
    if (state === State.GAMEOVER) {
      if (k === 'r') startGame();
      return;
    }
    if (state === State.PAUSED) {
      if (k === 'p' || k === 'escape') resume();
      return;
    }
    if (state === State.PLAY) {
      if (k === 'p' || k === 'escape') togglePause();
      if (k === 'r') startGame();
      if (k === ' ') serveNow();
    }
    if (state === State.SERVE) {
      if (k === ' ') serveNow();
    }
  });

  window.addEventListener('keyup', function (e) {
    const k = e.key.toLowerCase();
    if (keys[k] !== undefined) keys[k] = false;
  });

  /* ----------------------------------------------------------------------
     Audio (Web Audio API — procedural, starts after first gesture)
  ---------------------------------------------------------------------- */
  const AudioEngine = {
    ctx: null,
    muted: false,
    master: null,

    init: function () {
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        this.ctx = new AC();
        this.master = this.ctx.createGain();
        this.master.gain.value = 0.5;
        this.master.connect(this.ctx.destination);
      } catch (err) {
        this.ctx = null;
        console.warn('Audio unavailable:', err);
      }
    },

    resume: function () {
      if (this.ctx && this.ctx.state === 'suspended') { try { this.ctx.resume(); } catch (e) {} }
    },

    tone: function (freq, dur, type, gain, when) {
      if (!this.ctx || this.muted) return;
      try {
        const t0 = this.ctx.currentTime + (when || 0);
        const osc = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        osc.type = type || 'square';
        osc.frequency.setValueAtTime(freq, t0);
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.exponentialRampToValueAtTime(gain || 0.4, t0 + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
        osc.connect(g).connect(this.master);
        osc.start(t0);
        osc.stop(t0 + dur + 0.02);
      } catch (e) { /* ignore audio failures */ }
    },

    sfxPaddle: function () { this.tone(420 + Math.random() * 120, 0.09, 'square', 0.35); },
    sfxWall:   function () { this.tone(260, 0.07, 'triangle', 0.28); },
    sfxScore:  function () {
      if (!this.ctx || this.muted) return;
      // short descending arpeggio
      [0, 0.07, 0.14].forEach((d, i) => this.tone(300 - i * 80, 0.18, 'sawtooth', 0.3, d));
    },
    sfxCountdown: function (n) { this.tone(520, 0.12, 'square', 0.3); },
    sfxReady:   function () {
      [0, 0.09, 0.18].forEach((d, i) => this.tone(330 + i * 110, 0.16, 'square', 0.32, d));
    },
    sfxVictory: function () {
      const seq = [0, 0.12, 0.24, 0.36, 0.48];
      seq.forEach((d, i) => this.tone(440 * Math.pow(2, i / 4), 0.22, 'square', 0.32, d));
    },
    toggle: function () {
      this.muted = !this.muted;
      if (this.master) {
        this.master.gain.value = this.muted ? 0 : 0.5;
      }
    },
  };

  /* ----------------------------------------------------------------------
     Game flow
  ---------------------------------------------------------------------- */
  function resetBall() {
    ball.x = W / 2;
    ball.y = H / 2;
    ball.r = CFG.ballR;
    ball.speed = CFG.ballStartSpeed;
    ball.trail = [];
    ball.spin = 0;
    const dir = Math.random() < 0.5 ? 1 : -1;
    const ang = (Math.random() - 0.5) * 0.6;
    ball.vx = dir * ball.speed * Math.cos(ang);
    ball.vy = ball.speed * Math.sin(ang);
    state = State.SERVE;
    countdown = 0;
    countdownNum = 3;
  }

  function serveNow() {
    // launch toward the loser's side, angle based on last hit
    const dir = score[0] >= score[1] ? -1 : 1;
    const ang = (Math.random() - 0.5) * 0.5;
    ball.vx = dir * ball.speed * Math.cos(ang);
    ball.vy = ball.speed * Math.sin(ang);
    state = State.PLAY;
  }

  function startGame() {
    AudioEngine.resume();
    score = [0, 0];
    left.y = left.target = H / 2 - CFG.paddleH / 2;
    right.y = right.target = H / 2 - CFG.paddleH / 2;
    resetBall();
    hideAll();
    document.getElementById('hud').classList.remove('hidden');
    updateScoreUI();
    state = State.SERVE;
    countdown = 0;
    countdownNum = 3;
  }

  function togglePause() {
    if (state === State.PLAY) {
      state = State.PAUSED;
      show('pause-overlay');
    } else if (state === State.PAUSED) {
      resume();
    }
  }

  function resume() {
    state = State.PLAY;
    hideAll();
  }

  function updateScoreUI() {
    document.getElementById('score-1').textContent = score[0];
    document.getElementById('score-2').textContent = score[1];
  }

  function endGame() {
    state = State.GAMEOVER;
    const p1Wins = score[0] >= winScore;
    document.getElementById('winner-title').textContent =
      (mode === 'single' && p1Wins) ? 'YOU WIN' :
      (mode === 'single') ? 'CPU WINS' :
      (p1Wins ? 'PLAYER 1 WINS' : 'PLAYER 2 WINS');
    document.getElementById('winner-score').textContent =
      'First to ' + winScore + ' — final: ' + score[0] + ' — ' + score[1];
    AudioEngine.sfxVictory();
    show('gameover-overlay');
  }

  function hideAll() {
    document.getElementById('menu').classList.add('hidden');
    document.getElementById('pause-overlay').classList.add('hidden');
    document.getElementById('gameover-overlay').classList.add('hidden');
  }
  function show(id) {
    hideAll();
    document.getElementById(id).classList.remove('hidden');
  }

  /* ----------------------------------------------------------------------
     Particles
  ---------------------------------------------------------------------- */
  function burst(x, y, color, count) {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 60 + Math.random() * 220;
      particles.push({
        x, y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp,
        life: 1, r: 2 + Math.random() * 3,
        color,
      });
    }
  }

  /* ----------------------------------------------------------------------
     Physics step (delta-time, clamped, sub-stepped)
  ---------------------------------------------------------------------- */
  function step(dt) {
    // paddles
    if (keys.w) left.y -= CFG.paddleSpeed * dt;
    if (keys.s) left.y += CFG.paddleSpeed * dt;
    if (keys.up) right.y -= CFG.paddleSpeed * dt;
    if (keys.down) right.y += CFG.paddleSpeed * dt;
    clampPaddle(left);
    clampPaddle(right);

    // ball sub-stepping for tunneling safety
    const steps = CFG.substeps;
    const subDt = dt / steps;
    for (let i = 0; i < steps; i++) {
      const prevX = ball.x, prevY = ball.y;
      ball.x += ball.vx * subDt;
      ball.y += ball.vy * subDt;

      // left/right edges score (not reflect) — this is how points are made
      if (ball.x - ball.r <= 0 && ball.vx < 0) handleScore(1);
      else if (ball.x + ball.r >= W && ball.vx > 0) handleScore(0);
      if (ball.y - ball.r <= 0) { ball.y = ball.r; ball.vy = Math.abs(ball.vy); AudioEngine.sfxWall(); }
      if (ball.y + ball.r >= H) { ball.y = H - ball.r; ball.vy = -Math.abs(ball.vy); AudioEngine.sfxWall(); }

      // left paddle (human or AI)
      if (ball.vx > 0 && collidePaddle(left)) hitPaddle(left, 1);
      // right paddle
      if (ball.vx < 0 && collidePaddle(right)) hitPaddle(right, -1);

      // if position barely changed this substep, stop (avoid micro-jitter)
      if (Math.abs(ball.x - prevX) < 0.01 && Math.abs(ball.y - prevY) < 0.01) break;
    }

    // trail
    ball.trail.push({ x: ball.x, y: ball.y });
    if (ball.trail.length > CFG.maxTrail) ball.trail.shift();

    // particles fade
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= 0.94; p.vy *= 0.94;
      p.life -= dt * 1.8;
      if (p.life <= 0) particles.splice(i, 1);
    }

    if (shake > 0) {
      shake -= dt * 90;
      shakeX = (Math.random() - 0.5) * shake * 2;
      shakeY = (Math.random() - 0.5) * shake * 2;
    } else { shakeX = 0; shakeY = 0; }
  }

  function clampPaddle(p) {
    if (p.y < 0) { p.y = 0; p.target = 0; }
    if (p.y + CFG.paddleH > H) { p.y = H - CFG.paddleH; p.target = H - CFG.paddleH; }
  }

  function collidePaddle(p) {
    const half = CFG.paddleH / 2;
    const withinX = Math.abs(ball.x - (p.x + CFG.paddleW / 2)) < (CFG.paddleW / 2 + ball.r);
    const withinY = Math.abs(ball.y - (p.y + half)) < (half + ball.r);
    return withinX && withinY;
  }

  function hitPaddle(p, sign) {
    // push ball out so it doesn't get stuck inside
    const center = p.y + CFG.paddleH / 2;
    if (sign > 0) ball.x = p.x + CFG.paddleW / 2 + ball.r;
    else ball.x = p.x - CFG.paddleW / 2 - ball.r;

    // contact offset -> reflect angle
    const rel = (ball.y - center) / (CFG.paddleH / 2);   // -1 .. 1
    const angle = rel * CFG.maxAngle;
    ball.speed = Math.min(ball.speed + CFG.ballSpeedInc, CFG.maxBallSpeed);
    ball.vx = sign * ball.speed * Math.cos(angle);
    ball.vy = ball.speed * Math.sin(angle) + ball.spin * 40;

    // avoid repetitive trajectories: re-randomize spin each hit
    ball.spin = (Math.random() - 0.5) * 1.6;

    // ensure a minimum horizontal component
    const targetSpeed = Math.max(ball.speed, CFG.minVX / Math.cos(CFG.maxAngle));
    ball.speed = Math.max(ball.speed, targetSpeed);
    ball.vx = sign * ball.speed * Math.cos(angle);
    ball.vy = ball.speed * Math.sin(angle);

    burst(ball.x, ball.y, sign > 0 ? '#00f0ff' : '#ff2d95', 12);
    AudioEngine.sfxPaddle();
  }

  function handleScore(side) {
    score[side]++;
    updateScoreUI();
    burst(side === 0 ? 20 : W - 20, ball.y, side === 0 ? '#00f0ff' : '#ff2d95', 30);
    AudioEngine.sfxScore();
    shake = 1;
    if (score[side] >= winScore) { endGame(); return; }
    resetBall();
  }

  /* ----------------------------------------------------------------------
     AI
  ---------------------------------------------------------------------- */
  function updateAI(dt) {
    const cfg = DIFFICULTY[difficulty];
    if (state !== State.PLAY) return;

    let target = ball.y;

    // predict landing position
    if (ball.vx > 0) {
      let remX = right.x - ball.x;
      let yy = ball.y; let vx = ball.vx; let vy = ball.vy;
      const step = 4;
      let guard = 0;
      while (remX > 0 && guard < 600) {
        const nx = ball.x + vx * step / 1000;
        const ny = ball.y + vy * step / 1000;
        if (nx >= W || ny <= 0 || ny >= H) { vy = -vy; }
        remX -= vx * step / 1000;
        yy = ny; vx = ball.vx;
        guard++;
      }
      target = yy;
    }

    // add reaction error (beatable) and jitter
    target += (Math.random() - 0.5) * cfg.error;
    target += Math.sin(performance.now() / 200) * cfg.jitter * 8;

    const paddleCenter = right.y + CFG.paddleH / 2;
    const diff = target - paddleCenter;
    const deadZone = 14;
    if (Math.abs(diff) > deadZone) {
      right.target = paddleCenter + Math.max(-deadZone, Math.min(deadZone, diff));
      right.y += Math.sign(diff) * CFG.paddleSpeed * dt;
    } else {
      right.target = right.y;
    }
  }

  /* ----------------------------------------------------------------------
     Rendering
  ---------------------------------------------------------------------- */
  function drawGrid() {
    ctx.save();
    ctx.strokeStyle = 'rgba(0,240,255,0.05)';
    ctx.lineWidth = 1;
    const g = 40;
    for (let x = 0; x <= W; x += g) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
    }
    for (let y = 0; y <= H; y += g) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    }
    ctx.restore();
  }

  function drawCenterLine(t) {
    ctx.save();
    ctx.strokeStyle = 'rgba(234,255,255,0.28)';
    ctx.lineWidth = 3;
    ctx.setLineDash([12, 16]);
    ctx.lineDashOffset = -t * 40 % 28;
    ctx.beginPath();
    ctx.moveTo(W / 2, 0);
    ctx.lineTo(W / 2, H);
    ctx.stroke();
    ctx.restore();
  }

  function drawPaddle(p, color) {
    ctx.save();
    ctx.shadowColor = color;
    ctx.shadowBlur = 22;
    ctx.fillStyle = color;
    const rx = p.x, ry = p.y, rw = CFG.paddleW, rh = CFG.paddleH;
    roundRect(rx, ry, rw, rh, 6);
    ctx.fill();
    ctx.restore();
  }

  function drawBall() {
    // trail
    for (let i = 0; i < ball.trail.length; i++) {
      const t = ball.trail[i];
      const a = i / ball.trail.length;
      ctx.save();
      ctx.globalAlpha = a * 0.5;
      ctx.fillStyle = '#eaffff';
      ctx.beginPath();
      ctx.arc(t.x, t.y, ball.r * a, 0, Math.PI * 2);
      ctx.shadowColor = '#eaffff';
      ctx.shadowBlur = 12;
      ctx.fill();
      ctx.restore();
    }

    ctx.save();
    ctx.fillStyle = '#eaffff';
    ctx.shadowColor = '#ffffff';
    ctx.shadowBlur = 24;
    ctx.beginPath();
    ctx.arc(ball.x, ball.y, ball.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawParticles(dt) {
    for (const p of particles) {
      ctx.save();
      ctx.globalAlpha = Math.max(0, p.life);
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  function roundRect(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawCountdown() {
    if (state === State.SERVE) {
      ctx.save();
      ctx.font = 'bold 96px "Courier New", monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#eaffff';
      ctx.shadowColor = '#00f0ff';
      ctx.shadowBlur = 24;
      ctx.fillText(countdownNum, W / 2, H / 2);
      ctx.restore();
    }
  }

  function render(t) {
    ctx.save();
    ctx.clearRect(0, 0, W, H);

    ctx.translate(shakeX, shakeY);

    drawGrid();
    drawCenterLine(t);

    if (state !== State.MENU) {
      drawPaddle(left, '#00f0ff');
      drawPaddle(right, '#ff2d95');
      drawBall();
      drawParticles(0);
    }

    drawCountdown();

    ctx.restore();
  }

  /* ----------------------------------------------------------------------
     Main loop
  ---------------------------------------------------------------------- */
  let last = performance.now();

  function loop(now) {
    let dt = (now - last) / 1000;
    last = now;
    // clamp large deltas (tab switch / long idle)
    if (dt > 0.05) dt = 0.05;
    if (dt <= 0) dt = 1 / 60;
    if (window.__DBG) window.__dbg = { state: state, score: score.slice() };
    if (state === State.PLAY) {
      updateAI(dt);
      step(dt);
    } else if (state === State.SERVE) {
      // countdown
      AudioEngine.resume();
      countdown += dt;
      if (countdown >= 1.8) { countdown = 1.8; launchServe(); }
    }

    render(now / 1000);
    requestAnimationFrame(loop);
  }

  function launchServe() {
    countdown = 0;
    if (state === State.SERVE) {
      state = State.PLAY;
      serveNow();
    }
  }

  /* ----------------------------------------------------------------------
     UI wiring
  ---------------------------------------------------------------------- */
  function wireUI() {
    // mode segments
    document.querySelectorAll('#mode-seg .seg-btn').forEach(function (b) {
      b.addEventListener('click', function () {
        document.querySelectorAll('#mode-seg .seg-btn').forEach(function (x) { x.classList.remove('selected'); });
        b.classList.add('selected');
        mode = b.getAttribute('data-mode');
        document.getElementById('difficulty-section').classList.toggle('hidden', mode !== 'single');
      });
    });

    // difficulty segments
    document.querySelectorAll('#difficulty-seg .seg-btn').forEach(function (b) {
      b.addEventListener('click', function () {
        document.querySelectorAll('#difficulty-seg .seg-btn').forEach(function (x) { x.classList.remove('selected'); });
        b.classList.add('selected');
        difficulty = b.getAttribute('data-diff');
      });
    });

    document.getElementById('btn-start').addEventListener('click', startGame);
    document.getElementById('btn-resume').addEventListener('click', resume);
    document.getElementById('btn-restart-pause').addEventListener('click', startGame);
    document.getElementById('btn-quit-pause').addEventListener('click', function () {
      hideAll();
      document.getElementById('hud').classList.add('hidden');
      show('menu');
    });

    document.getElementById('btn-rematch').addEventListener('click', startGame);
    document.getElementById('btn-changediff').addEventListener('click', function () {
      const order = ['easy', 'normal', 'hard'];
      const idx = order.indexOf(difficulty);
      difficulty = order[(idx + 1) % order.length];
      show('menu');
      document.querySelectorAll('#difficulty-seg .seg-btn').forEach(function (b) {
        b.classList.toggle('selected', b.getAttribute('data-diff') === difficulty);
      });
    });
    document.getElementById('btn-quit').addEventListener('click', function () {
      hideAll();
      document.getElementById('hud').classList.add('hidden');
      show('menu');
    });

    // mute button via M key already handled; add visible button too
    const muteBtn = document.createElement('button');
    muteBtn.id = 'mute-btn';
    muteBtn.className = 'btn';
    muteBtn.textContent = '🔊 SOUND';
    muteBtn.style.width = 'auto';
    muteBtn.style.display = 'inline-block';
    muteBtn.addEventListener('click', function () { AudioEngine.toggle(); updateMuteUI(); });
    document.getElementById('game-canvas').appendChild(muteBtn);
    updateMuteUI();
  }

  function updateMuteUI() {
    const b = document.getElementById('mute-btn');
    if (b) b.textContent = AudioEngine.muted ? '🔇 MUTED' : '🔊 SOUND';
  }

  /* ----------------------------------------------------------------------
     Boot
  ---------------------------------------------------------------------- */
  wireUI();
  requestAnimationFrame(loop);

})();
