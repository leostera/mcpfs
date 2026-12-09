import '@ui-sdk/web/segmented-control';

let bound = false;

export async function mountSegmentedControl(initialValue?: string): Promise<void> {
  await customElements.whenDefined('ui-segmented-control');
  const control = document.querySelector('ui-segmented-control');
  const panels = [...document.querySelectorAll<HTMLElement>('[data-runtime-panel]')];
  if (!control || panels.length === 0) return;

  const show = (value: string): void => {
    for (const panel of panels) {
      panel.hidden = panel.dataset.runtimePanel !== value;
    }
  };

  if (!bound) {
    bound = true;
    control.addEventListener('valuechange', (event) => {
      const next = event.detail.value;
      if (typeof next === 'string') show(next);
    });
  }

  if (initialValue) {
    control.api?.setValue(initialValue);
    show(initialValue);
  }
}
