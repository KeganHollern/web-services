// UI-SFX subscriber — owns the UI bus events (`ui.button`, `ui.menuButton`,
// `ui.panel.open`, `ui.panel.close`, `ui.error`) per audio.md (menuButton is the lobby-only
// variant).
//
// What this module owns:
//   - One `Howl` per UI variant
//     (button-click / menu-button-click / panel-open / panel-close / error-tone), constructed
//     lazily at first emit. Each Howl is registered with the `sfx-ui`
//     channel via `makeChannelHowl` (channels.ts) so slider / mute changes
//     flow to it.
//   - Treat each emit as one play call. UI buttons fire at click cadence
//     (one click → one chime); the panel-open / panel-close pair are
//     sibling events and fire exactly once per visibility transition;
//     `ui.error` is fired only on a rejected click and so cannot
//     auto-stack (the rejection-flash UX in PlanetPanel.ts is also
//     150 ms, so two errors in a row necessarily mean two distinct user
//     clicks).
//
// What this module does NOT own:
//   - The bus itself (`bus.ts`).
//   - Channel volume / mute (`channels.ts`).
//   - Determining *whether* a click is a no-op — that lives in the
//     UI components themselves (the `is*Disabled` predicates in
//     `@input/galaxyHandlers`). The subscriber here just plays the
//     error Howl when the bus says so.
//
// Determinism boundary:
//   Same as `galaxySfx.ts` — render-side, never read by sim layers, and
//   UI events are emitted at click time so two peers clicking at
//   different real times still produce bit-identical `GalaxyState`. The
//   import-graph test asserts the inverse (sim must not import howler).

import { SOUNDS } from '@content/sounds';

import { audioBus } from './bus';
import { makeChannelHowl } from './howl';

// Five UI SFX variants: the four general ones plus menuButton
// (lobby-only, with its own click).
export type UiSfxVariant = 'button' | 'panelOpen' | 'panelClose' | 'error' | 'menuButton';

// Structural subset of `Howl` for the UI SFX route. UI events are not
// spatially panned and never need to stop / once — `play()` is the only
// call. Declared narrow so tests can pass a minimal recording stub.
export interface UiSfxHowl {
  play(): number;
}

// Test seam: tests pass a fake factory whose `load()` returns a recording
// stub. Production binds the default that goes through `makeChannelHowl`
// so the new Howl auto-registers with `sfx-ui` (mirrors battleSfx.ts).
export interface UiSfxFactory {
  load(variant: UiSfxVariant): UiSfxHowl;
}

const UI_SFX_SOURCES: Readonly<Record<UiSfxVariant, string>> = {
  button: SOUNDS.interface.button.file,
  panelOpen: SOUNDS.interface.panelOpen.file,
  panelClose: SOUNDS.interface.panelClose.file,
  error: SOUNDS.interface.error.file,
  menuButton: SOUNDS.interface.menuButton.file,
};

const defaultFactory: UiSfxFactory = {
  load: (variant): UiSfxHowl =>
    makeChannelHowl({
      src: [UI_SFX_SOURCES[variant]],
      channel: 'sfx-ui',
      preload: true,
    }) as unknown as UiSfxHowl,
};

type UiSfxRuntime = {
  factory: UiSfxFactory;
  howls: Partial<Record<UiSfxVariant, UiSfxHowl>>;
  unsubscribe: (() => void) | null;
};

let runtime: UiSfxRuntime = bootRuntime();

function bootRuntime(factory: UiSfxFactory = defaultFactory): UiSfxRuntime {
  return {
    factory,
    howls: {},
    unsubscribe: null,
  };
}

export function resetUiSfx(deps?: { factory?: UiSfxFactory }): void {
  if (runtime.unsubscribe !== null) runtime.unsubscribe();
  runtime = bootRuntime(deps?.factory ?? defaultFactory);
}

function getOrLoad(variant: UiSfxVariant): UiSfxHowl {
  let howl = runtime.howls[variant];
  if (howl === undefined) {
    howl = runtime.factory.load(variant);
    runtime.howls[variant] = howl;
  }
  return howl;
}

function handleButton(): void {
  getOrLoad('button').play();
}
function handleMenuButton(): void {
  getOrLoad('menuButton').play();
}
function handlePanelOpen(): void {
  getOrLoad('panelOpen').play();
}
function handlePanelClose(): void {
  getOrLoad('panelClose').play();
}
function handleError(): void {
  getOrLoad('error').play();
}

export type UiSfx = {
  dispose(): void;
};

export function bootstrapUiSfx(): UiSfx {
  if (runtime.unsubscribe !== null) {
    return { dispose: runtime.unsubscribe };
  }
  audioBus.on('ui.button', handleButton);
  audioBus.on('ui.menuButton', handleMenuButton);
  audioBus.on('ui.panel.open', handlePanelOpen);
  audioBus.on('ui.panel.close', handlePanelClose);
  audioBus.on('ui.error', handleError);
  const dispose = (): void => {
    audioBus.off('ui.button', handleButton);
    audioBus.off('ui.menuButton', handleMenuButton);
    audioBus.off('ui.panel.open', handlePanelOpen);
    audioBus.off('ui.panel.close', handlePanelClose);
    audioBus.off('ui.error', handleError);
    runtime.unsubscribe = null;
  };
  runtime.unsubscribe = dispose;
  return { dispose };
}
