// LobbyBackdrop — the full-screen pictures that sit BEHIND the lobby cards
// (LobbyRoot.ts): stills of the game's own ships and worlds. Cycles through
// `src/assets/art/*.jpg` in a reshuffled random order, fading the current image
// OUT to black, pausing on black for a beat, then fading the NEXT image IN —
// never a direct image-to-image crossfade, which would lay two skies over each
// other.
//
// Why this is plain imperative DOM rather than a Solid component: the rotation
// is a wall-clock-timed state machine (fade → hold → fade → black → repeat),
// which is a poor fit for Solid's reactive model and trivial to reason about as
// a self-contained `setTimeout` chain. `src/ui` is exempt from the determinism
// contract (determinism.md / eslint.config.js SIM_DIRS) and from unit-test
// coverage (docs/deployment.md), so `Math.random` + `setTimeout` +
// manual smoke are the right tools. `LobbyRootView` owns the single instance
// (created once on the persistent root so navigating between lobby sub-screens
// does NOT restart the rotation) and calls `dispose()` on lobby teardown, which
// clears every pending timer.
//
// Asset pipeline: the art is LFS-tracked under `src/assets/art/` and pulled in
// via Vite `import.meta.glob` with `?url`, so Vite content-hashes each JPG into
// the bundle and the rotation auto-enumerates whatever is committed — dropping
// a new `.jpg` into `src/assets/art/` adds it to the rotation with no code
// change. The 16:9 frames are sized with `background-size: cover` so they fill
// any viewport (cropping the overflow axis) rather than letterboxing. The
// pictures are rendered by `tools/menu-art/render.mjs`, with their subjects left
// and right of the card.

// Stable, sorted list of bundled artwork URLs. `import.meta.glob` returns an
// unordered map keyed by source path; sort by path so the shuffle below has a
// deterministic input set (the *display* order is randomized, but the pool
// itself shouldn't depend on glob enumeration order).
const ART_MODULES = import.meta.glob('@assets/art/*.jpg', {
  eager: true,
  query: '?url',
  import: 'default',
});
const ART_URLS: readonly string[] = Object.entries(ART_MODULES)
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([, url]) => url as string);

// An upright window shows only about a quarter of a picture's width, and the card
// covers all but the top and bottom of that. These say which part, in % of
// `background-position`, so that a ship or a world shows above or below it.
const FOCUS_X: Readonly<Record<string, number>> = {
  'after-the-fight': 35,
  'convoy-over-kalayo': 36,
  'exchange-of-fire': 78,
  'leaving-perpetua': 12,
  'line-over-hanki': 85,
  'line-over-vanterpool': 25,
  'lone-frigate': 65,
  'two-fleets': 88,
};
const FOCUS_BY_URL = new Map(
  Object.entries(ART_MODULES).map(([path, url]) => [
    url as string,
    FOCUS_X[path.replace(/^.*\/|\.jpg$/g, '')] ?? 50,
  ]),
);

// Test id — exported so manual smoke / any future harness can grep the exact
// selector (mirrors LOBBY_ROOT_TESTID etc. in LobbyRoot.ts).
export const LOBBY_BACKDROP_TESTID = 'lobby-backdrop';

// Timing (ms). One image's lifecycle is FADE_IN → HOLD → FADE_OUT → BLACK.
const FADE_MS = 1800; // opacity fade in / out
const FIRST_FADE_MS = 900; // the first picture comes quicker, so the menu doesn't open on black
const HOLD_MS = 6500; // fully-visible dwell
const BLACK_MS = 700; // pause on pure black between images

// When pictures fail to load, wait longer after each failure, and stop once the
// whole set has failed this many times in a row: the server is gone, and the
// menu works without them.
const RETRY_FIRST_MS = 500;
const RETRY_MAX_MS = 10_000;
const RETRY_ROUNDS = 3;

// Ken Burns — a slow scale/drift over the whole visible window keeps the static
// art feeling alive without ever revealing an edge (the container clips
// overflow; start scale > 1 guarantees the drift translate stays covered). Kept
// small, because the ships are near the sides and a zoom pushes them out.
const KB_START_SCALE = 1.03;
const KB_END_SCALE = 1.1;
const KB_MAX_DRIFT_PCT = 1.4; // max |translate| on each axis, in %

// The darkening that keeps it a *background*: a flat scrim knocks the whole
// frame back, and a weak vignette rounds off the corners. Not more than this:
// the pictures are dark themselves, and the cards bring their own dark ground.
const SCRIM_BACKGROUND = [
  'radial-gradient(ellipse at 50% 45%, rgba(3, 6, 14, 0) 45%, rgba(2, 4, 10, 0.45) 100%)',
  'linear-gradient(rgba(4, 7, 16, 0.2), rgba(4, 7, 16, 0.2))',
].join(', ');

export type LobbyBackdrop = {
  // The detached root node — interpolated into the LobbyRoot template and
  // mounted by Solid behind the content layer.
  readonly element: HTMLElement;
  // Stop the rotation and clear every pending timer. Idempotent; called from
  // LobbyRootView's onCleanup when the lobby unmounts.
  dispose(): void;
};

// Fisher-Yates shuffle (UI-local; non-deterministic by design — the rotation
// order should differ run-to-run). Returns a new array; input untouched.
function shuffle(source: readonly string[]): string[] {
  const out = source.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// A randomized Ken Burns end pose — slight zoom plus a small directional drift.
function kenBurnsEndTransform(): string {
  const dx = (Math.random() * 2 - 1) * KB_MAX_DRIFT_PCT;
  const dy = (Math.random() * 2 - 1) * KB_MAX_DRIFT_PCT;
  return `scale(${KB_END_SCALE}) translate(${dx.toFixed(2)}%, ${dy.toFixed(2)}%)`;
}

export function createLobbyBackdrop(): LobbyBackdrop {
  const root = document.createElement('div');
  root.dataset.testid = LOBBY_BACKDROP_TESTID;
  // Purely decorative — keep it off the accessibility tree.
  root.setAttribute('aria-hidden', 'true');
  Object.assign(root.style, {
    position: 'absolute',
    inset: '0',
    overflow: 'hidden',
    // The "black" the images fade to/from. A near-black deep-space blue rather
    // than pure #000 so it sits on-theme with the rest of the lobby chrome.
    background: '#04070e',
    zIndex: '0',
    pointerEvents: 'none',
  });

  // The single image layer. Fading its opacity to 0 reveals the black root
  // behind it (fade-to-black); swapping `background-image` while invisible and
  // fading back to 1 is the fade-into-next. One layer is enough precisely
  // because the transition routes through black rather than crossfading.
  const image = document.createElement('div');
  Object.assign(image.style, {
    position: 'absolute',
    inset: '0',
    backgroundSize: 'cover',
    backgroundPosition: 'center',
    backgroundRepeat: 'no-repeat',
    opacity: '0',
    transform: `scale(${KB_START_SCALE})`,
    willChange: 'opacity, transform',
  });
  root.appendChild(image);

  const scrim = document.createElement('div');
  Object.assign(scrim.style, {
    position: 'absolute',
    inset: '0',
    background: SCRIM_BACKGROUND,
    pointerEvents: 'none',
  });
  root.appendChild(scrim);

  let disposed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number): void => {
    const id = setTimeout(() => {
      timers.delete(id);
      if (!disposed) fn();
    }, ms);
    timers.add(id);
  };

  // Reshuffled draw bag, so every image appears once per pass and the order
  // reshuffles each pass — avoids the clumping a per-step `Math.random` pick
  // would produce.
  let bag: string[] = [];
  let last: string | undefined;
  const nextUrl = (): string => {
    if (bag.length === 0) {
      bag = shuffle(ART_URLS);
      // Avoid an immediate repeat across a reshuffle boundary: we draw from the
      // end, so if the next-to-draw equals the last shown, swap it to the front.
      if (bag.length > 1 && bag[bag.length - 1] === last) {
        [bag[0], bag[bag.length - 1]] = [bag[bag.length - 1], bag[0]];
      }
    }
    const url = bag.pop() as string;
    last = url;
    return url;
  };

  const show = (url: string): void => {
    image.style.backgroundImage = `url("${url}")`;
    const upright = window.innerHeight > window.innerWidth;
    image.style.backgroundPosition = `${(upright && FOCUS_BY_URL.get(url)) || 50}% 50%`;
  };

  // Fade the given (already-loaded) image in, hold, fade out, then show the next
  // one after the black pause. That one loads meanwhile.
  const reveal = (url: string, fadeIn = FADE_MS): void => {
    // Snap to the start pose with transitions OFF so the fade always begins
    // from black at the start scale (no carry-over from the previous image).
    image.style.transition = 'none';
    show(url);
    image.style.opacity = '0';
    image.style.transform = `scale(${KB_START_SCALE})`;
    // Force a reflow so the start pose is committed before we re-enable
    // transitions — otherwise the browser coalesces both writes and skips the
    // fade-in entirely.
    void image.offsetWidth;
    // Opacity fades over `fadeIn`; the Ken Burns transform drifts across the
    // entire visible window (in + hold + out) for a continuous slow push.
    image.style.transition = `opacity ${fadeIn}ms ease, transform ${fadeIn + HOLD_MS + FADE_MS}ms linear`;
    image.style.opacity = '1';
    image.style.transform = kenBurnsEndTransform();

    const next = loadNext();
    later(() => {
      image.style.transitionDuration = `${FADE_MS}ms, ${fadeIn + HOLD_MS + FADE_MS}ms`;
      image.style.opacity = '0'; // fade out to black
      later(() => void next.then((url) => revealIfAny(url)), FADE_MS + BLACK_MS); // black pause, then next image
    }, fadeIn + HOLD_MS);
  };
  const revealIfAny = (url: string | undefined, fadeIn?: number): void => {
    if (url !== undefined && !disposed) reveal(url, fadeIn);
  };

  // Load the next image off-screen; its fade only starts once it is decoded, so
  // the first frame is the full image rather than a half-loaded flash. On error,
  // go on to the following image. Gives nothing when it is time to give up.
  let failures = 0;
  const loadNext = async (): Promise<string | undefined> => {
    while (!disposed && failures < ART_URLS.length * RETRY_ROUNDS) {
      const url = nextUrl();
      const pre = new Image();
      pre.src = url;
      try {
        await pre.decode();
        failures = 0;
        return url;
      } catch {
        const pause = Math.min(RETRY_FIRST_MS * 2 ** failures, RETRY_MAX_MS);
        failures++;
        await new Promise<void>((resolve) => later(resolve, pause));
      }
    }
    return undefined;
  };

  const prefersReducedMotion =
    typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

  if (ART_URLS.length === 0) {
    // No art bundled — leave the deep-space base color showing.
  } else if (prefersReducedMotion || ART_URLS.length === 1) {
    // Respect reduced-motion (and the single-image degenerate case): show one
    // still frame, no fades, no Ken Burns.
    const url = ART_URLS[Math.floor(Math.random() * ART_URLS.length)];
    image.style.transform = 'scale(1.04)';
    show(url);
    image.style.opacity = '1';
  } else {
    // Kick off after a frame so the node is laid out in the document before the
    // first transition runs (the transition is a no-op on a detached node).
    requestAnimationFrame(() => {
      if (!disposed) void loadNext().then((url) => revealIfAny(url, FIRST_FADE_MS));
    });
  }

  return {
    element: root,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const id of timers) clearTimeout(id);
      timers.clear();
    },
  };
}
