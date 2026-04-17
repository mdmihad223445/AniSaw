/* ===== ANISAW IMAGE CROP TOOL ===== */
class ImageCropper {
  constructor(options) {
    this.input = options.input;
    this.preview = options.preview;
    this.outputId = options.outputId;
    this.aspectW = options.aspectW || 2;
    this.aspectH = options.aspectH || 3;
    this.label = options.label || 'Image';
    this.modal = null;
    this.image = null;
    this.cropX = 0; this.cropY = 0;
    this.cropW = 0; this.cropH = 0;
    this.isDragging = false; this.isResizing = false;
    this.startX = 0; this.startY = 0;
    this.setup();
  }

  setup() {
    if (!this.input) return;
    this.input.style.display = 'none';

    // Create trigger button
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = `📁 Choose ${this.label}`;
    btn.style.cssText = 'padding:8px 16px;background:var(--bg3,#1a1a1a);border:1px solid var(--border2,#333);border-radius:8px;color:var(--text,#fff);font-size:13px;cursor:pointer;transition:all .15s';
    btn.addEventListener('click', () => this.input.click());
    this.input.parentNode.insertBefore(btn, this.input);

    // Preview area
    if (this.preview) {
      this.preview.style.cssText = 'display:none;margin-top:8px;border-radius:8px;overflow:hidden;border:1px solid var(--border2,#333)';
    }

    this.input.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (ev) => this.openCropModal(ev.target.result, file);
      reader.readAsDataURL(file);
    });
  }

  openCropModal(dataUrl, originalFile) {
    // Remove old modal
    document.getElementById('crop-modal')?.remove();

    const aspectRatio = this.aspectW / this.aspectH;
    const modal = document.createElement('div');
    modal.id = 'crop-modal';
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.9);z-index:10000;display:flex;align-items:center;justify-content:center;padding:20px';

    modal.innerHTML = `
      <div style="background:#1a1a1a;border:1px solid #333;border-radius:16px;padding:24px;max-width:700px;width:100%;max-height:90vh;overflow-y:auto">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:16px">
          <h3 style="color:#fff;font-size:16px;font-weight:700">✂️ Crop ${this.label}</h3>
          <span style="color:#666;font-size:12px">Aspect ratio: ${this.aspectW}:${this.aspectH}</span>
        </div>
        <div style="position:relative;overflow:hidden;background:#000;border-radius:8px;margin-bottom:16px;max-height:400px;display:flex;align-items:center;justify-content:center" id="crop-container">
          <img id="crop-image" src="${dataUrl}" style="max-width:100%;max-height:400px;display:block;user-select:none">
          <div id="crop-overlay" style="position:absolute;inset:0;cursor:crosshair"></div>
          <div id="crop-selection" style="position:absolute;border:2px solid #3b82f6;box-shadow:0 0 0 9999px rgba(0,0,0,.6);display:none;cursor:move">
            <div class="crop-handle" data-pos="nw" style="position:absolute;top:-5px;left:-5px;width:10px;height:10px;background:#3b82f6;border-radius:2px;cursor:nw-resize"></div>
            <div class="crop-handle" data-pos="ne" style="position:absolute;top:-5px;right:-5px;width:10px;height:10px;background:#3b82f6;border-radius:2px;cursor:ne-resize"></div>
            <div class="crop-handle" data-pos="sw" style="position:absolute;bottom:-5px;left:-5px;width:10px;height:10px;background:#3b82f6;border-radius:2px;cursor:sw-resize"></div>
            <div class="crop-handle" data-pos="se" style="position:absolute;bottom:-5px;right:-5px;width:10px;height:10px;background:#3b82f6;border-radius:2px;cursor:se-resize"></div>
          </div>
        </div>
        <div style="display:flex;gap:10px;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px">
          <div style="font-size:12px;color:#666" id="crop-info">Click and drag to select crop area</div>
          <div style="display:flex;gap:8px">
            <button id="crop-reset" style="padding:8px 16px;background:#333;border:1px solid #444;border-radius:8px;color:#fff;font-size:13px;cursor:pointer">Reset</button>
            <button id="crop-cancel" style="padding:8px 16px;background:#333;border:1px solid #444;border-radius:8px;color:#fff;font-size:13px;cursor:pointer">Cancel</button>
            <button id="crop-apply" style="padding:8px 16px;background:#3b82f6;border:none;border-radius:8px;color:#fff;font-size:13px;font-weight:700;cursor:pointer">✓ Apply Crop</button>
          </div>
        </div>
      </div>`;

    document.body.appendChild(modal);
    this.modal = modal;

    const img = document.getElementById('crop-image');
    const overlay = document.getElementById('crop-overlay');
    const selection = document.getElementById('crop-selection');
    const info = document.getElementById('crop-info');

    let isDrawing = false, startX = 0, startY = 0;

    const getPos = (e) => {
      const rect = img.getBoundingClientRect();
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      const clientY = e.touches ? e.touches[0].clientY : e.clientY;
      return { x: clientX - rect.left, y: clientY - rect.top, rect };
    };

    overlay.addEventListener('mousedown', (e) => {
      isDrawing = true;
      const p = getPos(e);
      startX = p.x; startY = p.y;
      selection.style.display = 'none';
    });

    document.addEventListener('mousemove', (e) => {
      if (!isDrawing) return;
      const p = getPos(e);
      const w = Math.abs(p.x - startX);
      const h = w / aspectRatio;
      const x = Math.min(p.x, startX);
      const y = startY;
      const imgW = img.offsetWidth, imgH = img.offsetHeight;
      const clampedX = Math.max(0, Math.min(imgW - w, x));
      const clampedY = Math.max(0, Math.min(imgH - h, y));
      this.cropX = clampedX; this.cropY = clampedY; this.cropW = w; this.cropH = h;
      selection.style.left = clampedX + 'px'; selection.style.top = clampedY + 'px';
      selection.style.width = w + 'px'; selection.style.height = h + 'px';
      selection.style.display = 'block';
      info.textContent = `Selection: ${Math.round(w)}×${Math.round(h)}px`;
    });

    document.addEventListener('mouseup', () => { isDrawing = false; });

    document.getElementById('crop-reset').onclick = () => { selection.style.display='none'; info.textContent='Click and drag to select'; };
    document.getElementById('crop-cancel').onclick = () => { modal.remove(); this.input.value=''; };
    document.getElementById('crop-apply').onclick = () => {
      if (selection.style.display === 'none') { info.textContent = '⚠️ Please select an area first'; return; }
      this.applyCrop(dataUrl, img, originalFile);
      modal.remove();
    };
  }

  applyCrop(dataUrl, imgEl, originalFile) {
    const canvas = document.createElement('canvas');
    const scaleX = imgEl.naturalWidth / imgEl.offsetWidth;
    const scaleY = imgEl.naturalHeight / imgEl.offsetHeight;
    const outW = 800; const outH = Math.round(outW * (this.aspectH / this.aspectW));
    canvas.width = outW; canvas.height = outH;
    const ctx = canvas.getContext('2d');
    const img2 = new Image();
    img2.src = dataUrl;
    img2.onload = () => {
      ctx.drawImage(img2, this.cropX * scaleX, this.cropY * scaleY, this.cropW * scaleX, this.cropH * scaleY, 0, 0, outW, outH);
      const croppedData = canvas.toDataURL('image/jpeg', 0.92);
      // Show preview
      if (this.preview) { this.preview.src = croppedData; this.preview.style.display = 'block'; }
      // Create a hidden file input with the cropped image
      canvas.toBlob((blob) => {
        const croppedFile = new File([blob], originalFile.name.replace(/\.[^.]+$/, '') + '-cropped.jpg', { type:'image/jpeg' });
        const dt = new DataTransfer();
        dt.items.add(croppedFile);
        this.input.files = dt.files;
      }, 'image/jpeg', 0.92);
      // Store as hidden field for preview
      const hidden = document.getElementById(this.outputId);
      if (hidden) hidden.value = croppedData;
    };
  }
}

// Auto-initialize all elements with data-crop attribute
document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('[data-crop]').forEach(input => {
    const type = input.dataset.crop;
    const previewId = input.dataset.preview;
    const aspectMap = { poster:'2:3', banner:'16:5', hero:'16:5', thumbnail:'16:9', avatar:'1:1', square:'1:1' };
    const [aw, ah] = (aspectMap[type]||'1:1').split(':').map(Number);
    new ImageCropper({
      input,
      preview: previewId ? document.getElementById(previewId) : null,
      outputId: input.dataset.output,
      aspectW: aw, aspectH: ah,
      label: type.charAt(0).toUpperCase() + type.slice(1)
    });
  });
});
