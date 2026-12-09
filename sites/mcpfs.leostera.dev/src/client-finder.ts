import '@ui-sdk/web/tree';

let bound = false;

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

function activateFile(fileId: string): void {
  const tree = document.querySelector('ui-tree');
  if (!tree) return;
  const item = tree.querySelector<HTMLElement>(`ui-tree-item[value="${fileId}"]`);
  if (!item?.dataset.filePath) return;

  for (const panel of document.querySelectorAll<HTMLElement>('[data-ql-panel]')) {
    panel.hidden = panel.dataset.qlPanel !== fileId;
  }

  const finderMode = document.querySelector<HTMLElement>('[data-finder-mode]');
  const finderName = document.querySelector<HTMLElement>('[data-finder-name]');
  const finderKind = document.querySelector<HTMLElement>('[data-finder-kind]');
  const finderPathbar = document.querySelector<HTMLElement>('[data-finder-pathbar]');

  if (finderMode && item.dataset.fileMode) finderMode.textContent = item.dataset.fileMode;
  if (finderName && item.dataset.fileName) finderName.textContent = item.dataset.fileName;
  if (finderKind && item.dataset.fileKind) finderKind.textContent = item.dataset.fileKind;
  if (finderPathbar) renderPathbar(finderPathbar, item.dataset.filePath);

  for (const jump of document.querySelectorAll<HTMLButtonElement>('[data-jump-file]')) {
    jump.dataset.active = String(jump.dataset.jumpFolder === item.dataset.fileFolder);
  }
}

function jumpToFile(fileId: string, branches: readonly string[]): void {
  const tree = document.querySelector('ui-tree');
  if (!tree) return;
  for (const branch of branches) {
    tree.api?.expand(branch);
  }
  tree.api?.setValue(fileId);
  activateFile(fileId);
}

export interface FinderAction {
  readonly fileId?: string;
  readonly expand?: readonly string[];
  readonly toggleBranch?: string;
}

export async function mountFinderTree(action?: FinderAction): Promise<void> {
  await customElements.whenDefined('ui-tree');
  const tree = document.querySelector('ui-tree');
  if (!tree) return;

  if (!bound) {
    bound = true;
    tree.addEventListener('valuechange', (event) => {
      const next = event.detail.value;
      if (typeof next === 'string') activateFile(next);
    });

    for (const jump of document.querySelectorAll<HTMLButtonElement>('[data-jump-file]')) {
      jump.addEventListener('click', () => {
        const fileId = jump.dataset.jumpFile;
        const branches = jump.dataset.jumpExpand?.split(',').filter(Boolean) ?? [];
        if (fileId) jumpToFile(fileId, branches);
      });
    }
  }

  if (action?.toggleBranch) {
    tree.api?.toggle(action.toggleBranch);
  }
  if (action?.fileId) {
    jumpToFile(action.fileId, action.expand ?? []);
  }
}
