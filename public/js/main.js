/* ===== ANISAW MAIN JS ===== */

document.addEventListener('DOMContentLoaded', () => {

  // ===== PAGE FADE IN =====
  document.body.style.opacity = '0';
  document.body.style.transition = 'opacity 0.25s';
  requestAnimationFrame(() => { document.body.style.opacity = '1'; });

  // ===== INSTANT SEARCH AUTOCOMPLETE =====
  const searchInput = document.querySelector('.search-wrap input');
  if (searchInput) {
    let timer, dropdown = null;
    const wrap = searchInput.closest('.search-wrap');

    searchInput.addEventListener('input', e => {
      clearTimeout(timer);
      const q = e.target.value.trim();
      removeDropdown();
      if (q.length < 1) return;
      timer = setTimeout(() => {
        fetch(`/api/search?q=${encodeURIComponent(q)}`)
          .then(r => r.json())
          .then(results => {
            removeDropdown();
            if (!results.length) return;
            dropdown = document.createElement('div');
            dropdown.className = 'search-dropdown';
            results.forEach(a => {
              const item = document.createElement('a');
              item.className = 'search-result-item';
              item.href = `/anime/${a.uuid}`;
              item.innerHTML = `
                <img src="${a.poster||'/img/no-poster.jpg'}" class="search-result-img" onerror="this.src='/img/no-poster.jpg'">
                <div><span class="search-result-title">${a.title}</span><span class="search-result-meta">${a.year||''} · ${a.genre||a.format||''}</span></div>`;
              dropdown.appendChild(item);
            });
            wrap.style.position = 'relative';
            wrap.appendChild(dropdown);
          }).catch(() => {});
      }, 250);
    });

    searchInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); const q = searchInput.value.trim(); if (q) window.location.href = `/search?q=${encodeURIComponent(q)}`; }
      if (e.key === 'Escape') removeDropdown();
    });

    document.addEventListener('click', e => { if (!wrap.contains(e.target)) removeDropdown(); });

    function removeDropdown() { if (dropdown) { dropdown.remove(); dropdown = null; } }
  }

  // ===== FILTER TOGGLES (Catalog) =====
  document.querySelectorAll('.filter-header[data-toggle]').forEach(h => {
    h.addEventListener('click', () => {
      const body = document.getElementById(h.dataset.toggle);
      if (!body) return;
      const collapsed = body.classList.contains('collapsed');
      body.classList.toggle('collapsed', !collapsed);
      h.classList.toggle('collapsed', !collapsed);
    });
  });

  // ===== PROFILE TABS =====
  window.switchTab = function(tab, btn) {
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.profile-tab').forEach(b => b.classList.remove('active'));
    const pane = document.getElementById('tab-' + tab);
    if (pane) pane.classList.add('active');
    if (btn) btn.classList.add('active');
    history.replaceState(null, '', '#' + tab);
  };

  // Restore tab from hash
  const hash = location.hash.replace('#','');
  if (hash && document.getElementById('tab-' + hash)) {
    const btn = document.querySelector(`[data-tab="${hash}"]`);
    if (btn) switchTab(hash, btn);
  }

  // ===== ANIME LIST API buttons =====
  document.querySelectorAll('.js-list-btn').forEach(btn => {
    btn.addEventListener('click', async function() {
      const uuid = this.dataset.uuid;
      const status = this.dataset.status;
      const res = await fetch('/api/list', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ animeUuid: uuid, status })
      });
      const data = await res.json();
      if (data.ok) {
        document.querySelectorAll('.js-list-btn[data-uuid="' + uuid + '"]').forEach(b => b.classList.remove('active'));
        this.classList.add('active');
        showToast(status === 'watching' ? 'Added to Watching' : status === 'to_watch' ? 'Added to Watch List' : 'Marked as Watched');
      } else {
        window.location.href = '/auth/login';
      }
    });
  });

  // ===== TOAST NOTIFICATIONS =====
  window.showToast = function(msg, type = 'success') {
    let t = document.getElementById('toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'toast';
      t.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:var(--bg2);border:1px solid var(--border2);color:var(--text);padding:10px 20px;border-radius:24px;font-size:13px;font-weight:500;z-index:9999;box-shadow:0 4px 24px rgba(0,0,0,.5);transition:opacity .3s;';
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.style.opacity = '1';
    clearTimeout(t._timer);
    t._timer = setTimeout(() => { t.style.opacity = '0'; }, 2500);
  };

  // ===== FLASH auto-dismiss =====
  document.querySelectorAll('.flash-error, .flash-success').forEach(el => {
    setTimeout(() => { el.style.transition = 'opacity 0.5s'; el.style.opacity = '0'; setTimeout(() => el.remove(), 500); }, 5000);
  });

  // ===== NAV dropdown =====
  document.addEventListener('click', e => {
    const menu = document.querySelector('.nav-user-menu');
    if (menu && !menu.contains(e.target)) {
      const dd = menu.querySelector('.nav-dropdown');
      if (dd) dd.style.display = '';
    }
  });

  // ===== LAZY LOAD images =====
  if ('IntersectionObserver' in window) {
    const obs = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          const img = entry.target;
          if (img.dataset.src) { img.src = img.dataset.src; obs.unobserve(img); }
        }
      });
    }, { rootMargin: '300px' });
    document.querySelectorAll('img[data-src]').forEach(img => obs.observe(img));
  }

  // ===== PWA Install =====
  let deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault(); deferredPrompt = e;
    const shown = sessionStorage.getItem('pwa-banner-dismissed');
    if (shown) return;
    const banner = document.createElement('div');
    banner.className = 'pwa-banner';
    banner.innerHTML = `<div class="pwa-banner-text"><strong>Install AniSaw</strong>Add to home screen for quick access</div>
      <button onclick="installPWA()" class="btn-primary" style="font-size:12px;padding:6px 12px;white-space:nowrap">Install</button>
      <span class="pwa-banner-close" onclick="this.closest('.pwa-banner').remove();sessionStorage.setItem('pwa-banner-dismissed','1')">✕</span>`;
    document.body.appendChild(banner);
  });
  window.installPWA = function() {
    if (deferredPrompt) { deferredPrompt.prompt(); deferredPrompt.userChoice.then(() => { deferredPrompt = null; document.querySelector('.pwa-banner')?.remove(); }); }
  };

  // ===== RELATIVE TIME =====
  document.querySelectorAll('[data-time]').forEach(el => {
    const ts = new Date(el.dataset.time);
    el.textContent = timeAgo(ts);
    el.title = ts.toLocaleString();
  });

  function timeAgo(date) {
    const secs = Math.floor((Date.now() - date) / 1000);
    if (secs < 60) return 'just now';
    if (secs < 3600) return Math.floor(secs/60) + ' minutes ago';
    if (secs < 86400) return Math.floor(secs/3600) + ' hours ago';
    if (secs < 604800) return Math.floor(secs/86400) + ' days ago';
    return date.toLocaleDateString();
  }

  // ===== IMAGE CROP PREVIEW (admin poster/banner) =====
  window.setupCropPreview = function(inputId, previewId, aspectW, aspectH) {
    const input = document.getElementById(inputId);
    const preview = document.getElementById(previewId);
    if (!input || !preview) return;
    input.addEventListener('change', function() {
      if (!this.files[0]) return;
      const url = URL.createObjectURL(this.files[0]);
      preview.src = url;
      preview.style.display = 'block';
    });
  };

});
