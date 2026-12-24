export interface OAuthNavigationGuard {
  /** Synchronously acquire the single-flight lock; returns false if already in flight or navigating. */
  tryBegin(): boolean;
  /** Mark that top-level navigation to an OAuth start URL has begun; keeps lock held across finish(). */
  markNavigating(): void;
  /** Release the in-flight lock unless top-level navigation is in progress. */
  finish(): void;
  /** Force-release the lock (e.g. on dialog/drawer close or bfcache pageshow restore). */
  reset(): void;
  /** Whether a request or external navigation is currently active. */
  isLocked(): boolean;
}

export function createOAuthNavigationGuard(): OAuthNavigationGuard {
  let inFlight = false;
  let navigating = false;

  return {
    tryBegin(): boolean {
      if (inFlight || navigating) return false;
      inFlight = true;
      return true;
    },
    markNavigating(): void {
      navigating = true;
    },
    finish(): void {
      inFlight = false;
    },
    reset(): void {
      inFlight = false;
      navigating = false;
    },
    isLocked(): boolean {
      return inFlight || navigating;
    },
  };
}
