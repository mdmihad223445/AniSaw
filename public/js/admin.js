/* AniSaw Admin JS */

// Sidebar toggle
function toggleSidebar() {
  const s = document.getElementById('admin-sidebar');
  const o = document.getElementById('sidebar-overlay');
  s.classList.toggle('open');
  if (o) o.classList.toggle('show');
}
function closeSidebar() {
  const s = document.getElementById('admin-sidebar');
  const o = document.getElementById('sidebar-overlay');
  if (s) s.classList.remove('open');
  if (o) o.classList.remove('show');
}

document.addEventListener('DOMContentLoaded', () => {
  // Auto-dismiss flash
  document.querySelectorAll('.admin-flash').forEach(f => {
    setTimeout(() => { f.style.transition = 'opacity .5s'; f.style.opacity = '0'; setTimeout(() => f.remove(), 500); }, 4000);
  });

  // Upload zone drag events
  document.querySelectorAll('.upload-zone').forEach(zone => {
    zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('drag'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('drag'));
    zone.addEventListener('drop', e => {
      e.preventDefault(); zone.classList.remove('drag');
      const file = e.dataTransfer.files[0]; if (!file) return;
      const input = zone.querySelector('input[type=file]');
      if (!input) return;
      const dt = new DataTransfer(); dt.items.add(file); input.files = dt.files;
      input.dispatchEvent(new Event('change'));
    });
  });

  // Image preview on file select
  document.querySelectorAll('input[type=file][data-preview]').forEach(input => {
    input.addEventListener('change', () => {
      const previewId = input.dataset.preview;
      const preview = document.getElementById(previewId);
      if (!preview || !input.files[0]) return;
      const reader = new FileReader();
      reader.onload = e => { preview.src = e.target.result; preview.style.display = 'block'; };
      reader.readAsDataURL(input.files[0]);
    });
  });

  // Table row search filter
  const tableSearch = document.querySelector('[data-table-search]');
  if (tableSearch) {
    tableSearch.addEventListener('input', () => {
      const q = tableSearch.value.toLowerCase();
      document.querySelectorAll('[data-search-row]').forEach(row => {
        row.style.display = row.dataset.searchRow.includes(q) ? '' : 'none';
      });
    });
  }

  // Source toggle (upload vs url)
  document.querySelectorAll('.toggle-btn[data-toggle]').forEach(btn => {
    btn.addEventListener('click', () => {
      const group = btn.dataset.toggleGroup;
      const mode = btn.dataset.toggle;
      document.querySelectorAll(`.toggle-btn[data-toggle-group="${group}"]`).forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      document.querySelectorAll(`.source-panel[data-panel-group="${group}"]`).forEach(p => {
        p.classList.toggle('active', p.dataset.panel === mode);
      });
    });
  });
});

// Generic file chosen handler
function onFileChosen(input, labelId, zoneId) {
  const label = document.getElementById(labelId);
  const zone = document.getElementById(zoneId);
  if (!label || !input.files || !input.files[0]) return;
  const f = input.files[0];
  label.textContent = `✅ ${f.name} (${(f.size/1024/1024).toFixed(1)} MB)`;
  label.style.display = 'block';
  if (zone) { zone.style.borderColor = '#10b981'; zone.style.background = 'rgba(16,185,129,0.04)'; }
}

function switchSource(key, btn, mode) {
  btn.closest('.source-toggle').querySelectorAll('.toggle-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  document.getElementById('panel-upload-'+key)?.classList.toggle('active', mode==='upload');
  document.getElementById('panel-url-'+key)?.classList.toggle('active', mode==='url');
}
