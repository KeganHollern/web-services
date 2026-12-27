// Public surface of the galaxy replay determinism module. `canonicalize` owns
// the per-tick GalaxyState fingerprint; `fixture` owns the recorded-scenario
// schema + validator. The session-driving vehicles live in the test harness
// (tests/replay/) because they pull in fake transports and the AI test
// fixtures — replay *inputs* and the *canonicalizer* are domain code, but the
// headless driving rig is test infrastructure.
export * from './canonicalize';
export * from './fixture';
