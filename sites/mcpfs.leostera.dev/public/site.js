// Copy buttons (onboarding prompt and inline setup command).
for (const button of document.querySelectorAll('[data-copy]')) {
  const toast = button.parentElement?.querySelector('.copy-toast');
  let timer;
  button.addEventListener('click', async () => {
    const text = button.dataset.copy;
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      const field = Object.assign(document.createElement('textarea'), { value: text });
      field.style.cssText = 'position:fixed;left:-9999px;opacity:0';
      document.body.append(field);
      field.select();
      copied = document.execCommand('copy');
      field.remove();
    }
    if (!toast) return;
    toast.textContent = copied
      ? (button.dataset.toast || 'Copied')
      : 'Couldn’t copy. Please try again.';
    toast.hidden = false;
    clearTimeout(timer);
    timer = setTimeout(() => (toast.hidden = true), 2500);
  });
}

// Generic accessible vertical tablist helper (used by both the walkthrough and Finder view).
function bindTablist(selector, onSelect) {
  const tabs = [...document.querySelectorAll(selector)];
  function show(tab) {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
      const panelId = t.getAttribute('aria-controls');
      if (panelId) {
        const panel = document.getElementById(panelId);
        if (panel) panel.hidden = !on;
      }
    }
    if (onSelect) onSelect(tab);
  }
  for (const tab of tabs) {
    tab.addEventListener('click', () => show(tab));
    tab.addEventListener('keydown', (e) => {
      const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const next = tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length];
      if (!next) return;
      show(next);
      next.focus();
    });
  }
  return show;
}

bindTablist('.steps [role="tab"]');

const finderMode = document.querySelector('[data-finder-mode]');
const finderName = document.querySelector('[data-finder-name]');
const finderKind = document.querySelector('[data-finder-kind]');
const finderPathbar = document.querySelector('[data-finder-pathbar]');
const finderJumps = [...document.querySelectorAll('[data-jump-file]')];

function renderPathbar(path) {
  if (!finderPathbar) return;
  finderPathbar.replaceChildren();
  const parts = path.replace(/^\/+/, '').split('/');
  parts.forEach((part, index) => {
    if (index > 0) {
      const sep = document.createElement('span');
      sep.className = 'sep';
      sep.setAttribute('aria-hidden', 'true');
      sep.textContent = '›';
      finderPathbar.append(sep);
    }
    const span = document.createElement('span');
    span.textContent = part;
    finderPathbar.append(span);
  });
}

const selectFinderTab = bindTablist('.finder-list [role="tab"]', (tab) => {
  if (finderMode && tab.dataset.fileMode) finderMode.textContent = tab.dataset.fileMode;
  if (finderName && tab.dataset.fileName) finderName.textContent = tab.dataset.fileName;
  if (finderKind && tab.dataset.fileKind) finderKind.textContent = tab.dataset.fileKind;
  if (tab.dataset.filePath) renderPathbar(tab.dataset.filePath);
  for (const jump of finderJumps) {
    jump.classList.toggle('active', jump.dataset.jumpFolder === tab.dataset.fileFolder);
  }
});

for (const jump of finderJumps) {
  jump.addEventListener('click', () => {
    const target = jump.dataset.jumpFile ? document.getElementById(jump.dataset.jumpFile) : null;
    if (target) selectFinderTab(target);
  });
}
