/* ===== ANISAW ADMIN JS ===== */

// Sidebar toggle
function toggleSidebar() {
  const sidebar = document.getElementById('admin-sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  sidebar.classList.toggle('open');
  overlay.classList.toggle('show');
}
function closeSidebar() {
  const sidebar = document.getElementById('admin-sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  sidebar.classList.remove('open');
  overlay.classList.remove('show');
}

document.addEventListener('DOMContentLoaded', () => {
  // Auto-dismiss flash messages
  document.querySelectorAll('.admin-flash').forEach(el => {
    setTimeout(() => {
      el.style.transition = 'opacity 0.5s, max-height 0.5s';
      el.style.opacity = '0';
      setTimeout(() => el.remove(), 500);
    }, 4000);
  });

  // Upload zone drag and drop
  document.querySelectorAll('.upload-zone').forEach(zone => {
    zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('drag-over'); });
    zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
    zone.addEventListener('drop', e => {
      e.preventDefault(); zone.classList.remove('drag-over');
      const file = e.dataTransfer.files[0]; if (!file) return;
      const input = zone.querySelector('input[type=file]');
      if (!input) return;
      const dt = new DataTransfer(); dt.items.add(file); input.files = dt.files;
      input.dispatchEvent(new Event('change'));
    });
  });

  // File chosen labels
  document.querySelectorAll('.upload-zone input[type=file]').forEach(input => {
    input.addEventListener('change', function() {
      const label = this.closest('.upload-zone')?.parentElement?.querySelector('.file-chosen');
      if (label && this.files[0]) {
        label.textContent = `✅ ${this.files[0].name} (${(this.files[0].size/1024/1024).toFixed(1)}MB)`;
        label.style.display = 'block';
        const zone = this.closest('.upload-zone');
        if (zone) zone.style.borderColor = 'var(--accent-green)';
      }
    });
  });

  // Show upload progress on large form submit
  document.querySelectorAll('form[enctype="multipart/form-data"]').forEach(form => {
    form.addEventListener('submit', function() {
      const videoInputs = Array.from(this.querySelectorAll('input[type=file]')).filter(i => {
        const name = i.name || '';
        return name.startsWith('video_') && i.files && i.files.length > 0;
      });
      if (videoInputs.length > 0) {
        const btn = this.querySelector('button[type=submit]');
        if (btn) { btn.textContent = '⏳ Uploading… please wait'; btn.disabled = true; }
      }
    });
  });

  // Source toggle for episode forms
  window.switchSource = function(key, btn, mode) {
    btn.closest('.source-toggle').querySelectorAll('.toggle-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    const upPanel = document.getElementById('panel-upload-' + key);
    const urlPanel = document.getElementById('panel-url-' + key);
    if (upPanel) upPanel.classList.toggle('active', mode === 'upload');
    if (urlPanel) urlPanel.classList.toggle('active', mode === 'url');
    if (mode === 'url') {
      const fi = document.querySelector(`input[name="${key}"]`);
      if (fi) { fi.value = ''; }
      const lbl = document.getElementById('chosen-' + key);
      if (lbl) lbl.style.display = 'none';
    }
  };

  window.onFileChosen = function(input, key) {
    const label = document.getElementById('chosen-' + key);
    const zone = document.getElementById('zone-' + key);
    if (input.files && input.files[0]) {
      const f = input.files[0]; const mb = (f.size/1024/1024).toFixed(1);
      if (label) { label.textContent = `✅ ${f.name} (${mb}MB)`; label.style.display = 'block'; }
      if (zone) { zone.style.borderColor = '#22c55e'; zone.style.background = 'rgba(34,197,94,.04)'; }
    }
  };
});

// Filter table rows
function filterRows(query, rowClass, attr) {
  const q = query.toLowerCase();
  document.querySelectorAll('.' + rowClass).forEach(row => {
    const val = (row.getAttribute(attr) || row.textContent || '').toLowerCase();
    row.style.display = val.includes(q) ? '' : 'none';
  });
}

// Image preview
function previewImage(input, imgId) {
  if (input.files && input.files[0]) {
    const reader = new FileReader();
    reader.onload = e => {
      const img = document.getElementById(imgId);
      if (img) img.src = e.target.result;
    };
    reader.readAsDataURL(input.files[0]);
  }
}
