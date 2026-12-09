const clearers: Array<() => void> = [];

export interface SwrSlot<T> {
  get(): T | undefined;
  set(value: T): void;
  clear(): void;
}

export interface SwrKeyedSlot<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
  clear(): void;
}

export function createSwrSlot<T>(): SwrSlot<T> {
  let hasValue = false;
  let current: T | undefined;
  const clear = () => {
    hasValue = false;
    current = undefined;
  };
  clearers.push(clear);
  return {
    get: () => (hasValue ? current : undefined),
    set: (value: T) => {
      hasValue = true;
      current = value;
    },
    clear,
  };
}

export function createSwrKeyedSlot<T>(): SwrKeyedSlot<T> {
  const map = new Map<string, T>();
  const clear = () => {
    map.clear();
  };
  clearers.push(clear);
  return {
    get: (key: string) => map.get(key),
    set: (key: string, value: T) => {
      map.set(key, value);
    },
    clear,
  };
}

export function clearSwrCache(): void {
  for (const clear of clearers) {
    clear();
  }
}
