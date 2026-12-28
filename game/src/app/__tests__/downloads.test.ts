import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { LOADING } from '@content/text/loading';

import type { Cover } from '../cover';
import { fetchAhead, loadBehind, retryable } from '../downloads';

/** A cover on which the player presses these buttons, one after the other. */
function coverWith(...presses: string[]): { cover: Cover; asked: string[][] } {
  const asked: string[][] = [];
  const cover = {
    wait: () => {},
    remove: () => {},
    ask: (text: string, buttons: readonly string[]) => {
      asked.push([text, ...buttons]);
      return Promise.resolve(presses.shift() ?? buttons.at(-1)!);
    },
  } as Cover;
  return { cover, asked };
}

/** What the server says about its version, or null when it can't be reached. */
function serverHas(buildId: string | null): void {
  vi.stubGlobal('fetch', async () => {
    if (buildId === null) throw new TypeError('offline');
    return { ok: true, json: async () => ({ buildId }) };
  });
}

const reload = vi.fn();

beforeEach(() => {
  vi.stubGlobal('__BUILD_ID__', 'mine');
  vi.stubGlobal('window', { location: { reload } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  reload.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe('retryable', () => {
  test('shares one download, and forgets a failed one', async () => {
    const load = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('gone'))
      .mockResolvedValue('here');
    const get = retryable(load);
    const [a, b] = [get(), get()];
    await expect(a).rejects.toThrow('gone');
    await expect(b).rejects.toThrow('gone');
    expect(load).toHaveBeenCalledTimes(1);
    expect(await get()).toBe('here');
    expect(await get()).toBe('here');
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('loadBehind', () => {
  const failing = (times: number) => {
    let left = times;
    return vi.fn(async () => {
      if (left-- > 0) throw new TypeError('Failed to fetch');
      return 'game';
    });
  };

  test('asks nothing when it works', async () => {
    const { cover, asked } = coverWith();
    expect(await loadBehind(cover, failing(0))).toBe('game');
    expect(asked).toEqual([]);
  });

  test('offers another try, in place while the server is out of reach', async () => {
    serverHas(null);
    const { cover, asked } = coverWith(LOADING.tryAgain, LOADING.tryAgain, LOADING.tryAgain);
    expect(await loadBehind(cover, failing(3))).toBe('game');
    expect(asked[0]).toEqual([LOADING.failed, LOADING.tryAgain, LOADING.backToMenu]);
    expect(reload).not.toHaveBeenCalled();
  });

  test('gives up when the player goes back', async () => {
    serverHas(null);
    const { cover } = coverWith(LOADING.backToMenu);
    expect(await loadBehind(cover, failing(1))).toBeNull();
  });

  test('loads the page anew when the server answers and it fails twice', async () => {
    serverHas('mine');
    const { cover } = coverWith(LOADING.tryAgain, LOADING.tryAgain);
    const load = failing(2);
    const done = vi.fn();
    void loadBehind(cover, load).then(done);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    // Nothing starts in the page that is about to go.
    await new Promise((resolve) => setTimeout(resolve));
    expect(load).toHaveBeenCalledTimes(2);
    expect(done).not.toHaveBeenCalled();
  });

  test('a new version on the server means a reload', async () => {
    serverHas('newer');
    const { cover, asked } = coverWith(LOADING.reload);
    void loadBehind(cover, failing(1));
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(asked).toEqual([[LOADING.newVersion, LOADING.reload, LOADING.backToMenu]]);
  });

  test('never reloads the page during a game', async () => {
    serverHas('newer');
    const first = coverWith(LOADING.backToMap);
    expect(await loadBehind(first.cover, failing(1), { inGame: true })).toBeNull();
    expect(first.asked).toEqual([[LOADING.newVersionInGame, LOADING.backToMap]]);
    serverHas('mine');
    const second = coverWith(LOADING.tryAgain, LOADING.tryAgain, LOADING.tryAgain);
    expect(await loadBehind(second.cover, failing(3), { inGame: true })).toBe('game');
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('fetchAhead', () => {
  const idle = { requestIdleCallback: (run: () => void) => run() };

  test('fetches when the page is idle, and keeps quiet about a failure', async () => {
    vi.stubGlobal('window', idle);
    vi.stubGlobal('navigator', {});
    const load = vi.fn(async () => {
      throw new Error('offline');
    });
    fetchAhead(load);
    await Promise.resolve();
    expect(load).toHaveBeenCalledOnce();
  });

  test('fetches nothing for a visitor who saves data', () => {
    vi.stubGlobal('window', idle);
    vi.stubGlobal('navigator', { connection: { saveData: true } });
    const load = vi.fn(async () => {});
    fetchAhead(load);
    expect(load).not.toHaveBeenCalled();
  });
});
