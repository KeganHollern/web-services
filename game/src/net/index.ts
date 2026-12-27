// Public surface of the signaling layer (signaling.md). Exposes the
// `SignalingClient` seam + a stub for tests, plus the WebRTC connection
// primitives (`connectAsHost` / `connectAsGuest`) and the `WebRtcPeer` factory.

export {
  ROOM_ID_ALPHABET,
  ROOM_ID_LENGTH,
  SIGNALING_ERROR_STRINGS,
  generateRoomId,
  type GuestSession,
  type HostBootstrapPayload,
  type HostSession,
  type SignalingClient,
  type SignalingErrorCode,
} from './signaling';
export {
  STUB_GUEST_PAYLOAD,
  createStubPeer,
  createStubSignalingClient,
  type StubGuestSession,
  type StubHostSession,
  type StubSignalingClient,
  type StubSignalingDeps,
} from './signalingStub';
export { createWorkerSignalingClient, type WorkerSignalingDeps } from './realSignalingClient';
export {
  SignalingError,
  connectAsGuest,
  connectAsHost,
  type CreateConnection,
  type GuestConnectOptions,
  type HostConnectOptions,
  type OpenSocket,
  type SignalingSocket,
  type SignalingTransportOptions,
} from './peer';
export { createWebRtcPeer, type WebRtcPeerHandles } from './webrtcPeer';
export {
  MAX_RECOMMENDED_INPUT_DELAY,
  measureRtt,
  recommendInputDelay,
  type RttProbeOptions,
  type RttProbeResult,
} from './rttProbe';
export {
  bootstrapMultiplayerSession,
  buildMultiplayerPeers,
  type MultiplayerPeerSetOptions,
} from './mpBootstrap';
export {
  GALAXY_INIT_VERSION,
  receiveGalaxyInit,
  sendGalaxyInit,
  type GalaxyInitPayload,
  type ReceiveGalaxyInitOptions,
} from './galaxyInit';
