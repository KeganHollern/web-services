// TurnstileWidget — the Cloudflare Turnstile human-verification widget (SECURITY).
//
// Rendered on the two connect surfaces (JoinRoomScreen for the guest, the host
// `verifying` state of CreateRoomScreen). It produces a single-use token the
// connect flow carries on the WS upgrade (`?ts=`), which the signaling Worker
// verifies before touching a room. This blocks bots
// from spamming room creation / brute-forcing room codes.
//
// ── Graceful degradation (mirrors the Worker's verify-skip) ──
// When `VITE_TURNSTILE_SITE_KEY` is absent (local dev / CI without a `.env.local`
// key), the widget renders nothing and immediately emits Cloudflare's documented
// dummy token, so the lobby flow works end-to-end with no keys. The paired Worker
// secret being absent means it skips verification, so the dummy token is accepted.
//
// ── Widget config is dashboard-side, not code ──
// Widget Mode = Managed and "skip future security rule challenges" = OFF are set
// on the widget in the Cloudflare dashboard. We pass no `appearance` so the
// managed widget self-presents (invisible/one-click, escalates only when
// suspicious).
//
// Why `solid-js/html` (not JSX): see EraPicker.ts header. The widget mounts via a
// `ref` + `onMount`; under Vitest's SSR stub neither fires, which is fine —
// `src/ui/**` rendering is coverage-exempt (docs/deployment.md) and smoke-verified.

import { onCleanup, onMount, type JSX } from 'solid-js';
import html from 'solid-js/html';

export const TURNSTILE_WIDGET_TESTID = 'turnstile-widget';

// Cloudflare's documented always-passing dummy token. Emitted when no site key
// is configured so dev/CI flows proceed; the keyless Worker accepts it.
export const TURNSTILE_DEV_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';

// Explicit-render mode so we call `turnstile.render()` ourselves (vs. the
// auto-render that scans for `.cf-turnstile` elements at script load).
const TURNSTILE_SCRIPT_SRC =
  'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

// The slice of the global Turnstile API we use (the script defines `turnstile`
// on `window`). Declared structurally — there is no npm type package wired here.
// We deliberately do NOT use `turnstile.ready()`: it throws a TurnstileError when
// api.js is loaded with async/defer (our loader is async), and we already gate on
// `script.onload`, so by the time we hold the API it is fully initialised.
interface TurnstileApi {
  render(
    el: HTMLElement,
    opts: {
      readonly sitekey: string;
      readonly callback: (token: string) => void;
      readonly 'expired-callback'?: () => void;
      readonly 'error-callback'?: () => void;
    },
  ): string;
  reset(widgetId?: string): void;
  remove(widgetId: string): void;
}

// `VITE_TURNSTILE_SITE_KEY` from the build environment / `.env.local`, else
// undefined (dev skip). Defensive cast so this typechecks without `vite/client`
// lib types and does not throw in a non-Vite runtime (same posture as
// realSignalingClient.ts).
function resolveSiteKey(): string | undefined {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env;
  const key = env?.VITE_TURNSTILE_SITE_KEY;
  return key !== undefined && key !== '' ? key : undefined;
}

// Load the Turnstile script once per document; resolves to the global API (or
// `null` if it can't load — non-browser, or a network/script failure).
let scriptPromise: Promise<TurnstileApi | null> | null = null;
function loadTurnstile(): Promise<TurnstileApi | null> {
  if (scriptPromise !== null) return scriptPromise;
  scriptPromise = new Promise<TurnstileApi | null>((resolve) => {
    const g = globalThis as { turnstile?: TurnstileApi; document?: Document };
    if (g.turnstile !== undefined) {
      resolve(g.turnstile);
      return;
    }
    const doc = g.document;
    if (doc === undefined) {
      resolve(null); // SSR / test runtime — no DOM.
      return;
    }
    const script = doc.createElement('script');
    script.src = TURNSTILE_SCRIPT_SRC;
    script.async = true;
    script.defer = true;
    script.onload = (): void =>
      resolve((globalThis as { turnstile?: TurnstileApi }).turnstile ?? null);
    script.onerror = (): void => resolve(null);
    doc.head.appendChild(script);
  });
  return scriptPromise;
}

export type TurnstileWidgetProps = {
  // Fires with a fresh token once the user is verified (or immediately with the
  // dummy token when no site key is configured).
  readonly onToken: (token: string) => void;
  // Fires when a token expires or the widget errors — the holder should drop any
  // stored token and disable submit until a new one arrives.
  readonly onExpire?: () => void;
  // Hands a `reset()` to the parent so a consumed token (after a failed connect)
  // can be refreshed.
  readonly onControls?: (controls: { readonly reset: () => void }) => void;
};

export function TurnstileWidget(props: TurnstileWidgetProps): JSX.Element {
  const siteKey = resolveSiteKey();
  let container: HTMLElement | undefined;
  let api: TurnstileApi | null = null;
  let widgetId: string | undefined;

  onMount(() => {
    if (siteKey === undefined) {
      // Dev / CI: no widget — emit the dummy token so the flow proceeds, and
      // expose a reset that just re-emits it.
      props.onToken(TURNSTILE_DEV_TOKEN);
      props.onControls?.({ reset: () => props.onToken(TURNSTILE_DEV_TOKEN) });
      return;
    }
    void loadTurnstile().then((t) => {
      if (t === null || container === undefined) return; // load failed — submit stays gated
      api = t;
      // No `turnstile.ready()` — see TurnstileApi note above; the API is ready
      // once `loadTurnstile()` resolves (it awaits `script.onload`).
      widgetId = t.render(container, {
        sitekey: siteKey,
        callback: (token: string) => props.onToken(token),
        'expired-callback': () => props.onExpire?.(),
        'error-callback': () => props.onExpire?.(),
      });
      props.onControls?.({
        reset: () => {
          if (widgetId !== undefined) t.reset(widgetId);
        },
      });
    });
  });

  onCleanup(() => {
    if (api !== null && widgetId !== undefined) {
      try {
        api.remove(widgetId);
      } catch {
        /* widget already gone */
      }
    }
  });

  return html`<div
    data-testid=${TURNSTILE_WIDGET_TESTID}
    style="display: flex; justify-content: center; min-height: 65px"
    ref=${(el: HTMLElement): void => {
      container = el;
    }}
  ></div>` as unknown as JSX.Element;
}
