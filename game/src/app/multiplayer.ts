// What only a game between two people needs. A download of its own, fetched when a room is opened or
// joined.

export { createWorkerSignalingClient } from '@net/realSignalingClient';
export { buildMultiplayerPeers } from '@net/mpBootstrap';
export { measureRtt, recommendInputDelay } from '@net/rttProbe';
export { receiveGalaxyInit, sendGalaxyInit } from '@net/galaxyInit';
