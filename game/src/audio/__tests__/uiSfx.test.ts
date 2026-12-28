// `ui.button` / `ui.menuButton` / `ui.panel.open` / `ui.panel.close` /
// `ui.error` → UI-SFX router (audio.md).
//
// Coverage targets:
//   - each event plays its dedicated Howl (button / menuButton / panelOpen /
//     panelClose / error)
//   - lazy-load: a session that only fires `ui.button` does not load
//     other variants (menuButton is the lobby-only distinct SFX)
//   - repeat emits of the same variant reuse the same Howl (one Howl
//     per asset, audio.md)
//   - dispose() drops every subscription
//   - repeated bootstrap is a no-op

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { audioBus } from '../bus';
import {
  type UiSfxFactory,
  type UiSfxHowl,
  type UiSfxVariant,
  bootstrapUiSfx,
  resetUiSfx,
} from '../uiSfx';

class StubUiSfxHowl implements UiSfxHowl {
  public readonly variant: UiSfxVariant;
  public playCalls = 0;
  private nextSoundId = 1;

  constructor(variant: UiSfxVariant) {
    this.variant = variant;
  }

  play(): number {
    this.playCalls += 1;
    return this.nextSoundId++;
  }
}

type Recording = {
  factory: UiSfxFactory;
  howls: Partial<Record<UiSfxVariant, StubUiSfxHowl>>;
};

function recordingFactory(): Recording {
  const howls: Recording['howls'] = {};
  const factory: UiSfxFactory = {
    load(variant) {
      const stub = new StubUiSfxHowl(variant);
      howls[variant] = stub;
      return stub;
    },
  };
  return { factory, howls };
}

beforeEach(() => {
  audioBus.all.clear();
});

afterEach(() => {
  audioBus.all.clear();
  resetUiSfx();
});

describe('uiSfx — variant routing', () => {
  test('ui.button plays the button-click Howl (lazy-load)', () => {
    const rec = recordingFactory();
    resetUiSfx({ factory: rec.factory });
    bootstrapUiSfx();

    audioBus.emit('ui.button', {});

    expect(rec.howls.button!.playCalls).toBe(1);
    expect(rec.howls.panelOpen).toBeUndefined();
    expect(rec.howls.panelClose).toBeUndefined();
    expect(rec.howls.error).toBeUndefined();
    expect(rec.howls.menuButton).toBeUndefined();
  });

  test('ui.menuButton plays the menu-button-click Howl (lazy-load, lobby only)', () => {
    const rec = recordingFactory();
    resetUiSfx({ factory: rec.factory });
    bootstrapUiSfx();

    audioBus.emit('ui.menuButton', {});

    expect(rec.howls.menuButton!.playCalls).toBe(1);
    expect(rec.howls.button).toBeUndefined();
    expect(rec.howls.panelOpen).toBeUndefined();
    expect(rec.howls.panelClose).toBeUndefined();
    expect(rec.howls.error).toBeUndefined();
  });

  test('ui.panel.open plays the panel-open Howl', () => {
    const rec = recordingFactory();
    resetUiSfx({ factory: rec.factory });
    bootstrapUiSfx();

    audioBus.emit('ui.panel.open', { panelId: 'planet-panel' });

    expect(rec.howls.panelOpen!.playCalls).toBe(1);
  });

  test('ui.panel.close plays the panel-close Howl', () => {
    const rec = recordingFactory();
    resetUiSfx({ factory: rec.factory });
    bootstrapUiSfx();

    audioBus.emit('ui.panel.close', { panelId: 'planet-panel' });

    expect(rec.howls.panelClose!.playCalls).toBe(1);
  });

  test('ui.error plays the error-tone Howl', () => {
    const rec = recordingFactory();
    resetUiSfx({ factory: rec.factory });
    bootstrapUiSfx();

    audioBus.emit('ui.error', { reason: 'build-rejected' });

    expect(rec.howls.error!.playCalls).toBe(1);
  });

  test('repeat emits reuse the same Howl (one Howl per asset)', () => {
    const rec = recordingFactory();
    resetUiSfx({ factory: rec.factory });
    bootstrapUiSfx();

    for (let i = 0; i < 5; i++) audioBus.emit('ui.button', {});

    expect(rec.howls.button!.playCalls).toBe(5);
    const buttonHowls = Object.values(rec.howls).filter((h) => h?.variant === 'button');
    expect(buttonHowls).toHaveLength(1);
  });
});

describe('uiSfx — bootstrap / dispose', () => {
  test('dispose() removes every subscription', () => {
    const rec = recordingFactory();
    resetUiSfx({ factory: rec.factory });
    const handle = bootstrapUiSfx();

    audioBus.emit('ui.button', {});
    audioBus.emit('ui.menuButton', {});
    audioBus.emit('ui.panel.open', { panelId: 'p' });
    audioBus.emit('ui.panel.close', { panelId: 'p' });
    audioBus.emit('ui.error', { reason: 'r' });
    expect(rec.howls.button!.playCalls).toBe(1);
    expect(rec.howls.menuButton!.playCalls).toBe(1);
    expect(rec.howls.panelOpen!.playCalls).toBe(1);
    expect(rec.howls.panelClose!.playCalls).toBe(1);
    expect(rec.howls.error!.playCalls).toBe(1);

    handle.dispose();
    audioBus.emit('ui.button', {});
    audioBus.emit('ui.menuButton', {});
    audioBus.emit('ui.panel.open', { panelId: 'p' });
    audioBus.emit('ui.panel.close', { panelId: 'p' });
    audioBus.emit('ui.error', { reason: 'r' });

    // Counts unchanged.
    expect(rec.howls.button!.playCalls).toBe(1);
    expect(rec.howls.menuButton!.playCalls).toBe(1);
    expect(rec.howls.panelOpen!.playCalls).toBe(1);
    expect(rec.howls.panelClose!.playCalls).toBe(1);
    expect(rec.howls.error!.playCalls).toBe(1);
  });

  test('repeated bootstrap is a no-op', () => {
    const rec = recordingFactory();
    resetUiSfx({ factory: rec.factory });
    bootstrapUiSfx();
    bootstrapUiSfx();

    audioBus.emit('ui.button', {});

    expect(rec.howls.button!.playCalls).toBe(1);
  });
});
