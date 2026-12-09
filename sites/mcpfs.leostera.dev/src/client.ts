import '@ui-sdk/web/segmented-control';
import '@ui-sdk/web/tabs';
import '@ui-sdk/web/tree';

async function copyToClipboard(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const field = document.createElement('textarea');
    field.value = value;
    field.style.position = 'fixed';
    field.style.left = '-9999px';
    field.style.opacity = '0';
    document.body.append(field);
    field.select();
    const ok = document.execCommand('copy');
    field.remove();
    return ok;
  }
}

function bindCopyButtons(): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-copy]')) {
    const toast = button.parentElement?.querySelector<HTMLElement>('.copy-toast') ?? null;
    let toastTimer: number | undefined;
    let morphTimer: number | undefined;

    button.addEventListener('click', async () => {
      const text = button.dataset.copy;
      if (!text) return;
      const copied = await copyToClipboard(text);

      if (copied) {
        button.dataset.copied = 'true';
        window.clearTimeout(morphTimer);
        morphTimer = window.setTimeout(() => {
          delete button.dataset.copied;
        }, 1800);
      }

      if (!toast) return;
      toast.textContent = copied ? (button.dataset.toast ?? 'Copied') : 'Couldn’t copy. Please try again.';
      toast.hidden = false;
      window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(() => {
        toast.hidden = true;
      }, 2200);
    });
  }
}

function bindRuntimeSwitcher(): void {
  const control = document.querySelector('ui-segmented-control');
  const panels = [...document.querySelectorAll<HTMLElement>('[data-runtime-panel]')];
  if (!control || panels.length === 0) return;

  const show = (value: string): void => {
    for (const panel of panels) {
      panel.hidden = panel.dataset.runtimePanel !== value;
    }
  };

  control.addEventListener('valuechange', (event) => {
    const next = event.detail.value;
    if (typeof next === 'string') show(next);
  });
}

function bindResponsiveTabs(): void {
  const tabs = document.querySelector('ui-tabs');
  if (!tabs) return;
  const wide = window.matchMedia('(min-width: 781px)');
  const sync = (): void => {
    tabs.setAttribute('orientation', wide.matches ? 'vertical' : 'horizontal');
  };
  wide.addEventListener('change', sync);
  sync();
}

function renderPathbar(container: HTMLElement, path: string): void {
  container.replaceChildren();
  const parts = path.replace(/^\/+/, '').split('/');
  parts.forEach((part, index) => {
    if (index > 0) {
      const sep = document.createElement('span');
      sep.className = 'sep';
      sep.setAttribute('aria-hidden', 'true');
      sep.textContent = '›';
      container.append(sep);
    }
    const span = document.createElement('span');
    span.textContent = part;
    container.append(span);
  });
}

function bindFinderTree(): void {
  const tree = document.querySelector('ui-tree');
  if (!tree) return;

  const finderMode = document.querySelector<HTMLElement>('[data-finder-mode]');
  const finderName = document.querySelector<HTMLElement>('[data-finder-name]');
  const finderKind = document.querySelector<HTMLElement>('[data-finder-kind]');
  const finderPathbar = document.querySelector<HTMLElement>('[data-finder-pathbar]');
  const panels = [...document.querySelectorAll<HTMLElement>('[data-ql-panel]')];
  const jumps = [...document.querySelectorAll<HTMLButtonElement>('[data-jump-file]')];

  const activateFile = (fileId: string): void => {
    const item = tree.querySelector<HTMLElement>(`ui-tree-item[value="${fileId}"]`);
    if (!item?.dataset.filePath) return;

    for (const panel of panels) {
      panel.hidden = panel.dataset.qlPanel !== fileId;
    }
    if (finderMode && item.dataset.fileMode) finderMode.textContent = item.dataset.fileMode;
    if (finderName && item.dataset.fileName) finderName.textContent = item.dataset.fileName;
    if (finderKind && item.dataset.fileKind) finderKind.textContent = item.dataset.fileKind;
    if (finderPathbar) renderPathbar(finderPathbar, item.dataset.filePath);

    for (const jump of jumps) {
      jump.dataset.active = String(jump.dataset.jumpFolder === item.dataset.fileFolder);
    }
  };

  tree.addEventListener('valuechange', (event) => {
    const next = event.detail.value;
    if (typeof next === 'string') activateFile(next);
  });

  for (const jump of jumps) {
    jump.addEventListener('click', () => {
      const fileId = jump.dataset.jumpFile;
      const branches = jump.dataset.jumpExpand?.split(',').filter(Boolean) ?? [];
      if (!fileId) return;
      for (const branch of branches) {
        tree.api?.expand(branch);
      }
      tree.api?.setValue(fileId);
      activateFile(fileId);
    });
  }
}

bindCopyButtons();
bindRuntimeSwitcher();
bindResponsiveTabs();
bindFinderTree();
