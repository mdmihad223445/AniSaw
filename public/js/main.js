/* ===== ANISAW MAIN JS ===== */

document.addEventListener('DOMContentLoaded', () => {

  // ===== FILTER TOGGLES (Catalog) =====
  document.querySelectorAll('.filter-header[data-toggle]').forEach(header => {
    header.addEventListener('click', () => {
      const targetId = header.dataset.toggle;
      const body = document.getElementById(targetId);
      if (!body) return;
      const isCollapsed = body.classList.contains('collapsed');
      body.classList.toggle('collapsed', !isCollapsed);
      header.classList.toggle('collapsed', !isCollapsed);
    });
  });

  // ===== LIVE SEARCH AUTOCOMPLETE =====
  const searchInput = document.querySelector('.search-wrap input');
  if (searchInput) {
    let debounceTimer;
    let dropdown = null;

    searchInput.addEventListener('input', (e) => {
      clearTimeout(debounceTimer);
      const q = e.target.value.trim();
      if (q.length < 2) { removeDropdown(); return; }

      debounceTimer = setTimeout(() => {
        fetch(`/search?q=${encodeURIComponent(q)}&format=json`)
          .then(r => {
            if (!r.ok) return null;
            return r.text();
          })
          .then(html => {
            if (!html) return;
          });
      }, 300);
    });

    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const q = searchInput.value.trim();
        if (q) window.location.href = `/search?q=${encodeURIComponent(q)}`;
      }
      if (e.key === 'Escape') removeDropdown();
    });

    function removeDropdown() {
      if (dropdown) { dropdown.remove(); dropdown = null; }
    }

    document.addEventListener('click', (e) => {
      if (!searchInput.contains(e.target)) removeDropdown();
    });
  }

  // ===== FLASH AUTO-DISMISS =====
  const flash = document.querySelector('.admin-flash');
  if (flash) {
    setTimeout(() => {
      flash.style.transition = 'opacity 0.5s';
      flash.style.opacity = '0';
      setTimeout(() => flash.remove(), 500);
    }, 4000);
  }

  // ===== MODAL OVERLAY (generic) =====
  const overlay = document.getElementById('modal-overlay');
  if (overlay) {
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) overlay.classList.add('hidden');
    });
  }

  // ===== NAV USER DROPDOWN close on outside click =====
  document.addEventListener('click', (e) => {
    const menu = document.querySelector('.nav-user-menu');
    if (menu && !menu.contains(e.target)) {
      const dd = menu.querySelector('.nav-dropdown');
      if (dd) dd.style.display = '';
    }
  });

  // ===== HORIZONTAL SCROLL on anime rows =====
  document.querySelectorAll('.anime-row').forEach(row => {
    let isDown = false, startX, scrollLeft;
    row.addEventListener('mousedown', e => {
      isDown = true;
      startX = e.pageX - row.offsetLeft;
      scrollLeft = row.scrollLeft;
    });
    row.addEventListener('mouseleave', () => isDown = false);
    row.addEventListener('mouseup', () => isDown = false);
    row.addEventListener('mousemove', e => {
      if (!isDown) return;
      e.preventDefault();
      const x = e.pageX - row.offsetLeft;
      const walk = (x - startX) * 2;
      row.scrollLeft = scrollLeft - walk;
    });
  });

  // ===== LAZY LOAD images =====
  if ('IntersectionObserver' in window) {
    const imgObserver = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          const img = entry.target;
          if (img.dataset.src) {
            img.src = img.dataset.src;
            imgObserver.unobserve(img);
          }
        }
      });
    }, { rootMargin: '200px' });

    document.querySelectorAll('img[data-src]').forEach(img => imgObserver.observe(img));
  }

  // ===== PROFILE TAB from URL hash =====
  const hash = window.location.hash.replace('#', '');
  if (hash && document.getElementById('tab-' + hash)) {
    const tab = document.querySelector(`[data-tab="${hash}"]`);
    if (tab) {
      document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
      document.querySelectorAll('.profile-tab').forEach(b => b.classList.remove('active'));
      document.getElementById('tab-' + hash).classList.add('active');
      tab.classList.add('active');
    }
  }

  // ===== ANIMATE page entry =====
  document.body.style.opacity = '0';
  document.body.style.transition = 'opacity 0.3s';
  requestAnimationFrame(() => {
    document.body.style.opacity = '1';
  });

});

// ===== FOLLOW API =====
document.querySelectorAll('.profile-follow-form').forEach(form => {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = new FormData(form);
    const res = await fetch('/api/follow', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetId: data.get('targetId') })
    });
    if (res.ok) window.location.reload();
  });
});
