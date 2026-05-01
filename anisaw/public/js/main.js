/* ===== ANISAW MAIN JS ===== */
document.addEventListener('DOMContentLoaded', () => {

  // ===== PAGE FADE IN =====
  document.body.style.opacity = '0';
  document.body.style.transition = 'opacity 0.2s';
  requestAnimationFrame(() => { document.body.style.opacity = '1'; });

  // ===== SKELETON LOADING =====
  document.querySelectorAll('.anime-card-img img').forEach(img => {
    const parent = img.parentElement;
    parent.classList.add('skeleton');
    img.addEventListener('load', () => parent.classList.remove('skeleton'));
    img.addEventListener('error', () => parent.classList.remove('skeleton'));
    if (img.complete) parent.classList.remove('skeleton');
  });

  // ===== INSTANT SEARCH =====
  const searchInput = document.getElementById('nav-search-input');
  if (searchInput) {
    let timer = null, dropdown = null;
    const wrap = searchInput.closest('.nav-search');

    const removeDropdown = () => { dropdown?.remove(); dropdown = null; };

    searchInput.addEventListener('input', e => {
      clearTimeout(timer);
      const q = e.target.value.trim();
      removeDropdown();
      if (q.length < 1) return;
      timer = setTimeout(async () => {
        try {
          const r = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
          const results = await r.json();
          removeDropdown();
          if (!results.length) return;
          dropdown = document.createElement('div');
          dropdown.className = 'search-dropdown';
          dropdown.style.cssText = 'position:absolute;top:calc(100% + 6px);left:0;right:0;background:var(--surface2);border:1px solid var(--border2);border-radius:12px;overflow:hidden;z-index:500;box-shadow:0 8px 32px rgba(0,0,0,.5)';
          results.forEach(a => {
            const el = document.createElement('a');
            el.href = '/anime/' + (a.slug || a.uuid);
            el.style.cssText = 'display:flex;align-items:center;gap:12px;padding:10px 14px;border-bottom:1px solid var(--border);transition:background .15s;text-decoration:none;color:inherit';
            el.innerHTML = `<img src="${a.poster||'/img/no-poster.jpg'}" style="width:32px;height:44px;border-radius:4px;object-fit:cover;flex-shrink:0" onerror="this.src='/img/no-poster.jpg'">
              <div><div style="font-size:13px;font-weight:500;color:var(--text)">${a.title}</div>
              <div style="font-size:11px;color:var(--text3)">${a.year||''} · ${a.genre||a.format||'Anime'}</div></div>`;
            el.addEventListener('mouseenter', () => el.style.background = 'var(--surface3)');
            el.addEventListener('mouseleave', () => el.style.background = '');
            dropdown.appendChild(el);
          });
          wrap.style.position = 'relative';
          wrap.appendChild(dropdown);
        } catch(e) {}
      }, 200);
    });

    searchInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); const q=searchInput.value.trim(); if(q) window.location.href=`/search?q=${encodeURIComponent(q)}`; }
      if (e.key === 'Escape') removeDropdown();
    });
    document.addEventListener('click', e => { if (!wrap?.contains(e.target)) removeDropdown(); });
  }

  // ===== RELATIVE TIME =====
  document.querySelectorAll('[data-time]').forEach(el => {
    try {
      const d = new Date(el.dataset.time);
      if (isNaN(d)) return;
      const secs = Math.floor((Date.now() - d) / 1000);
      if (secs < 60) el.textContent = 'just now';
      else if (secs < 3600) el.textContent = Math.floor(secs/60) + ' minutes ago';
      else if (secs < 86400) el.textContent = Math.floor(secs/3600) + ' hours ago';
      else if (secs < 604800) el.textContent = Math.floor(secs/86400) + ' days ago';
      else el.textContent = d.toLocaleDateString();
      el.title = d.toLocaleString();
    } catch(e) {}
  });

  // ===== TOAST NOTIFICATIONS =====
  window.showToast = (msg, type='success') => {
    let t = document.getElementById('toast-notif');
    if (!t) { t = document.createElement('div'); t.id = 'toast-notif'; document.body.appendChild(t); }
    t.style.cssText = `position:fixed;bottom:24px;left:50%;transform:translateX(-50%);
      background:${type==='error'?'#ef4444':type==='info'?'#3b82f6':'#22c55e'};
      color:#fff;padding:10px 22px;border-radius:24px;font-size:13px;font-weight:600;
      z-index:9999;box-shadow:0 4px 24px rgba(0,0,0,.4);transition:opacity .3s;white-space:nowrap`;
    t.textContent = msg; t.style.opacity = '1';
    clearTimeout(t._t);
    t._t = setTimeout(() => { t.style.opacity = '0'; }, 2500);
  };

  // ===== FLASH AUTO-DISMISS =====
  document.querySelectorAll('.flash-error,.flash-success').forEach(el => {
    setTimeout(() => { el.style.transition='opacity .5s'; el.style.opacity='0'; setTimeout(()=>el.remove(),500); }, 5000);
  });

  // ===== PROFILE TABS =====
  window.switchTab = (tab, btn) => {
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.profile-tab').forEach(b => b.classList.remove('active'));
    document.getElementById('tab-'+tab)?.classList.add('active');
    if (btn) btn.classList.add('active');
    history.replaceState(null,'','#'+tab);
  };
  const hash = location.hash.replace('#','');
  if (hash && document.getElementById('tab-'+hash)) switchTab(hash, document.querySelector(`[data-tab="${hash}"]`));

  // ===== ANIME LIST BUTTONS (AJAX) =====
  document.querySelectorAll('.js-list-btn').forEach(btn => {
    btn.addEventListener('click', async function() {
      const r = await fetch('/api/list', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ animeUuid: this.dataset.uuid, status: this.dataset.status })
      });
      const d = await r.json();
      if (d.ok) {
        document.querySelectorAll(`.js-list-btn[data-uuid="${this.dataset.uuid}"]`).forEach(b => b.classList.remove('active'));
        this.classList.add('active');
        showToast(this.dataset.status === 'watching' ? '✓ Added to Watching' : this.dataset.status === 'to_watch' ? '✓ Added to Watch List' : '✓ Marked as Watched');
      } else if (d.error === 'Not logged in') {
        window.location.href = '/auth/login';
      }
    });
  });

  // ===== LAZY LOADING =====
  if ('IntersectionObserver' in window) {
    const obs = new IntersectionObserver(entries => {
      entries.forEach(e => { if (e.isIntersecting && e.target.dataset.src) { e.target.src = e.target.dataset.src; obs.unobserve(e.target); } });
    }, { rootMargin: '400px' });
    document.querySelectorAll('img[data-src]').forEach(img => obs.observe(img));
  }

  // ===== HOVER PREVIEW =====
  document.querySelectorAll('.anime-card[data-preview]').forEach(card => {
    let hoverTimer = null;
    card.addEventListener('mouseenter', () => {
      hoverTimer = setTimeout(() => {
        const preview = card.dataset.preview;
        if (!preview) return;
        const vid = document.createElement('video');
        vid.src = preview; vid.autoplay = true; vid.muted = true; vid.loop = true;
        vid.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:2;border-radius:inherit';
        const img = card.querySelector('.anime-card-img');
        if (img) { img.style.position = 'relative'; img.appendChild(vid); }
      }, 800);
    });
    card.addEventListener('mouseleave', () => {
      clearTimeout(hoverTimer);
      card.querySelector('video')?.remove();
    });
  });

  // ===== EPISODE PROGRESS BARS =====
  if (window.__userProgress) {
    Object.entries(window.__userProgress).forEach(([uuid, pct]) => {
      document.querySelectorAll(`.anime-card[data-uuid="${uuid}"] .progress-bar-thumb`).forEach(el => {
        el.style.width = pct + '%';
        el.style.display = 'block';
      });
    });
  }

  // ===== ACTIVITY HEATMAP =====
  const heatmapEl = document.getElementById('activity-heatmap');
  if (heatmapEl && window.__activityData) renderHeatmap(heatmapEl, window.__activityData);

  function renderHeatmap(container, data) {
    const today = new Date();
    const map = {};
    data.forEach(d => { map[d.watch_date] = d.minutes_watched; });
    const weeks = 52;
    const html = [];
    html.push('<div style="display:flex;gap:3px;overflow-x:auto;padding-bottom:4px">');
    for (let w = weeks - 1; w >= 0; w--) {
      html.push('<div style="display:flex;flex-direction:column;gap:3px">');
      for (let d = 0; d < 7; d++) {
        const date = new Date(today);
        date.setDate(today.getDate() - (w * 7 + (6 - d)));
        const key = date.toISOString().split('T')[0];
        const mins = map[key] || 0;
        const intensity = mins === 0 ? 0 : mins < 30 ? 1 : mins < 90 ? 2 : mins < 180 ? 3 : 4;
        const colors = ['#1a1a2e','#1d3461','#1f6feb','#388bfd','#79c0ff'];
        html.push(`<div title="${key}: ${mins}min" style="width:10px;height:10px;border-radius:2px;background:${colors[intensity]};cursor:default"></div>`);
      }
      html.push('</div>');
    }
    html.push('</div><div style="font-size:11px;color:var(--text3);margin-top:6px">Last 52 weeks of watch activity</div>');
    container.innerHTML = html.join('');
  }

  // ===== PWA INSTALL PROMPT =====
  let deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault(); deferredPrompt = e;
    if (sessionStorage.getItem('pwa-dismissed')) return;
    const banner = document.createElement('div');
    banner.id = 'pwa-banner';
    banner.innerHTML = `<div style="flex:1"><strong style="display:block;margin-bottom:2px">Install AniSaw</strong><span style="font-size:12px;opacity:.7">Add to home screen</span></div>
      <button onclick="window.__installPWA()" style="background:#fff;color:#000;border:none;border-radius:6px;padding:6px 14px;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap">Install</button>
      <button onclick="document.getElementById('pwa-banner').remove();sessionStorage.setItem('pwa-dismissed','1')" style="background:none;border:none;color:#fff;font-size:18px;cursor:pointer;padding:0 4px;opacity:.6">×</button>`;
    banner.style.cssText = 'position:fixed;bottom:16px;right:16px;background:linear-gradient(135deg,#1e1e2e,#2d2d4e);border:1px solid rgba(255,255,255,.15);border-radius:14px;padding:14px 16px;z-index:9998;color:#fff;display:flex;align-items:center;gap:12px;max-width:320px;box-shadow:0 8px 32px rgba(0,0,0,.4);animation:slideUp .3s ease';
    document.body.appendChild(banner);
  });
  window.__installPWA = () => { if(deferredPrompt){ deferredPrompt.prompt(); deferredPrompt.userChoice.then(()=>{deferredPrompt=null;document.getElementById('pwa-banner')?.remove();}); } };

});
