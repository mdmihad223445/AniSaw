/* ===== ANISAW ADMIN JS ===== */

document.addEventListener('DOMContentLoaded', () => {

  // Auto-dismiss flash messages
  const flashes = document.querySelectorAll('.admin-flash');
  flashes.forEach(flash => {
    setTimeout(() => {
      flash.style.transition = 'opacity 0.5s, max-height 0.5s';
      flash.style.opacity = '0';
      flash.style.maxHeight = '0';
      flash.style.overflow = 'hidden';
      flash.style.padding = '0';
      setTimeout(() => flash.remove(), 600);
    }, 4000);
  });

  // Confirm dangerous actions
  document.querySelectorAll('form[data-confirm]').forEach(form => {
    form.addEventListener('submit', e => {
      if (!confirm(form.dataset.confirm)) e.preventDefault();
    });
  });

  // Table row highlight on hover (already in CSS but add selected state)
  document.querySelectorAll('.admin-table tbody tr').forEach(row => {
    row.style.cursor = 'default';
  });

  // Multi-select visual enhancement
  document.querySelectorAll('.multi-select').forEach(sel => {
    sel.style.background = '#1e1e1e';
  });

  // Filter table by search
  const globalSearch = document.querySelector('#anime-search, #users-search');
  if (globalSearch) {
    globalSearch.addEventListener('input', (e) => {
      const q = e.target.value.toLowerCase();
      document.querySelectorAll('[data-title], [data-search]').forEach(row => {
        const text = (row.dataset.title || row.dataset.search || '').toLowerCase();
        row.style.display = text.includes(q) ? '' : 'none';
      });
    });
  }

  // Preview image upload
  document.querySelectorAll('input[type="file"][accept="image/*"]').forEach(input => {
    input.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const preview = input.parentElement.querySelector('.img-preview');
      if (preview) {
        const reader = new FileReader();
        reader.onload = ev => preview.src = ev.target.result;
        reader.readAsDataURL(file);
      }
    });
  });

  // Active nav item
  const currentPath = window.location.pathname;
  document.querySelectorAll('.admin-nav-item').forEach(item => {
    const href = item.getAttribute('href');
    if (href && currentPath.startsWith(href) && href !== '/admin' || href === currentPath) {
      item.classList.add('active');
    }
  });

});
