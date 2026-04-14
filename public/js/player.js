/* ===== ANISAW VIDEO PLAYER ===== */
(function() {
  const video = document.getElementById('main-video');
  if (!video) return;

  const container = document.getElementById('player-container');
  const controls = document.getElementById('player-controls');
  const playBtn = document.getElementById('play-btn');
  const progressBar = document.getElementById('progress-bar');
  const progressFill = document.getElementById('progress-fill');
  const progressBuffered = document.getElementById('progress-buffered');
  const volumeSlider = document.getElementById('volume-slider');
  const volumeIcon = document.getElementById('volume-icon');
  const currentTimeEl = document.getElementById('current-time');
  const durationEl = document.getElementById('duration');
  const fullscreenBtn = document.getElementById('fullscreen-btn');
  const lockBtn = document.getElementById('lock-btn');
  const settingsBtn = document.getElementById('settings-btn');
  const qualityMenu = document.getElementById('quality-menu');
  const autoNextToggle = document.getElementById('auto-next-toggle');
  const nextCountdown = document.getElementById('next-countdown');

  const ANIME_UUID = container?.dataset.animeUuid;
  const EPISODE_ID = container?.dataset.episodeId;
  const SEASON_ID = container?.dataset.seasonId;
  const NEXT_EP_URL = container?.dataset.nextUrl;
  const RESUME_TIME = parseInt(container?.dataset.resumeTime || '0');

  let isLocked = false;
  let controlsTimer = null;
  let isMobile = window.matchMedia('(pointer: coarse)').matches;
  let autoNextTimer = null;
  let lastSaveTime = 0;

  // Resume playback
  video.addEventListener('loadedmetadata', () => {
    if (RESUME_TIME > 10 && RESUME_TIME < video.duration - 10) {
      showResumePrompt(RESUME_TIME);
    }
    durationEl && (durationEl.textContent = formatTime(video.duration));
  });

  // Resume prompt
  function showResumePrompt(time) {
    const prompt = document.createElement('div');
    prompt.id = 'resume-prompt';
    prompt.style.cssText = 'position:absolute;bottom:80px;right:16px;background:rgba(0,0,0,.85);border:1px solid rgba(255,255,255,.15);border-radius:10px;padding:14px 18px;z-index:20;color:#fff;font-size:13px;backdrop-filter:blur(8px)';
    prompt.innerHTML = `<div style="margin-bottom:10px">Resume from <strong>${formatTime(time)}</strong>?</div>
      <div style="display:flex;gap:8px">
        <button onclick="document.getElementById('main-video').currentTime=${time};this.closest('#resume-prompt').remove()" style="background:#fff;color:#000;border:none;border-radius:6px;padding:6px 14px;font-size:12px;font-weight:600;cursor:pointer">Resume</button>
        <button onclick="this.closest('#resume-prompt').remove()" style="background:rgba(255,255,255,.1);color:#fff;border:1px solid rgba(255,255,255,.2);border-radius:6px;padding:6px 14px;font-size:12px;cursor:pointer">Start Over</button>
      </div>`;
    container.appendChild(prompt);
    setTimeout(() => prompt.remove(), 8000);
  }

  // Play/Pause
  function togglePlay() {
    if (isLocked) return;
    video.paused ? video.play() : video.pause();
  }

  video.addEventListener('play', () => { updatePlayBtn(true); });
  video.addEventListener('pause', () => { updatePlayBtn(false); });
  video.addEventListener('ended', () => { updatePlayBtn(false); onVideoEnded(); });

  function updatePlayBtn(playing) {
    if (!playBtn) return;
    playBtn.innerHTML = playing
      ? `<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>`
      : `<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>`;
  }

  // Progress
  video.addEventListener('timeupdate', () => {
    if (!progressFill || !video.duration) return;
    const pct = (video.currentTime / video.duration) * 100;
    progressFill.style.width = pct + '%';
    currentTimeEl && (currentTimeEl.textContent = formatTime(video.currentTime));

    // Auto-save every 10s
    if (video.currentTime - lastSaveTime >= 10) {
      saveProgress();
      lastSaveTime = video.currentTime;
    }

    // Auto-next countdown at 95%
    if (pct >= 95 && NEXT_EP_URL && autoNextToggle?.checked) {
      startAutoNext();
    }
  });

  video.addEventListener('progress', () => {
    if (!progressBuffered || !video.duration || !video.buffered.length) return;
    const buffered = video.buffered.end(video.buffered.length - 1);
    progressBuffered.style.width = (buffered / video.duration * 100) + '%';
  });

  // Progress bar click/drag
  if (progressBar) {
    let dragging = false;
    function seekTo(e) {
      const rect = progressBar.getBoundingClientRect();
      const x = (e.touches ? e.touches[0].clientX : e.clientX) - rect.left;
      const pct = Math.max(0, Math.min(1, x / rect.width));
      video.currentTime = pct * video.duration;
    }
    progressBar.addEventListener('mousedown', e => { dragging = true; seekTo(e); });
    progressBar.addEventListener('touchstart', e => { dragging = true; seekTo(e); });
    document.addEventListener('mousemove', e => { if (dragging) seekTo(e); });
    document.addEventListener('touchmove', e => { if (dragging) seekTo(e); });
    document.addEventListener('mouseup', () => { dragging = false; });
    document.addEventListener('touchend', () => { dragging = false; });
  }

  // Volume
  if (volumeSlider) {
    volumeSlider.addEventListener('input', () => {
      video.volume = volumeSlider.value;
      video.muted = (video.volume === 0);
      updateVolumeIcon();
    });
    video.addEventListener('volumechange', updateVolumeIcon);
  }

  function updateVolumeIcon() {
    if (!volumeIcon) return;
    const v = video.volume;
    if (video.muted || v === 0) volumeIcon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';
    else if (v < 0.5) volumeIcon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
    else volumeIcon.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>';
  }

  // Mute toggle
  if (volumeIcon) {
    volumeIcon.addEventListener('click', () => {
      video.muted = !video.muted;
      if (!video.muted && video.volume === 0) { video.volume = 0.5; if (volumeSlider) volumeSlider.value = 0.5; }
      updateVolumeIcon();
    });
  }

  // Fullscreen
  if (fullscreenBtn) {
    fullscreenBtn.addEventListener('click', toggleFullscreen);
  }

  function toggleFullscreen() {
    if (!document.fullscreenElement) {
      container.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen();
    }
  }

  document.addEventListener('fullscreenchange', () => {
    const inFS = !!document.fullscreenElement;
    if (lockBtn) lockBtn.style.display = inFS && isMobile ? 'flex' : 'none';
    updateFullscreenBtn(inFS);
  });

  function updateFullscreenBtn(inFS) {
    if (!fullscreenBtn) return;
    fullscreenBtn.innerHTML = inFS
      ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3"/></svg>`
      : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>`;
  }

  // Lock button (mobile fullscreen)
  if (lockBtn) {
    lockBtn.style.display = 'none';
    lockBtn.addEventListener('click', () => {
      isLocked = !isLocked;
      lockBtn.innerHTML = isLocked
        ? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`
        : `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>`;
      lockBtn.style.opacity = isLocked ? '1' : '0.6';
      if (controls) controls.style.pointerEvents = isLocked ? 'none' : '';
    });
  }

  // Show/hide controls
  function showControls() {
    if (controls) controls.classList.add('visible');
    clearTimeout(controlsTimer);
    if (!video.paused) controlsTimer = setTimeout(hideControls, 3000);
  }
  function hideControls() {
    if (isLocked) return;
    if (controls) controls.classList.remove('visible');
  }

  container?.addEventListener('mousemove', showControls);
  container?.addEventListener('touchstart', showControls);
  video.addEventListener('pause', showControls);
  video.addEventListener('play', () => { controlsTimer = setTimeout(hideControls, 3000); });

  // Single click = show/hide controls
  // Double click = fullscreen (PC) or seek (mobile)
  let clickTimer = null;
  container?.addEventListener('click', e => {
    if (isLocked) { showUnlockHint(); return; }
    if (e.target.closest('button, .progress-bar, select, input')) return;
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => { showControls(); togglePlay(); }, 200);
  });

  container?.addEventListener('dblclick', e => {
    clearTimeout(clickTimer);
    if (isLocked) return;
    if (!isMobile) { toggleFullscreen(); return; }
    // Mobile: seek based on left/right half
    const rect = container.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (x < rect.width / 2) seek(-10);
    else seek(10);
  });

  function showUnlockHint() {
    let hint = document.getElementById('unlock-hint');
    if (!hint) {
      hint = document.createElement('div');
      hint.id = 'unlock-hint';
      hint.style.cssText = 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);background:rgba(0,0,0,.7);color:#fff;padding:10px 20px;border-radius:24px;font-size:13px;pointer-events:none;';
      hint.textContent = '🔒 Tap left side to unlock';
      container.appendChild(hint);
    }
    hint.style.opacity = '1';
    clearTimeout(hint._t);
    hint._t = setTimeout(() => { hint.style.opacity = '0'; }, 1500);
  }

  // Seek function with flash indicator
  function seek(seconds) {
    video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + seconds));
    const flash = document.createElement('div');
    flash.style.cssText = `position:absolute;${seconds<0?'left:15%':'right:15%'};top:50%;transform:translateY(-50%);background:rgba(0,0,0,.6);color:#fff;padding:12px 16px;border-radius:50%;font-size:14px;font-weight:700;animation:fadeFlash .8s forwards;pointer-events:none;`;
    flash.textContent = seconds < 0 ? '⏪ 10s' : '10s ⏩';
    container.appendChild(flash);
    setTimeout(() => flash.remove(), 800);
  }

  // Keyboard shortcuts
  document.addEventListener('keydown', e => {
    if (['INPUT','TEXTAREA','SELECT'].includes(e.target.tagName)) return;
    if (isLocked) return;
    switch(e.key) {
      case ' ': case 'k': e.preventDefault(); togglePlay(); break;
      case 'ArrowRight': e.preventDefault(); seek(10); break;
      case 'ArrowLeft': e.preventDefault(); seek(-10); break;
      case 'ArrowUp': e.preventDefault(); video.volume = Math.min(1, video.volume + 0.1); if (volumeSlider) volumeSlider.value = video.volume; updateVolumeIcon(); break;
      case 'ArrowDown': e.preventDefault(); video.volume = Math.max(0, video.volume - 0.1); if (volumeSlider) volumeSlider.value = video.volume; updateVolumeIcon(); break;
      case 'm': video.muted = !video.muted; updateVolumeIcon(); break;
      case 'f': toggleFullscreen(); break;
      case 'l': seek(10); break;
      case 'j': seek(-10); break;
    }
  });

  // Mobile touch gestures (double tap seek)
  let lastTap = 0;
  container?.addEventListener('touchend', e => {
    if (isLocked && !e.target.closest('#lock-btn')) { showUnlockHint(); return; }
    const now = Date.now();
    if (now - lastTap < 300) {
      clearTimeout(clickTimer);
      const rect = container.getBoundingClientRect();
      const x = e.changedTouches[0].clientX - rect.left;
      seek(x < rect.width / 2 ? -10 : 10);
    }
    lastTap = now;
  });

  // Quality/settings menu
  if (settingsBtn && qualityMenu) {
    settingsBtn.addEventListener('click', e => {
      e.stopPropagation();
      qualityMenu.style.display = qualityMenu.style.display === 'block' ? 'none' : 'block';
    });
    document.addEventListener('click', () => { qualityMenu.style.display = 'none'; });
  }

  // Picture-in-Picture
  const pipBtn = document.getElementById('pip-btn');
  if (pipBtn && document.pictureInPictureEnabled) {
    pipBtn.style.display = 'flex';
    pipBtn.addEventListener('click', () => {
      if (document.pictureInPictureElement) document.exitPictureInPicture();
      else video.requestPictureInPicture().catch(() => {});
    });
  }

  // Auto-next episode
  function startAutoNext() {
    if (autoNextTimer || !NEXT_EP_URL) return;
    if (!nextCountdown) return;
    let count = 5;
    nextCountdown.style.display = 'flex';
    nextCountdown.querySelector('.countdown-num').textContent = count;
    autoNextTimer = setInterval(() => {
      count--;
      nextCountdown.querySelector('.countdown-num').textContent = count;
      if (count <= 0) {
        clearInterval(autoNextTimer);
        saveProgress();
        window.location.href = NEXT_EP_URL;
      }
    }, 1000);
  }

  window.cancelAutoNext = function() {
    clearInterval(autoNextTimer);
    autoNextTimer = null;
    if (nextCountdown) nextCountdown.style.display = 'none';
  };

  function onVideoEnded() {
    saveProgress();
    if (NEXT_EP_URL && autoNextToggle?.checked) {
      startAutoNext();
    }
  }

  // Save progress
  function saveProgress() {
    if (!ANIME_UUID || !EPISODE_ID) return;
    fetch('/api/progress', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        animeId: ANIME_UUID,
        episodeId: parseInt(EPISODE_ID),
        seasonId: parseInt(SEASON_ID || '0'),
        watchTime: Math.floor(video.currentTime),
        duration: Math.floor(video.duration || 0),
        language: document.querySelector('.lang-btn.active')?.dataset.lang || 'Japanese'
      })
    }).catch(() => {});
  }

  // Save on page unload
  window.addEventListener('beforeunload', saveProgress);
  window.addEventListener('pagehide', saveProgress);

  // CSS for seek flash animation
  const style = document.createElement('style');
  style.textContent = `@keyframes fadeFlash{0%{opacity:1;transform:translateY(-50%) scale(1.2)}100%{opacity:0;transform:translateY(-50%) scale(1)}}`;
  document.head.appendChild(style);

})();
