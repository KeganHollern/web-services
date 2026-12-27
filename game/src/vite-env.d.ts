/// <reference types="vite/client" />

// Injected by Vite `define` (see vite.config.ts). True for builds,
// false in the dev server and in tests. Gates dev-only overlays out of
// production.
declare const __PRODUCTION_DEPLOY__: boolean;

// Injected by Vite `define` (see vite.config.ts resolveBuildId): the name of
// this version (BUILD_ID, or else the commit from git, 'unknown' without git). Compared against the deployed
// /version.json by the update banner (src/ui/updateBanner.ts).
declare const __BUILD_ID__: string;
