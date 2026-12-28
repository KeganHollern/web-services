// The entry of the game, and the first thing a visitor downloads: the menu and what it needs. The
// game itself, its developer scenes and the network code are fetched later (src/app/downloads.ts).

import { bootstrapAudioPersistence } from '@audio/persistence';
import { setMusicScene } from '@audio/music';
import { bootstrapUiSfx } from '@audio/uiSfx';
import { installAudioUnlockListener, whenAudioUnlocked } from '@audio/unlock';
import type { LobbyResult, MpHandoff } from '@lobby/types';
import { mountLobbyRoot } from '@ui/lobby/LobbyRoot';
import { readInvite } from '@net/invite';
import { bindUiScaleTarget } from '@ui/uiScale';
import { mountUpdateBanner } from '@ui/updateBanner';

import { createCover } from './app/cover';
import { fetchAhead, loadBehind, loadDevScenes, loadGame, loadMultiplayer } from './app/downloads';
import { createLazySignalingClient } from './app/lazySignaling';

type Game = Awaited<ReturnType<typeof loadGame>>;
type Multiplayer = Awaited<ReturnType<typeof loadMultiplayer>>;

// The page's own "Loading" text and its note for a failed start (index.html) have done their job.
document.getElementById('boot')?.remove();

// Browsers refuse to start an AudioContext (or play an HTMLAudioElement)
// outside of a user gesture, and Howler's `html5: true` music loops bottom
// out on `_obtainHtml5Audio()` which logs "HTML5 Audio pool exhausted" the
// first time it's called pre-gesture. Install a one-shot capture-listener
// on `window` so the first click / keydown / pointerdown trips the audio
// gate; queued Howler-touching callbacks (channel master volume, the
// initial `setMusicScene(...)` below) drain at that point.
installAudioUnlockListener();

// Load persisted mute/volume from localStorage and wire the M-key
// master-mute hotkey (audio.md). Bootstraps before any music or SFX loop
// reads channel volume so the loaded state is in effect at first play.
// The sliders are in the PauseMenu and the lobby Settings.
bootstrapAudioPersistence();

// The clicks of the menu and the panels. The sounds of the game follow with the game
// (src/app/stage.ts).
bootstrapUiSfx();

// UI scale (readability on 2K/4K displays) — apply the persisted scale to the
// overlay root for the app's lifetime. `#hud` hosts every in-game DOM surface
// (galaxy + battle HUD, panels, menus); the lobby host binds separately below.
// The canvas (`#app`) and the pointer-coordinate marquee overlay stay 1:1.
const hudScaleRoot = document.getElementById('hud');
if (hudScaleRoot !== null) bindUiScaleTarget(hudScaleRoot);

// Update banner — page-lifetime, on its own body-level host so it survives
// lobby/galaxy teardowns and overlays every screen. Polls /version.json for a
// build id different from this bundle's and asks the player to save + reload
// (never reloads for them — see src/ui/updateBanner.ts). Dev servers have no
// version.json (the checker tolerates the 404), so skip the polling entirely.
if (import.meta.env.PROD) {
  const updateBannerHost = document.createElement('div');
  document.body.appendChild(updateBannerHost);
  bindUiScaleTarget(updateBannerHost);
  mountUpdateBanner(updateBannerHost, { currentBuildId: __BUILD_ID__ });
}

const DEV_SCENES = ['battle', 'audio', 'galaxy', 'gallery', 'shipgallery', 'cube'];
const sceneMode = new URLSearchParams(window.location.search).get('scene');

if (sceneMode !== null && DEV_SCENES.includes(sceneMode)) {
  const cover = createCover();
  void loadBehind(cover, loadDevScenes).then((dev) => {
    if (dev === null) window.location.search = '';
    else void dev.mountDevScene(sceneMode, cover);
  });
} else {
  openMenu();
}

function openMenu(): void {
  // Default boot (lobby.md): LobbyRoot is the FIRST screen on app boot.
  // Mount it on its OWN host element — NOT `#app`, which will hold the WebGL
  // canvas. Solid's render-disposer clears its container (`textContent = ''`)
  // on teardown. The lobby unmounts before the galaxy host is built (the
  // SceneManager lives inside runGalaxyHost), so the two never coexist.
  const lobbyHost = document.createElement('div');
  document.body.appendChild(lobbyHost);
  // The lobby mounts outside `#hud`, so it carries its own UI-scale binding —
  // this is also what makes the lobby Settings slider self-previewing.
  const unbindLobbyScale = bindUiScaleTarget(lobbyHost);

  // Everything a multiplayer game needs, there before a room is opened. When the
  // other player is connected, the game must start in that same turn: the guest
  // has to listen before the host sends the map (launchGalaxy.ts).
  let online: { readonly game: Game; readonly net: Multiplayer } | null = null;

  const invite = readInvite(window.location.href);
  if (invite !== null) history.replaceState(null, '', invite.rest);

  const lobby = mountLobbyRoot(lobbyHost, {
    invitedTo: invite?.roomId,
    // The production relay-backed signaling client. SP resolves without ever
    // touching it (the SP ModePicker calls onResolve directly); only the MP
    // host/guest routes drive a real WebRTC handshake through it.
    signalingClient: createLazySignalingClient(async () => {
      const [game, net] = await Promise.all([loadGame(), loadMultiplayer()]);
      game.getStage();
      online = { game, net };
      return net.createRelaySignalingClient();
    }),
    onResolve: (result, mp) => void start(result, mp),
  });

  const closeMenu = (): void => {
    lobby.dispose();
    unbindLobbyScale();
    lobbyHost.remove();
  };

  let starting = false;
  // For MP, `mp` carries the connected WebRtcPeer + this client's role/id for the
  // 2-peer bootstrap.
  const start = async (result: LobbyResult, mp?: MpHandoff): Promise<void> => {
    if (starting) return;
    starting = true;
    const cover = createCover();
    if (mp !== undefined) {
      if (online === null) throw new Error('a peer is connected, but the game is not loaded');
      closeMenu();
      void online.game.launchGalaxy(result, cover, { ...mp, net: online.net });
      return;
    }
    // The menu stays until the game is there, so that the player can go back to it.
    lobbyHost.inert = true;
    const game = await loadBehind(cover, loadGame);
    if (game === null) {
      cover.remove();
      lobbyHost.inert = false;
      starting = false;
      return;
    }
    closeMenu();
    void game.launchGalaxy(result, cover);
  };

  // Lobby music (docs/audio.md): start the lobby loop as soon as the
  // browser permits. Autoplay policy blocks audio until the first user gesture,
  // so queue the scene change behind the audio-unlock gate — it drains on the
  // first click / keydown / pointerdown (the player's first lobby navigation)
  // and crossfades out automatically when the galaxy host later fires
  // setMusicScene('galaxy').
  whenAudioUnlocked(() => setMusicScene('lobby'));

  // Get the game while the player looks at the menu, after the menu's own files.
  if (document.readyState === 'complete') fetchAhead(loadGame);
  else window.addEventListener('load', () => fetchAhead(loadGame), { once: true });
}
