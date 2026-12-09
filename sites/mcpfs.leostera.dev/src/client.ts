async function copyToClipboard(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    // Fallback when Clipboard API is unavailable or blocked.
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

function attachCopyButton(button: HTMLButtonElement): void {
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

function bindCopyButtons(): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-copy]')) {
    attachCopyButton(button);
  }
}

let segmentedPromise: Promise<typeof import('./client-segmented.ts')> | undefined;
function loadSegmented(initialValue?: string): void {
  segmentedPromise ??= import('./client-segmented.ts');
  void segmentedPromise.then((mod) => mod.mountSegmentedControl(initialValue)).catch(() => {
    // Ignore transient chunk load failures; next interaction retries via browser cache.
  });
}

function bindLazySegmented(): void {
  const control = document.querySelector<HTMLElement>('ui-segmented-control');
  if (!control) return;

  const warm = (): void => loadSegmented();
  control.addEventListener('pointerenter', warm, { once: true });
  control.addEventListener('focusin', warm, { once: true });
  control.addEventListener('click', (event) => {
    if (customElements.get('ui-segmented-control')) return;
    const item = event.target instanceof Element ? event.target.closest('ui-segmented-control-item') : null;
    loadSegmented(item?.getAttribute('value') ?? undefined);
  });
}

let tabsPromise: Promise<typeof import('./client-tabs.ts')> | undefined;
function loadTabs(initialValue?: string): void {
  tabsPromise ??= import('./client-tabs.ts');
  void tabsPromise.then((mod) => mod.mountWalkthroughTabs(initialValue)).catch(() => {
    // Ignore transient chunk load failures; next interaction retries via browser cache.
  });
}

function bindLazyTabs(): void {
  const tabs = document.querySelector<HTMLElement>('ui-tabs');
  if (!tabs) return;

  const warm = (): void => loadTabs();
  tabs.addEventListener('pointerenter', warm, { once: true });
  tabs.addEventListener('focusin', warm, { once: true });
  tabs.addEventListener('click', (event) => {
    if (customElements.get('ui-tabs')) return;
    const tab = event.target instanceof Element ? event.target.closest('ui-tabs-tab') : null;
    loadTabs(tab?.getAttribute('value') ?? undefined);
  });
}

let finderPromise: Promise<typeof import('./client-finder.ts')> | undefined;
function loadFinder(action?: { fileId?: string; expand?: readonly string[]; toggleBranch?: string }): void {
  finderPromise ??= import('./client-finder.ts');
  void finderPromise.then((mod) => mod.mountFinderTree(action)).catch(() => {
    // Ignore transient chunk load failures; next interaction retries via browser cache.
  });
}

function bindLazyFinder(): void {
  const finder = document.querySelector<HTMLElement>('.finder');
  if (!finder) return;

  const warm = (): void => loadFinder();
  finder.addEventListener('pointerenter', warm, { once: true });
  finder.addEventListener('focusin', warm, { once: true });
  finder.addEventListener('click', (event) => {
    if (customElements.get('ui-tree')) return;
    const target = event.target instanceof Element ? event.target : null;
    const jump = target?.closest<HTMLButtonElement>('[data-jump-file]');
    if (jump?.dataset.jumpFile) {
      const expand = jump.dataset.jumpExpand?.split(',').filter(Boolean) ?? [];
      loadFinder({ fileId: jump.dataset.jumpFile, expand });
      return;
    }
    const item = target?.closest<HTMLElement>('ui-tree-item');
    if (!item) return;
    const value = item.getAttribute('value') ?? undefined;
    if (item.dataset.filePath) {
      loadFinder({ fileId: value });
    } else if (value) {
      loadFinder({ toggleBranch: value });
    }
  });
}

bindCopyButtons();
bindLazySegmented();
bindLazyTabs();
bindLazyFinder();
