/* RAZD Shared Theme, Accessible Toast & Dialog Helper */
(function () {
  const THEME_KEY = 'razd_theme';

  function applyTheme(theme) {
    const resolved = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', resolved);
    document.documentElement.classList.toggle('dark', resolved === 'dark');
    if (document.body) {
      document.body.classList.toggle('dark', resolved === 'dark');
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', resolved === 'dark' ? '#000000' : '#2E67FF');
    document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
      const isDark = resolved === 'dark';
      btn.setAttribute('aria-pressed', String(isDark));
      const isEn = document.documentElement.lang === 'en';
      btn.textContent = isDark ? (isEn ? 'Light' : 'نهاري') : (isEn ? 'Dark' : 'ليلي');
    });
    return resolved;
  }

  function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem(THEME_KEY); } catch (_) {}
    if (!saved && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
      saved = 'dark';
    }
    return applyTheme(saved || 'light');
  }

  function toggleTheme(btnEl) {
    const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const next = cur === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem(THEME_KEY, next); } catch (_) {}
    const res = applyTheme(next);
    if (btnEl && !btnEl.hasAttribute('data-theme-toggle')) {
      btnEl.setAttribute('aria-pressed', String(res === 'dark'));
    }
    return res;
  }

  let toastTimer = null;
  function showToast(msg, variant) {
    let el = document.getElementById('toast') || document.getElementById('razd-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'razd-toast';
      el.className = 't-toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    el.textContent = String(msg || '');
    el.classList.remove('ok', 'danger', 'warn');
    if (variant) el.classList.add(variant);
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  function bindDialogA11y(modalBgEl) {
    if (!modalBgEl || modalBgEl.dataset.a11yBound) return;
    modalBgEl.dataset.a11yBound = '1';
    const box = modalBgEl.querySelector('.modal, .t-modal');
    if (box && !box.hasAttribute('role')) {
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');
      const heading = box.querySelector('h2, h3');
      if (heading) {
        if (!heading.id) heading.id = (modalBgEl.id || 'dlg') + '-title';
        box.setAttribute('aria-labelledby', heading.id);
      }
    }
  }

  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    document.querySelectorAll('.hdr-menu.open').forEach((m) => m.classList.remove('open'));
    const openModals = document.querySelectorAll('.modal-bg.open, .t-modal-bg.open');
    if (!openModals.length) return;
    const top = openModals[openModals.length - 1];
    if (top.dataset.dismissible !== 'false') {
      top.classList.remove('open');
    }
  });

  window.RazdUI = { initTheme, toggleTheme, showToast, bindDialogA11y };
  initTheme();
  document.addEventListener('DOMContentLoaded', () => {
    initTheme();
    document.querySelectorAll('.modal-bg, .t-modal-bg').forEach(bindDialogA11y);
  });
})();
