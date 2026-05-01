/* ===== ANISAW ADVANCED VIDEO PLAYER v2 ===== */
(function() {
  const container = document.getElementById('player-container');
  const video = document.getElementById('main-video');
  if (!video || !container) return;

  const ANIME_UUID = container.dataset.animeUuid;
  const EPISODE_ID = container.dataset.episodeId;
  const SEASON_ID = container.dataset.seasonId;
  const NEXT_URL = container.dataset.nextUrl;
  const RESUME_TIME = parseInt(container.dataset.resumeTime || '0');

  const controls = document.getElementById('player-controls');
  const playBtn = document.getElementById('play-btn');
  const progressBar = document.getElementById('progress-bar');
  const progressFill = document.getElementById('progress-fill');
  const progressBuffered = document.getElementById('progress-buffered');
  const volSlider = document.getElementById('volume-slider');
  const volIcon = document.getElementById('volume-icon');
  const curTimeEl = document.getElementById('current-time');
  const durEl = document.getElementById('duration');
  const fsBtn = document.getElementById('fullscreen-btn');
  const lockBtn = document.getElementById('lock-btn');
  const pipBtn = document.getElementById('pip-btn');
  const autoNextToggle = document.getElementById('auto-next-toggle');
  const nextCountdown = document.getElementById('next-countdown');

  let isLocked = false, controlsTimer = null, autoNextTimer = null;
  let lastSaveTime = 0, isDragging = false;
  const isMobile = ('ontouchstart' in window) || (window.matchMedia('(pointer:coarse)').matches);

  // ===== RESUME PROMPT =====
  video.addEventListener('loadedmetadata', () => {
    if (durEl) durEl.textContent = fmt(video.duration);
    if (RESUME_TIME > 10 && RESUME_TIME < video.duration - 5) showResumePrompt();
  });

  function showResumePrompt() {
    const d = document.createElement('div');
    d.id = 'resume-prompt';
    d.style.cssText = 'position:absolute;bottom:80px;right:16px;background:rgba(0,0,0,.9);border:1px solid rgba(255,255,255,.15);border-radius:12px;padding:14px 18px;z-index:30;color:#fff;font-size:13px;backdrop-filter:blur(8px);animation:slideUp .3s ease';
    d.innerHTML = `<div style="margin-bottom:10px;font-weight:600">Resume from <span style="color:#3b82f6">${fmt(RESUME_TIME)}</span>?</div>
      <div style="display:flex;gap:8px">
        <button onclick="document.getElementById('main-video').currentTime=${RESUME_TIME};this.closest('#resume-prompt').remove()" style="background:#fff;color:#000;border:none;border-radius:6px;padding:7px 16px;font-size:12px;font-weight:700;cursor:pointer">▶ Resume</button>
        <button onclick="this.closest('#resume-prompt').remove()" style="background:rgba(255,255,255,.1);color:#fff;border:1px solid rgba(255,255,255,.2);border-radius:6px;padding:7px 14px;font-size:12px;cursor:pointer">Start Over</button>
      </div>`;
    container.appendChild(d);
    setTimeout(() => d.remove(), 9000);
  }

  // ===== PLAY/PAUSE =====
  function togglePlay() {
    if (video.paused) video.play();
    else video.pause();
  }

  video.addEventListener('play', () => { updatePlayBtn(true); scheduleHideControls(); });
  video.addEventListener('pause', () => { updatePlayBtn(false); showControls(); });
  video.addEventListener('ended', () => { updatePlayBtn(false); saveProgress(); onEnded(); });

  function updatePlayBtn(playing) {
    if (!playBtn) return;
    playBtn.innerHTML = playing
      ? `<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>`
      : `<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>`;
  }

  // ===== PROGRESS =====
  video.addEventListener('timeupdate', () => {
    if (isDragging || !video.duration) return;
    const pct = (video.currentTime / video.duration) * 100;
    if (progressFill) progressFill.style.width = pct + '%';
    if (curTimeEl) curTimeEl.textContent = fmt(video.currentTime);
    if (video.currentTime - lastSaveTime >= 10) { saveProgress(); lastSaveTime = video.currentTime; }
    if (pct >= 95 && NEXT_URL && autoNextToggle?.checked && !autoNextTimer) startAutoNext();
  });

  video.addEventListener('progress', () => {
    if (!progressBuffered || !video.duration || !video.buffered.length) return;
    progressBuffered.style.width = (video.buffered.end(video.buffered.length-1) / video.duration * 100) + '%';
  });

  // Progress drag
  if (progressBar) {
    const seek = (e) => {
      const rect = progressBar.getBoundingClientRect();
      const x = (e.touches ? e.touches[0].clientX : e.clientX) - rect.left;
      video.currentTime = Math.max(0, Math.min(1, x / rect.width)) * video.duration;
    };
    progressBar.addEventListener('mousedown', e => { isDragging = true; seek(e); });
    progressBar.addEventListener('touchstart', e => { isDragging = true; seek(e); }, {passive:true});
    document.addEventListener('mousemove', e => { if (isDragging) seek(e); });
    document.addEventListener('touchmove', e => { if (isDragging) seek(e); }, {passive:true});
    document.addEventListener('mouseup', () => { isDragging = false; });
    document.addEventListener('touchend', () => { isDragging = false; });
  }

  // ===== VOLUME =====
  if (volSlider) {
    volSlider.addEventListener('input', () => { video.volume = volSlider.value; video.muted = (volSlider.value == 0); updateVolIcon(); });
  }
  video.addEventListener('volumechange', updateVolIcon);
  if (volIcon) volIcon.addEventListener('click', () => { video.muted = !video.muted; if (!video.muted && video.volume === 0) { video.volume = 0.5; if (volSlider) volSlider.value = 0.5; } updateVolIcon(); });

  function updateVolIcon() {
    if (!volIcon) return;
    const v = video.muted ? 0 : video.volume;
    if (v === 0) volIcon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
    else if (v < 0.5) volIcon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
    else volIcon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
  }

  // ===== FULLSCREEN =====
  if (fsBtn) fsBtn.addEventListener('click', toggleFS);
  container.addEventListener('dblclick', e => { if (isLocked || e.target.closest('button,input,select')) return; toggleFS(); });

  function toggleFS() {
    document.fullscreenElement ? document.exitFullscreen() : container.requestFullscreen().catch(()=>{});
  }

  document.addEventListener('fullscreenchange', () => {
    const inFS = !!document.fullscreenElement;
    if (lockBtn) lockBtn.style.display = inFS && isMobile ? 'flex' : 'none';
    if (fsBtn) fsBtn.innerHTML = inFS
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>';
  });

  // ===== LOCK (mobile fullscreen) =====
  if (lockBtn) {
    lockBtn.style.display = 'none';
    lockBtn.addEventListener('click', () => {
      isLocked = !isLocked;
      lockBtn.style.background = isLocked ? 'rgba(59,130,246,.8)' : 'rgba(0,0,0,.6)';
      lockBtn.title = isLocked ? 'Locked - tap left to unlock' : 'Lock screen';
      if (controls) controls.style.pointerEvents = isLocked ? 'none' : '';
    });
  }

  // ===== CONTROLS VISIBILITY =====
  function showControls() {
    if (controls) { controls.classList.add('visible'); }
    clearTimeout(controlsTimer);
    if (!video.paused) scheduleHideControls();
  }
  function scheduleHideControls() {
    clearTimeout(controlsTimer);
    controlsTimer = setTimeout(() => { if (!video.paused && !isDragging) controls?.classList.remove('visible'); }, 3000);
  }
  container.addEventListener('mousemove', showControls);
  container.addEventListener('touchstart', showControls, {passive:true});

  // ===== CLICK: single = toggle controls + play, double = fullscreen =====
  let clickTimer = null;
  container.addEventListener('click', e => {
    if (e.target.closest('button,input,select,a,.progress-bar')) return;
    if (isLocked) { showUnlockHint(); return; }
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => { showControls(); togglePlay(); }, 220);
  });

  // ===== SEEK INDICATOR =====
  function showSeekIndicator(secs, x) {
    const el = document.createElement('div');
    const isLeft = x < container.clientWidth / 2;
    el.style.cssText = `position:absolute;${isLeft?'left:15%':'right:15%'};top:50%;transform:translateY(-50%);
      background:rgba(0,0,0,.7);color:#fff;padding:10px 14px;border-radius:50%;
      font-size:13px;font-weight:700;pointer-events:none;animation:seekFlash .7s forwards;z-index:20`;
    el.textContent = (secs < 0 ? '⏪' : '⏩') + ' ' + Math.abs(secs) + 's';
    container.appendChild(el);
    setTimeout(() => el.remove(), 700);
  }

  // ===== MOBILE: double-tap to seek =====
  let lastTap = 0, tapCount = 0, tapTimer = null;
  if (isMobile) {
    container.addEventListener('touchend', e => {
      if (e.target.closest('button,.progress-bar,input,select,a')) return;
      if (isLocked) { showUnlockHint(); return; }
      const now = Date.now();
      const rect = container.getBoundingClientRect();
      const x = e.changedTouches[0].clientX - rect.left;
      const timeSinceLast = now - lastTap;
      lastTap = now;
      if (timeSinceLast < 300 && timeSinceLast > 30) {
        // Double tap - seek
        clearTimeout(tapTimer);
        const secs = x < rect.width / 2 ? -10 : 10;
        video.currentTime = Math.max(0, Math.min(video.duration || 0, video.currentTime + secs));
        showSeekIndicator(secs, x);
      } else {
        // Single tap - show controls / toggle play after delay
        clearTimeout(tapTimer);
        tapTimer = setTimeout(() => {
          showControls();
          if (!e.target.closest('button,a')) togglePlay();
        }, 280);
      }
    }, { passive: true });
  }

  function showUnlockHint() {
    let h = document.getElementById('unlock-hint');
    if (!h) {
      h = document.createElement('div');
      h.id = 'unlock-hint';
      h.style.cssText = 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);background:rgba(0,0,0,.75);color:#fff;padding:10px 20px;border-radius:24px;font-size:13px;pointer-events:none;z-index:25';
      h.textContent = '🔒 Tap left side to unlock';
      container.appendChild(h);
    }
    h.style.opacity = '1';
    clearTimeout(h._t);
    h._t = setTimeout(() => { h.style.opacity = '0'; }, 1500);
  }

  // ===== PC KEYBOARD SHORTCUTS =====
  document.addEventListener('keydown', e => {
    if (['INPUT','TEXTAREA','SELECT'].includes(e.target.tagName)) return;
    if (isLocked) return;
    switch(e.key) {
      case ' ': case 'k': e.preventDefault(); togglePlay(); break;
      case 'ArrowRight': case 'l': e.preventDefault(); video.currentTime = Math.min(video.duration, video.currentTime+10); showSeekIndicator(10, 999); break;
      case 'ArrowLeft': case 'j': e.preventDefault(); video.currentTime = Math.max(0, video.currentTime-10); showSeekIndicator(-10, 0); break;
      case 'ArrowUp': e.preventDefault(); video.volume = Math.min(1, video.volume+0.1); if(volSlider) volSlider.value=video.volume; updateVolIcon(); break;
      case 'ArrowDown': e.preventDefault(); video.volume = Math.max(0, video.volume-0.1); if(volSlider) volSlider.value=video.volume; updateVolIcon(); break;
      case 'm': case 'M': video.muted = !video.muted; updateVolIcon(); break;
      case 'f': case 'F': toggleFS(); break;
      case 'Escape': if(isLocked) { isLocked=false; if(controls) controls.style.pointerEvents=''; } break;
    }
  });

  // ===== PIP =====
  if (pipBtn && document.pictureInPictureEnabled) {
    pipBtn.style.display = 'flex';
    pipBtn.addEventListener('click', () => {
      document.pictureInPictureElement ? document.exitPictureInPicture() : video.requestPictureInPicture().catch(()=>{});
    });
  }

  // ===== AUTO-NEXT =====
  function startAutoNext() {
    if (autoNextTimer || !NEXT_URL) return;
    if (!nextCountdown) return;
    let count = 5;
    nextCountdown.style.display = 'flex';
    nextCountdown.querySelector('.countdown-num').textContent = count;
    autoNextTimer = setInterval(() => {
      count--;
      if (nextCountdown) nextCountdown.querySelector('.countdown-num').textContent = count;
      if (count <= 0) { clearInterval(autoNextTimer); saveProgress(); window.location.href = NEXT_URL; }
    }, 1000);
  }

  window.cancelAutoNext = () => {
    clearInterval(autoNextTimer); autoNextTimer = null;
    if (nextCountdown) nextCountdown.style.display = 'none';
  };

  function onEnded() {
    if (NEXT_URL && autoNextToggle?.checked) startAutoNext();
  }

  // ===== LANGUAGE SWITCH =====
  window.switchLang = function(btn) {
    document.querySelectorAll('.lang-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const url = btn.dataset.url;
    const isEmbed = btn.dataset.embed === '1';
    const isYT = url.includes('youtube.com') || url.includes('youtu.be');
    const isBB = url.includes('bilibili');
    if (isEmbed || isYT || isBB) {
      let eu = url;
      if (url.includes('youtube.com/watch')) { const m=url.match(/[?&]v=([^&]+)/); if(m) eu='https://www.youtube.com/embed/'+m[1]+'?rel=0&autoplay=1'; }
      const pc = document.getElementById('player-container');
      if (pc) pc.innerHTML = `<div class="embed-player-wrap"><iframe class="embed-frame" src="${eu}" allowfullscreen allow="accelerometer;autoplay;clipboard-write;encrypted-media;gyroscope;picture-in-picture" frameborder="0"></iframe></div>`;
    } else {
      const t = video.currentTime;
      video.src = url; video.load(); video.currentTime = t; video.play().catch(()=>{});
    }
  };

  // ===== SAVE PROGRESS =====
  function saveProgress() {
    if (!ANIME_UUID || !EPISODE_ID || !video.duration) return;
    const lang = document.querySelector('.lang-btn.active')?.dataset.lang || 'Japanese';
    navigator.sendBeacon ? navigator.sendBeacon('/api/progress', new Blob([JSON.stringify({
      animeId: ANIME_UUID, episodeId: parseInt(EPISODE_ID),
      seasonId: parseInt(SEASON_ID||0),
      watchTime: Math.floor(video.currentTime),
      duration: Math.floor(video.duration),
      language: lang
    })], {type:'application/json'})) : fetch('/api/progress', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ animeId:ANIME_UUID, episodeId:parseInt(EPISODE_ID), seasonId:parseInt(SEASON_ID||0), watchTime:Math.floor(video.currentTime), duration:Math.floor(video.duration), language:lang }),
      keepalive: true
    }).catch(()=>{});
  }

  window.addEventListener('beforeunload', saveProgress);
  window.addEventListener('pagehide', saveProgress);

  // ===== FORMAT TIME =====
  function fmt(s) {
    if (!s || isNaN(s)) return '0:00';
    const m = Math.floor(s/60), sec = Math.floor(s%60);
    return m + ':' + String(sec).padStart(2,'0');
  }

  // ===== CSS ANIMATION =====
  const style = document.createElement('style');
  style.textContent = `
    @keyframes seekFlash{0%{opacity:1;transform:translateY(-50%) scale(1.3)}100%{opacity:0;transform:translateY(-50%) scale(.8)}}
    @keyframes slideUp{from{transform:translateY(20px);opacity:0}to{transform:translateY(0);opacity:1}}
  `;
  document.head.appendChild(style);

  // Initial volume icon
  updateVolIcon();
  showControls();

})();
