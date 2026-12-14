/**
 * GDPR-compliant, zero-PII page view analytics for mcpfs.leostera.dev.
 * Writes strictly non-personal route counters to the shared `mcpfs_events` dataset.
 */

export interface SiteAnalyticsDataset {
  writeDataPoint(event?: {
    readonly indexes?: readonly string[];
    readonly blobs?: readonly string[];
    readonly doubles?: readonly number[];
  }): void;
}

export function trackSiteView(
  analytics: SiteAnalyticsDataset | undefined,
  route: '/' | '/privacy' | '/changelog' | '/changelog/:slug' | '/llms.txt' | '/setup.md' | '/install.sh',
): void {
  if (!analytics || typeof analytics.writeDataPoint !== 'function') {
    return;
  }
  try {
    analytics.writeDataPoint({
      indexes: ['site_view'],
      blobs: ['site_view', route, '', 'web', 'ok'],
      doubles: [1, 0, 0, 0],
    });
  } catch {
    // Analytics must never break site responses.
  }
}
