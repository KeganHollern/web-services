// Presentation-only tutorial state. Objectives auto-advance on live campaign
// state, while Back revisits any previous lesson without immediately advancing
// it again. Skip lesson is an explicit escape hatch after losses or detours.
import type { Emitter } from 'mitt';
import { createSignal, type Accessor } from 'solid-js';
import type { FactionId, GalaxySnapshot } from '@core/types';
import { galaxyBus, type GalaxyEvents } from '@galaxy/bus';
import type { Selection } from '@galaxy/selectionStore';
import {
  TUTORIAL_STEPS,
  type RecentEvents,
  type TutorialCtx,
  type TutorialStep,
} from './tutorialSteps';

export type TutorialController = {
  readonly currentIndex: Accessor<number>;
  readonly currentStep: Accessor<TutorialStep | null>;
  readonly highlight: Accessor<string | null>;
  readonly total: number;
  readonly canNext: Accessor<boolean>;
  readonly canBack: Accessor<boolean>;
  readonly canSkip: Accessor<boolean>;
  readonly isReviewing: Accessor<boolean>;
  next(): void;
  prev(): void;
  skip(): void;
  tick(galaxy: GalaxySnapshot, selection: Selection | null, timeMultiplier: number): void;
  dispose(): void;
};
export type CreateTutorialControllerOptions = {
  readonly localFactionId: FactionId;
  readonly bus?: Emitter<GalaxyEvents>;
  readonly steps?: readonly TutorialStep[];
};

export function createTutorialController(
  options: CreateTutorialControllerOptions,
): TutorialController {
  const bus = options.bus ?? galaxyBus;
  const steps = options.steps ?? TUTORIAL_STEPS;
  const total = steps.length;
  const [currentIndex, setCurrentIndex] = createSignal(0);
  const [furthestIndex, setFurthestIndex] = createSignal(0);
  const [currentStep, setCurrentStep] = createSignal<TutorialStep | null>(steps[0] ?? null);
  const [highlight, setHighlight] = createSignal<string | null>(null);
  const recent: RecentEvents = { victory: false };
  let disposed = false;
  let lastCtx: TutorialCtx | undefined;
  const onVictory = (event: GalaxyEvents['game-victory']): void => {
    recent.victory = event.winnerFactionId === options.localFactionId;
  };
  bus.on('game-victory', onVictory);

  function advanceTo(index: number): void {
    const clamped = Math.min(Math.max(index, 0), total);
    const step = steps[clamped] ?? null;
    setCurrentIndex(clamped);
    setFurthestIndex(Math.max(furthestIndex(), clamped));
    setCurrentStep(step);
    // Navigation should never leave the old spotlight over an unrelated
    // button until the next frame arrives.
    setHighlight(lastCtx === undefined ? null : (step?.highlight?.(lastCtx) ?? null));
  }
  const isReviewing = (): boolean => currentIndex() < furthestIndex();
  const canNext = (): boolean =>
    currentIndex() < total && (isReviewing() || currentStep()?.isComplete === undefined);
  const canBack = (): boolean => currentIndex() > 0;
  const canSkip = (): boolean =>
    currentIndex() < total && !isReviewing() && currentStep()?.isComplete !== undefined;

  return {
    currentIndex,
    currentStep,
    highlight,
    total,
    canNext,
    canBack,
    canSkip,
    isReviewing,
    next(): void {
      if (!disposed && canNext()) advanceTo(currentIndex() + 1);
    },
    prev(): void {
      if (!disposed && canBack()) advanceTo(currentIndex() - 1);
    },
    skip(): void {
      if (!disposed && canSkip()) advanceTo(currentIndex() + 1);
    },
    tick(galaxy, selection, timeMultiplier): void {
      if (disposed) return;
      const step = currentStep();
      if (step === null) return;
      lastCtx = {
        galaxy,
        selection,
        timeMultiplier,
        localFactionId: options.localFactionId,
        recent,
      };
      setHighlight(step.highlight?.(lastCtx) ?? null);
      // Reviewed objectives are read at the player's pace, even if their
      // historical condition is still true in the current galaxy.
      if (!isReviewing() && step.isComplete?.(lastCtx) === true) advanceTo(currentIndex() + 1);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      bus.off('game-victory', onVictory);
    },
  };
}
