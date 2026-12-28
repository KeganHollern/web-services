// Shared "return to lobby" teardown (used by both the GameOverScreen *Return
// to lobby* button and the PauseMenu *Quit to lobby* button), so the two
// surfaces unwind the in-game session the exact same way.
//
// The sequence:
//   1. Dispose the active Session — `Session.stop()` unsubscribes the clock
//      and closes every peer (in MP this disconnects the WebRtcPeer from
//      signaling cleanly, sessions.md lifecycle).
//   2. Tear down the SceneManager — disposes the galaxy scene + every live
//      battle so no Three.js scene graph survives.
//   3. Remount the lobby. The game uses a full `window.location.reload()`,
//      so a SceneManager and a LobbyRoot never exist at the same time.
//
// Why a helper that takes callbacks rather than importing Session /
// SceneManager directly: keeps `ui/` free of session/render imports (the
// GameOverScreen / PauseMenu are pure UI surfaces) and makes the unwind
// order unit-testable without a real Session or DOM.
//
// Idempotent: the returned function runs the teardown at most once. A
// double-click on the button — or a click on one surface's button while the
// other is also mounted — must not stop an already-stopped Session or kick
// off a second reload.

export type ReturnToLobbyDeps = {
  // Stop the active Session (`Session.stop()`).
  readonly disposeSession: () => void;
  // Tear down the SceneManager (`SceneManager.dispose()`).
  readonly disposeSceneManager: () => void;
  // Remount the lobby. Interim: `window.location.reload()`. Future: mount
  // LobbyRoot in place.
  readonly remountLobby: () => void;
};

export function createReturnToLobby(deps: ReturnToLobbyDeps): () => void {
  let returning = false;
  return (): void => {
    if (returning) return;
    returning = true;
    deps.disposeSession();
    deps.disposeSceneManager();
    deps.remountLobby();
  };
}
