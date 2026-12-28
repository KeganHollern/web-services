// Public surface of the lobby bootstrap module (lobby.md). `bootstrapSession`
// is the single galaxy-`Session` construction site; `resolveLobbyGalaxy` owns
// the new-game / load-save state resolution; the `*Binding` /
// `buildSinglePlayerPeers` helpers own faction + peer topology. `types`
// carries the `LobbyResult` / `FactionBinding` contract the Solid lobby
// screens (`@ui/lobby/*`) produce and re-export.
export * from './types';
export * from './bootstrap';
