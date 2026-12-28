// The Tutorial coach card — a corner overlay that shows the active step's
// instructions, a "Step N of M" progress line, and Next / Skip buttons, plus a
// best-effort spotlight ring + arrow over the UI element the step refers to.
//
// Follows the GameOverScreen.ts view + `mount*` conventions and the shared
// `theme.ts` chrome. Per docs/deployment.md, `src/ui/**` rendering is coverage-exempt
// (`solid-js/html` resolves to the SSR stub under Vitest); the testable surface
// is the pure step model (`tutorialSteps.ts`) + the controller seam
// (`tutorialController.ts`). The card is wired only for the Tutorial era.
//
// The card reads only the injected `TutorialController` (signals) + the DOM (to
// measure the spotlight target). It never touches the sim or the galaxy bus.

import type { JSX } from 'solid-js';
import { createSignal, onCleanup } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';

import { audioBus } from '@audio/bus';
import { COACH } from '@content/text/tutorial';

import { ACCENT, headerChrome, panelChrome } from '../theme';
import { getUiScale } from '../uiScale';
import type { TutorialController } from './tutorialController';

export const TUTORIAL_CARD_TESTID = 'tutorial-card';
export const TUTORIAL_NEXT_TESTID = 'tutorial-next';
export const TUTORIAL_BACK_TESTID = 'tutorial-back';
export const TUTORIAL_SKIP_TESTID = 'tutorial-skip-lesson';
export const TUTORIAL_MINIMIZE_TESTID = 'tutorial-minimize';
export const TUTORIAL_PROGRESS_TESTID = 'tutorial-progress';
export const TUTORIAL_SPOTLIGHT_TESTID = 'tutorial-spotlight';

// -----------------------------------------------------------------------------
// Styling
// -----------------------------------------------------------------------------

const CARD_WIDTH = 360;
const CARD_LEFT = 16;

// Bottom-left, above the HUD panels but BELOW the GameOverScreen (z 1000) and
// the pause menu — so the end-state / menu overlays always win.
//
// `aside` moves it next to the panels on the left instead of on top of them.
function cardStyle(visible: boolean, aside: boolean): string {
  return [
    'position: fixed',
    `left: ${
      aside
        ? `max(${CARD_LEFT}px, min(378px, calc(100vw / var(--ui-scale, 1) - ${CARD_WIDTH + CARD_LEFT}px)))`
        : `${CARD_LEFT}px`
    }`,
    'bottom: 16px',
    'z-index: 800',
    'box-sizing: border-box',
    `width: ${CARD_WIDTH}px`,
    'max-height: calc(100vh / var(--ui-scale, 1) - 120px)',
    'overflow-y: auto',
    // /var(--ui-scale): viewport units are scaled by the HUD's `zoom` (see
    // ui/uiScale.ts), so divide the cap back out to keep it screen-true.
    'max-width: calc(100vw / var(--ui-scale, 1) - 32px)',
    'display: ' + (visible ? 'flex' : 'none'),
    'flex-direction: column',
    'gap: 10px',
    'padding: 16px 18px',
    // The card itself catches clicks (its buttons); the rest of `#hud` stays
    // pointer-events:none so the map underneath remains usable.
    'pointer-events: auto',
    ...panelChrome(),
  ].join('; ');
}

const PROGRESS_STYLE = [
  'font-size: 11px',
  'letter-spacing: 0.16em',
  'text-transform: uppercase',
  'color: rgba(95, 230, 255, 0.75)',
].join('; ');

const TITLE_STYLE = ['margin: 0', 'font-size: 16px', ...headerChrome()].join('; ');

const BODY_STYLE = [
  'margin: 0',
  'font-size: 13px',
  'line-height: 1.5',
  'text-wrap: pretty',
  'color: rgba(234, 246, 255, 0.92)',
].join('; ');

const ACTIONS_STYLE = [
  'display: flex',
  'justify-content: space-between',
  'align-items: center',
  'gap: 8px',
  'margin-top: 2px',
].join('; ');

function nextButtonStyle(enabled: boolean): string {
  return [
    'padding: 7px 16px',
    'font-size: 13px',
    'font-family: inherit',
    `color: ${enabled ? '#04121a' : 'rgba(8, 18, 26, 0.5)'}`,
    `background: ${enabled ? ACCENT : 'rgba(95, 230, 255, 0.25)'}`,
    'border: none',
    'border-radius: 4px',
    `cursor: ${enabled ? 'pointer' : 'default'}`,
    'font-weight: 700',
    'letter-spacing: 0.04em',
  ].join('; ');
}

function backButtonStyle(enabled: boolean): string {
  return [
    'padding: 6px 12px',
    'font-size: 12px',
    'font-family: inherit',
    `color: ${enabled ? 'rgba(170, 208, 236, 0.8)' : 'rgba(120, 140, 160, 0.4)'}`,
    'background: transparent',
    `border: 1px solid ${enabled ? 'rgba(95, 230, 255, 0.25)' : 'rgba(95, 230, 255, 0.1)'}`,
    'border-radius: 4px',
    `cursor: ${enabled ? 'pointer' : 'default'}`,
  ].join('; ');
}

// A simple screen-space box (subset of DOMRect) the spotlight rings.
type Box = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
};

function rectOf(testId: string): Box | null {
  const el = document.querySelector(`[data-testid="${testId}"]`);
  if (el === null) return null;
  const r = el.getBoundingClientRect();
  // An unmounted / zero-size element (e.g. an off-screen label) is treated as
  // absent so the ring doesn't collapse to a dot.
  if (r.width === 0 && r.height === 0) return null;
  // getBoundingClientRect returns real viewport coordinates, but the spotlight
  // is positioned inside the `zoom`-scaled `#hud` (see ui/uiScale.ts), where
  // every px length is multiplied by the scale — divide the box back into the
  // zoomed coordinate space so the ring lands on the target at any UI scale.
  const z = getUiScale();
  return { left: r.left / z, top: r.top / z, width: r.width / z, height: r.height / z };
}

function unionBox(a: Box, b: Box): Box {
  const left = Math.min(a.left, b.left);
  const top = Math.min(a.top, b.top);
  const right = Math.max(a.left + a.width, b.left + b.width);
  const bottom = Math.max(a.top + a.height, b.top + b.height);
  return { left, top, width: right - left, height: bottom - top };
}

// The card's usual place is also where the list of battles is, and in a battle the
// panel to inspect ships. It has to leave both of them, and any row it points at,
// where the player can see and click them.
function isInTheWay(target: Box | null): boolean {
  const card = rectOf(TUTORIAL_CARD_TESTID);
  if (card === null) return false;
  const bottom = window.innerHeight / getUiScale() - 16;
  const top = bottom - card.height;
  return [target, rectOf('battle-tactical-panel')].some(
    (box) =>
      box !== null &&
      box.left < CARD_LEFT + CARD_WIDTH &&
      box.top < bottom &&
      box.top + box.height > top,
  );
}

// Resolve the screen box to ring for a highlight anchor. A `galaxy-node-<sys>`
// anchor (a planet's sphere) is unioned with its `galaxy-label-<sys>` name chip
// so the ring covers the whole world — body + title — together.
function boxForHighlight(testId: string): Box | null {
  const node = rectOf(testId);
  if (testId.startsWith('galaxy-node-')) {
    const label = rectOf(`galaxy-label-${testId.slice('galaxy-node-'.length)}`);
    if (node && label) return unionBox(node, label);
    return node ?? label;
  }
  return node;
}

// A ring drawn over the highlighted element. Positioned via a measured box.
function spotlightStyle(box: Box | null): string {
  if (box === null) return 'display: none';
  const pad = 6;
  return [
    'position: fixed',
    'pointer-events: none',
    'z-index: 790',
    `left: ${Math.round(box.left - pad)}px`,
    `top: ${Math.round(box.top - pad)}px`,
    `width: ${Math.round(box.width + pad * 2)}px`,
    `height: ${Math.round(box.height + pad * 2)}px`,
    'border: 2px solid ' + ACCENT,
    'border-radius: 6px',
    'box-shadow: 0 0 0 9999px rgba(4, 6, 12, 0.45), 0 0 16px rgba(95, 230, 255, 0.6)',
    'transition: left 90ms linear, top 90ms linear, width 90ms linear, height 90ms linear',
  ].join('; ');
}

// -----------------------------------------------------------------------------
// View
// -----------------------------------------------------------------------------

export type TutorialCoachCardProps = {
  readonly controller: TutorialController;
};

function TutorialCoachCardView(props: TutorialCoachCardProps): JSX.Element {
  const { controller } = props;

  // Measured bounding rect of the current spotlight target, refreshed on an
  // animation-frame loop so the ring tracks layout / scroll changes. Best-
  // effort: when no target is set (or it isn't mounted) the rect is null and
  // the ring hides.
  const [rect, setRect] = createSignal<Box | null>(null, {
    equals: (a, b) =>
      a === b ||
      (a !== null &&
        b !== null &&
        a.left === b.left &&
        a.top === b.top &&
        a.width === b.width &&
        a.height === b.height),
  });
  const [collapsed, setCollapsed] = createSignal(false);
  const [aside, setAside] = createSignal(false);

  let raf = 0;
  const measure = (): void => {
    const testId = collapsed() ? null : controller.highlight();
    const box = testId === null ? null : boxForHighlight(testId);
    setRect(box);
    if (!collapsed()) setAside(isInTheWay(box));
    raf = requestAnimationFrame(measure);
  };
  raf = requestAnimationFrame(measure);
  onCleanup(() => cancelAnimationFrame(raf));

  const onNext = (): void => {
    // Fresh objectives auto-advance; reviewed lessons advance manually.
    if (!controller.canNext()) return;
    audioBus.emit('ui.button', {});
    controller.next();
  };
  const onBack = (): void => {
    // Every prior lesson is available for review, including objectives.
    if (!controller.canBack()) return;
    audioBus.emit('ui.menuButton', {});
    controller.prev();
  };

  return html`
    <div>
      <div
        data-testid=${TUTORIAL_SPOTLIGHT_TESTID}
        style=${(): string => spotlightStyle(rect())}
      ></div>
      <div
        data-testid=${TUTORIAL_CARD_TESTID}
        role="dialog"
        aria-live="polite"
        aria-label=${COACH.label}
        style=${(): string => cardStyle(controller.currentStep() !== null && !collapsed(), aside())}
        onMouseDown=${(event: MouseEvent): void => event.stopPropagation()}
      >
        ${(): JSX.Element | null => {
          const step = controller.currentStep();
          if (step === null) return null;
          return html`
            <div
              style="display: flex; justify-content: space-between; align-items: center; gap: 8px;"
            >
              <span data-testid=${TUTORIAL_PROGRESS_TESTID} style=${PROGRESS_STYLE}>
                ${`${step.chapter ?? COACH.name} · ${controller.currentIndex() + 1} / ${controller.total}`}
              </span>
              <button
                type="button"
                data-testid=${TUTORIAL_MINIMIZE_TESTID}
                title=${COACH.minimize}
                aria-label=${COACH.minimize}
                style=${backButtonStyle(true)}
                onClick=${(): void => {
                  setCollapsed(true);
                }}
              >
                −
              </button>
            </div>
            <progress
              aria-label=${COACH.progress}
              value=${controller.currentIndex()}
              max=${controller.total}
              style="width: 100%; height: 4px; accent-color: #5fe6ff;"
            ></progress>
            <h2 style=${TITLE_STYLE}>${step.title}</h2>
            <p style=${BODY_STYLE}>${step.body}</p>
            <span style="font-size: 11px; color: #a6bfd2;">
              ${controller.isReviewing()
                ? COACH.reviewing
                : step.isComplete === undefined
                  ? COACH.reading
                  : COACH.acting}
            </span>
            <div style=${ACTIONS_STYLE}>
              <button
                type="button"
                data-testid=${TUTORIAL_BACK_TESTID}
                disabled=${!controller.canBack()}
                style=${backButtonStyle(controller.canBack())}
                onClick=${onBack}
              >
                ${COACH.back}
              </button>
              <button
                type="button"
                data-testid=${TUTORIAL_SKIP_TESTID}
                style=${backButtonStyle(true) + (controller.canSkip() ? '' : '; display: none')}
                onClick=${(): void => {
                  audioBus.emit('ui.button', {});
                  controller.skip();
                }}
              >
                ${COACH.skip}
              </button>
              <button
                type="button"
                data-testid=${TUTORIAL_NEXT_TESTID}
                disabled=${!controller.canNext()}
                style=${nextButtonStyle(controller.canNext())}
                onClick=${onNext}
              >
                ${COACH.next}
              </button>
            </div>
          ` as unknown as JSX.Element;
        }}
      </div>
      <button
        type="button"
        data-testid="tutorial-resume-guide"
        aria-label=${COACH.show}
        style=${(): string =>
          // Always beside the panels: the list of battles stays free.
          cardStyle(controller.currentStep() !== null && collapsed(), true) +
          '; width: auto; padding: 10px 14px; font: inherit; cursor: pointer;'}
        onClick=${(): void => {
          setCollapsed(false);
        }}
      >
        ${(): string =>
          COACH.minimized({ lesson: controller.currentIndex() + 1, total: controller.total })}
      </button>
    </div>
  ` as unknown as JSX.Element;
}

export type MountedTutorialCoachCard = {
  // Tear down the Solid root (and the rAF loop via onCleanup). Idempotent.
  dispose(): void;
};

export function mountTutorialCoachCard(
  root: HTMLElement,
  props: TutorialCoachCardProps,
): MountedTutorialCoachCard {
  const disposeFn = render(() => TutorialCoachCardView(props), root);
  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      disposeFn();
    },
  };
}
