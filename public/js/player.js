/* AniSaw Video Player JS */
(function() {
  const video = document.getElementById('main-video');
  if (!video || IS_EMBED) return;

  const player = document.getElementById('custom-player');
  const playBtn = document.getElementById('play-btn');
  const playIcon = document.getElementById('play-icon');
  const pauseIcon = document.getElementById('pause-icon');
  const muteBtn = document.getElementById('mute-btn');
  const volumeSlider = document.getElementById('volume-slider');
  const progressBg = document.getElementById('progress-bg');
  const progressFill = document.getElementById('progress-fill');
  const progressBuffered = document.getElementById('progress-buffered');
  const progressThumb = document.getElementById('progress-thumb');
  const timeCurrent = document.getElementById('time-current');
  const timeTotal = document.getElementById('time-total');
  const loading = document.getElementById('player-loading');
  const controls = document.getElementById('player-controls');
  const autoNextToast = document.getElementById('autonext-toast');
  const autoNextCount = document.getElementById('autonext-count');
  const skipLeft = document.getElementById('skip-left');
  const skipRight = document.getElementById('skip-right');

  let controlsTimeout, saveInterval, autoNextTimer, autoNextCountdown;
  let isDragging = false, isLocked = false;

  // Resume
  if (RESUME_TIME > 5) {
    video.addEventListener('loadedmetadata', () => {
      video.currentTime = RESUME_TIME;
    }, { once: true });
  }

  function fmt(s) {
    s = Math.floor(s||0);
    const h = Math.floor(s/3600), m = Math.floor((s%3600)/60), sec = s%60;
    return h > 0 ? `${h}:${m<10?'0':''}${m}:${sec<10?'0':''}${sec}` : `${m}:${sec<10?'0':''}${sec}`;
  }

  function updateUI() {
    if (!video.paused) { playIcon.style.display='none'; pauseIcon.style.display=''; }
    else { playIcon.style.display=''; pauseIcon.style.display='none'; }
    if (video.muted || video.volume===0) muteBtn.textContent='🔇';
    else if (video.volume < 0.5) muteBtn.textContent='🔉';
    else muteBtn.textContent='🔊';
  }

  function updateProgress() {
    const pct = video.duration ? (video.currentTime / video.duration) * 100 : 0;
    progressFill.style.width = pct + '%';
    progressThumb.style.left = pct + '%';
    timeCurrent.textContent = fmt(video.currentTime);
    if (video.buffered.length) {
      progressBuffered.style.width = (video.buffered.end(video.buffered.length-1)/video.duration*100)+'%';
    }
  }

  function showControls() {
    player.classList.add('show-controls');
    clearTimeout(controlsTimeout);
    controlsTimeout = setTimeout(() => { if (!video.paused) player.classList.remove('show-controls'); }, 3000);
  }

  // Events
  video.addEventListener('timeupdate', updateProgress);
  video.addEventListener('loadedmetadata', () => { timeTotal.textContent = fmt(video.duration); updateProgress(); });
  video.addEventListener('play', () => { updateUI(); clearInterval(saveInterval); saveInterval = setInterval(saveProgress, 10000); });
  video.addEventListener('pause', () => { updateUI(); clearInterval(saveInterval); saveProgress(); });
  video.addEventListener('ended', onEnded);
  video.addEventListener('waiting', () => loading?.classList.add('show'));
  video.addEventListener('canplay', () => loading?.classList.remove('show'));
  video.addEventListener('volumechange', updateUI);
  player.addEventListener('mousemove', showControls);
  player.addEventListener('mouseenter', showControls);

  // Click to play/pause (with double-click skip)
  let clickCount = 0, clickTimer;
  player.addEventListener('click', (e) => {
    if (isLocked) return;
    if (e.target.closest('.player-controls, .lang-bar, .lock-btn')) return;
    clickCount++;
    if (clickCount === 1) {
      clickTimer = setTimeout(() => {
        clickCount = 0;
        togglePlay();
        showControls();
      }, 250);
    } else if (clickCount === 2) {
      clearTimeout(clickTimer);
      clickCount = 0;
      const rect = player.getBoundingClientRect();
      const x = e.clientX - rect.left;
      if (x < rect.width * 0.4) skipBackward();
      else if (x > rect.width * 0.6) skipForward();
      else toggleFullscreen();
    }
  });

  // Touch double-tap
  let lastTap = 0;
  player.addEventListener('touchend', (e) => {
    if (isLocked) return;
    const now = Date.now();
    const dt = now - lastTap;
    lastTap = now;
    if (dt < 300 && dt > 0) {
      const rect = player.getBoundingClientRect();
      const x = e.changedTouches[0].clientX - rect.left;
      if (x < rect.width * 0.4) skipBackward();
      else if (x > rect.width * 0.6) skipForward();
    }
    showControls();
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    switch(e.key) {
      case ' ': case 'k': e.preventDefault(); togglePlay(); break;
      case 'ArrowLeft': e.preventDefault(); skipBackward(); break;
      case 'ArrowRight': e.preventDefault(); skipForward(); break;
      case 'ArrowUp': e.preventDefault(); video.volume=Math.min(1,video.volume+0.1); if(volumeSlider) volumeSlider.value=video.volume; break;
      case 'ArrowDown': e.preventDefault(); video.volume=Math.max(0,video.volume-0.1); if(volumeSlider) volumeSlider.value=video.volume; break;
      case 'm': case 'M': toggleMute(); break;
      case 'f': case 'F': toggleFullscreen(); break;
    }
  });

  // Progress bar click/drag
  function seekTo(e) {
    const rect = progressBg.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    video.currentTime = pct * video.duration;
  }
  progressBg.addEventListener('mousedown', (e) => { isDragging=true; seekTo(e); });
  document.addEventListener('mousemove', (e) => { if (isDragging) seekTo(e); });
  document.addEventListener('mouseup', () => { isDragging=false; });
  progressBg.addEventListener('touchstart', (e) => { isDragging=true; const t=e.touches[0]; seekTo({clientX:t.clientX}); });
  document.addEventListener('touchmove', (e) => { if(isDragging){const t=e.touches[0];seekTo({clientX:t.clientX});}});
  document.addEventListener('touchend', () => { isDragging=false; });

  // Controls functions
  window.togglePlay = function() { video.paused ? video.play() : video.pause(); };
  window.toggleMute = function() { video.muted=!video.muted; };
  window.setVolume = function(v) { video.volume=parseFloat(v); video.muted=false; };
  window.skipForward = function() { video.currentTime=Math.min(video.duration,video.currentTime+10); flashSkip('right'); };
  window.skipBackward = function() { video.currentTime=Math.max(0,video.currentTime-10); flashSkip('left'); };
  window.toggleFullscreen = function() {
    const el = player;
    if (!document.fullscreenElement) el.requestFullscreen?.() || el.webkitRequestFullscreen?.();
    else document.exitFullscreen?.() || document.webkitExitFullscreen?.();
  };
  window.togglePiP = function() {
    if (document.pictureInPictureElement) document.exitPictureInPicture();
    else video.requestPictureInPicture?.();
  };
  window.lockPlayer = function() {
    isLocked=true;
    const lo=document.getElementById('lock-overlay');
    if(lo) lo.style.display='flex';
    controls.style.pointerEvents='none';
  };
  window.unlockPlayer = function() {
    isLocked=false;
    const lo=document.getElementById('lock-overlay');
    if(lo) lo.style.display='none';
    controls.style.pointerEvents='';
  };
  window.cancelAutoNext = function() {
    clearTimeout(autoNextTimer); clearInterval(autoNextCountdown);
    if(autoNextToast) autoNextToast.style.display='none';
  };

  function flashSkip(dir) {
    const el = dir==='left' ? skipLeft : skipRight;
    if(!el) return;
    el.classList.add('show');
    setTimeout(()=>el.classList.remove('show'), 600);
  }

  function onEnded() {
    clearInterval(saveInterval); saveProgress();
    if (!NEXT_EP_URL) return;
    const toggle = document.getElementById('auto-next-toggle');
    if (!toggle?.checked) return;
    if(autoNextToast) autoNextToast.style.display='flex';
    let count = 5;
    if(autoNextCount) autoNextCount.textContent=count;
    autoNextCountdown = setInterval(()=>{
      count--;
      if(autoNextCount) autoNextCount.textContent=count;
      if(count<=0){clearInterval(autoNextCountdown);window.location.href=NEXT_EP_URL;}
    },1000);
  }

  function saveProgress() {
    fetch('/api/progress',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
      animeId:ANIME_UUID,episodeId:EPISODE_ID,seasonId:SEASON_ID,
      watchTime:Math.floor(video.currentTime),duration:Math.floor(video.duration||0),language:CURRENT_LANG
    })});
  }

})();
