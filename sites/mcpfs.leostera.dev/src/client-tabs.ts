import '@ui-sdk/web/tabs';

let bound = false;

export async function mountWalkthroughTabs(initialValue?: string): Promise<void> {
  await customElements.whenDefined('ui-tabs');
  const tabs = document.querySelector('ui-tabs');
  if (!tabs) return;

  if (!bound) {
    bound = true;
    const wide = window.matchMedia('(min-width: 781px)');
    const sync = (): void => {
      tabs.setAttribute('orientation', wide.matches ? 'vertical' : 'horizontal');
    };
    wide.addEventListener('change', sync);
    sync();
  }

  if (initialValue) {
    tabs.api?.setValue(initialValue);
  }
}
