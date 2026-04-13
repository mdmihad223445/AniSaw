/* AniSaw Main JS */
document.addEventListener('DOMContentLoaded', () => {

  // ===== INSTANT SEARCH =====
  const searchInput = document.querySelector('.nav-search input');
  const searchDropdown = document.getElementById('search-dropdown');
  let searchTimeout;
  if (searchInput && searchDropdown) {
    searchInput.addEventListener('input', () => {
      const q = searchInput.value.trim();
      clearTimeout(searchTimeout);
      if (q.length < 2) { searchDropdown.classList.remove('show'); return; }
      searchTimeout = setTimeout(async () => {
        try {
          const r = await fetch(`/search?q=${encodeURIComponent(q)}&format=json`);
          const results = await r.json();
          searchDropdown.innerHTML = '';
          if (!results.length) { searchDropdown.classList.remove('show'); return; }
          results.forEach(a => {
            const div = document.createElement('a');
            div.href = `/anime/${a.uuid}`;
            div.className = 'search-result-item';
            div.innerHTML = `<img class="search-result-img" src="${a.poster||'/img/no-poster.jpg'}" alt="" onerror="this.src='/img/no-poster.jpg'"><div><div class="search-result-title">${a.title}</div><div class="search-result-meta">${a.year||''} · ${(a.genres||[])[0]||''}</div></div>`;
            searchDropdown.appendChild(div);
          });
          searchDropdown.classList.add('show');
        } catch(e) {}
      }, 280);
    });
    searchInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') { const q = searchInput.value.trim(); if(q) window.location.href=`/search?q=${encodeURIComponent(q)}`; }
      if (e.key === 'Escape') searchDropdown.classList.remove('show');
    });
    document.addEventListener('click', e => { if (!searchInput.contains(e.target)) searchDropdown.classList.remove('show'); });
  }

  // ===== FILTER TOGGLES =====
  document.querySelectorAll('.filter-header[data-toggle]').forEach(h => {
    h.addEventListener('click', () => {
      const body = document.getElementById(h.dataset.toggle);
      if (!body) return;
      body.classList.toggle('collapsed');
    });
  });

  // ===== ANIME TAB SWITCHES =====
  window.switchTab = (id, btn) => {
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.profile-tab').forEach(b => b.classList.remove('active'));
    document.getElementById('tab-'+id)?.classList.add('active');
    btn?.classList.add('active');
  };

  // ===== SEASON TABS =====
  window.showSeason = (id, btn) => {
    document.querySelectorAll('.season-content').forEach(c => c.classList.remove('active'));
    document.querySelectorAll('.season-tab').forEach(b => b.classList.remove('active'));
    document.getElementById('season-'+id)?.classList.add('active');
    btn?.classList.add('active');
  };

  // ===== NAV USER DROPDOWN =====
  document.addEventListener('click', e => {
    const menu = document.querySelector('.nav-user-menu');
    if (menu && !menu.contains(e.target)) {
      const dd = menu.querySelector('.nav-dropdown');
      if (dd) dd.style.display = '';
    }
  });

  // ===== LAZY LOAD images =====
  if ('IntersectionObserver' in window) {
    const obs = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          const img = entry.target;
          if (img.dataset.src) { img.src = img.dataset.src; obs.unobserve(img); }
        }
      });
    }, { rootMargin: '200px' });
    document.querySelectorAll('img[data-src]').forEach(img => obs.observe(img));
  }

  // ===== PAGE FADE IN =====
  document.body.style.opacity = '0';
  document.body.style.transition = 'opacity 0.25s';
  requestAnimationFrame(() => document.body.style.opacity = '1');

  // ===== COLLECTION MODAL =====
  window.openCreateCollection = () => {
    const m = document.getElementById('create-collection-modal');
    if (m) m.classList.remove('hidden');
  };
  window.closeCreateCollection = () => {
    const m = document.getElementById('create-collection-modal');
    if (m) m.classList.add('hidden');
  };

});
