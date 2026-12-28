// UI scale store — the Node-testable surface of ui/uiScale.ts (the rendering
// — slider fragment, zoom application on the live roots — is manual smoke per
// docs/deployment.md's src/ui/** exemption):
//   - `clampUiScale` — range clamp + 5% step snap + garbage fallback.
//   - `createUiScaleStore` — persisted read at init, write-on-set, listener
//     notify/unsubscribe, no-op on unchanged value, storage-failure tolerance.
//   - `bindUiScaleTarget` — applies `zoom` + `--ui-scale` now and on change.

import { describe, expect, test } from 'vitest';

import {
  bindUiScaleTarget,
  clampUiScale,
  createUiScaleStore,
  getUiScale,
  setUiScale,
  UI_SCALE_DEFAULT,
  UI_SCALE_MAX,
  UI_SCALE_MIN,
  UI_SCALE_STORAGE_KEY,
  type UiScaleStorage,
} from '../uiScale';

function fakeStorage(initial: Record<string, string> = {}): UiScaleStorage & {
  readonly data: Record<string, string>;
} {
  const data = { ...initial };
  return {
    data,
    getItem: (key) => (key in data ? data[key] : null),
    setItem: (key, value) => {
      data[key] = value;
    },
  };
}

describe('uiScale — clampUiScale', () => {
  test('passes through in-range steps', () => {
    expect(clampUiScale(1)).toBe(1);
    expect(clampUiScale(1.3)).toBe(1.3);
  });

  test('clamps below min and above max', () => {
    expect(clampUiScale(0.1)).toBe(UI_SCALE_MIN);
    expect(clampUiScale(9)).toBe(UI_SCALE_MAX);
  });

  test('snaps to the 5% step', () => {
    expect(clampUiScale(1.23)).toBe(1.25);
    expect(clampUiScale(1.02)).toBe(1);
  });

  test('non-finite / non-number falls back to the default', () => {
    expect(clampUiScale(Number.NaN)).toBe(UI_SCALE_DEFAULT);
    expect(clampUiScale(Number.POSITIVE_INFINITY)).toBe(UI_SCALE_DEFAULT);
    expect(clampUiScale('1.3' as unknown as number)).toBe(UI_SCALE_DEFAULT);
  });
});

describe('uiScale — createUiScaleStore', () => {
  test('defaults to 100% with empty storage', () => {
    expect(createUiScaleStore(fakeStorage()).get()).toBe(UI_SCALE_DEFAULT);
  });

  test('reads the persisted scale at init (clamped)', () => {
    expect(createUiScaleStore(fakeStorage({ [UI_SCALE_STORAGE_KEY]: '1.3' })).get()).toBe(1.3);
    expect(createUiScaleStore(fakeStorage({ [UI_SCALE_STORAGE_KEY]: '99' })).get()).toBe(
      UI_SCALE_MAX,
    );
  });

  test('garbage in storage falls back to the default', () => {
    expect(createUiScaleStore(fakeStorage({ [UI_SCALE_STORAGE_KEY]: 'huge' })).get()).toBe(
      UI_SCALE_DEFAULT,
    );
  });

  test('set persists and notifies listeners', () => {
    const storage = fakeStorage();
    const store = createUiScaleStore(storage);
    const seen: number[] = [];
    store.onChange((s) => seen.push(s));
    store.set(1.25);
    expect(store.get()).toBe(1.25);
    expect(storage.data[UI_SCALE_STORAGE_KEY]).toBe('1.25');
    expect(seen).toEqual([1.25]);
  });

  test('set to the current value is a no-op (no notify, no write)', () => {
    const storage = fakeStorage();
    const store = createUiScaleStore(storage);
    const seen: number[] = [];
    store.onChange((s) => seen.push(s));
    store.set(UI_SCALE_DEFAULT);
    expect(seen).toEqual([]);
    expect(UI_SCALE_STORAGE_KEY in storage.data).toBe(false);
  });

  test('unsubscribe detaches the listener', () => {
    const store = createUiScaleStore(fakeStorage());
    const seen: number[] = [];
    const off = store.onChange((s) => seen.push(s));
    off();
    store.set(1.5);
    expect(seen).toEqual([]);
  });

  test('null storage (no localStorage) still works in-session', () => {
    const store = createUiScaleStore(null);
    store.set(1.2);
    expect(store.get()).toBe(1.2);
  });

  test('a throwing storage is tolerated on read and write', () => {
    const throwing: UiScaleStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    const store = createUiScaleStore(throwing);
    expect(store.get()).toBe(UI_SCALE_DEFAULT);
    store.set(1.1);
    expect(store.get()).toBe(1.1);
  });
});

describe('uiScale — bindUiScaleTarget', () => {
  // Structural fake of the one HTMLElement surface the binder touches.
  function fakeElement(): { readonly el: HTMLElement; readonly props: Record<string, string> } {
    const props: Record<string, string> = {};
    const el = {
      style: {
        setProperty: (name: string, value: string): void => {
          props[name] = value;
        },
      },
    } as unknown as HTMLElement;
    return { el, props };
  }

  test('applies zoom + --ui-scale immediately and on change; unbind detaches', () => {
    // bindUiScaleTarget closes over the module singleton store (no
    // localStorage under Node, so it boots at the default) — restore the
    // default before leaving so the singleton stays pristine for any other
    // suite in this worker.
    const { el, props } = fakeElement();
    const unbind = bindUiScaleTarget(el);
    expect(props['zoom']).toBe('1');
    expect(props['--ui-scale']).toBe('1');
    setUiScale(1.25);
    expect(props['zoom']).toBe('1.25');
    expect(props['--ui-scale']).toBe('1.25');
    unbind();
    setUiScale(1.5);
    expect(props['zoom']).toBe('1.25');
    setUiScale(UI_SCALE_DEFAULT);
    expect(getUiScale()).toBe(UI_SCALE_DEFAULT);
  });
});
