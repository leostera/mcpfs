// Copy buttons (onboarding prompt and install commands).
for (const button of document.querySelectorAll('[data-copy]')) {
  const toast = button.parentElement.querySelector('.copy-toast');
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

// Install method switcher (npm / pnpm / curl).
const installTabs = [...document.querySelectorAll('.install-tab')];
const installCmd = document.querySelector('.install-cmd');
const installCopy = document.querySelector('.install-copy');
for (const tab of installTabs) {
  tab.addEventListener('click', () => {
    for (const t of installTabs) t.setAttribute('aria-pressed', String(t === tab));
    const cmd = tab.dataset.installCmd;
    if (installCmd && cmd) installCmd.textContent = cmd;
    if (installCopy && cmd) installCopy.dataset.copy = cmd;
  });
}

// Walkthrough steps beside the terminal window. Arrow keys move between them.
const tabs = [...document.querySelectorAll('.steps [role="tab"]')];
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
