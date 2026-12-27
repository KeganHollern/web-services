// @vitest-environment node
//
// Coverage for the Tutorial step machine + galaxy-bus seam. `src/ui/**`
// rendering is coverage-exempt per docs/deployment.md, but the controller and step
// predicates are pure logic and worth testing Node-side: inject a fresh emitter
// + synthetic galaxy snapshots and drive `tick()` through the ordered steps.

import { describe, expect, test } from 'vitest';
import mitt from 'mitt';

import { tutorialStepTexts, type TutorialStepId } from '@content/text/tutorial';
import { seedTutorial } from '@core/scenarios/index';
import type { FactionId, GalaxySnapshot } from '@core/types';
import type { GalaxyEvents } from '@galaxy/bus';
import type { Selection } from '@galaxy/selectionStore';

import { createTutorialController } from '../tutorialController';
import { HOME_PLANET, TUTORIAL_STEPS, type TutorialStep } from '../tutorialSteps';

function snapshot(overrides: Partial<GalaxySnapshot> = {}): GalaxySnapshot {
  return {
    tick: 0,
    rngSeed: 0,
    era: 'tutorial',
    factions: [],
    planets: [],
    fleets: [],
    hyperlanes: [],
    encounters: [],
    techState: { charter: {}, marshalate: {} },
    victoryRule: 'eliminate',
    ...overrides,
  } as GalaxySnapshot;
}

function planet(systemId: string, id: string, ownerId: FactionId | null, extra: object = {}) {
  return {
    id,
    systemId,
    ownerId,
    production: { queue: [] },
    garrison: [],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
    ...extra,
  };
}

function fleet(id: string, ownerFactionId: FactionId, systemId: string) {
  return {
    id,
    ownerFactionId,
    location: { kind: 'docked' as const, systemId },
    ships: [{ id: `${id}-s0`, shipClass: 'frigate' as const, hp: { current: 1, max: 1 }, xp: 0 }],
  };
}

const planetSel = (planetId: string): Selection => ({ kind: 'planet', planetId });
const onlyStep = (id: TutorialStepId): TutorialStep[] => TUTORIAL_STEPS.filter((s) => s.id === id);

describe('createTutorialController — lifecycle + gating', () => {
  test('starts at step 0 with the first step active', () => {
    const c = createTutorialController({ localFactionId: 'charter', bus: mitt<GalaxyEvents>() });
    expect(c.currentIndex()).toBe(0);
    expect(c.currentStep()?.id).toBe('welcome');
    expect(c.total).toBe(TUTORIAL_STEPS.length);
    c.dispose();
  });

  test('Next gates new objectives while Back can review every completed lesson', () => {
    let objDone = false;
    const steps: TutorialStep[] = [
      { id: 'i1', title: '', body: '' }, // informational
      { id: 'o1', title: '', body: '', isComplete: () => objDone }, // objective
      { id: 'i2', title: '', body: '' }, // informational
    ];
    const c = createTutorialController({
      localFactionId: 'charter',
      steps,
      bus: mitt<GalaxyEvents>(),
    });

    // i1 (info, first): Next yes, Back no.
    expect(c.canNext()).toBe(true);
    expect(c.canBack()).toBe(false);
    c.next();
    expect(c.currentStep()?.id).toBe('o1');

    // o1 (objective): Next blocked (must act); Back yes (prev i1 is info).
    expect(c.canNext()).toBe(false);
    expect(c.canBack()).toBe(true);
    c.next(); // no-op
    expect(c.currentStep()?.id).toBe('o1');

    // Complete the objective via tick → i2.
    objDone = true;
    c.tick(snapshot(), null, 0);
    expect(c.currentStep()?.id).toBe('i2');

    // Review the completed objective without immediately auto-advancing.
    expect(c.canNext()).toBe(true);
    expect(c.canBack()).toBe(true);
    c.prev();
    expect(c.currentStep()?.id).toBe('o1');
    expect(c.isReviewing()).toBe(true);
    expect(c.canNext()).toBe(true);
    c.tick(snapshot(), null, 1);
    expect(c.currentStep()?.id).toBe('o1');
    c.next();
    expect(c.currentStep()?.id).toBe('i2');
    expect(c.isReviewing()).toBe(false);
    c.dispose();
  });

  test('next()/prev() respect the gates', () => {
    const steps: TutorialStep[] = [
      { id: 'i1', title: '', body: '' },
      { id: 'i2', title: '', body: '' },
    ];
    const c = createTutorialController({
      localFactionId: 'charter',
      steps,
      bus: mitt<GalaxyEvents>(),
    });
    c.next(); // i1 → i2 (both info)
    expect(c.currentIndex()).toBe(1);
    expect(c.canBack()).toBe(true); // prev i1 is info
    c.prev();
    expect(c.currentIndex()).toBe(0);
    c.dispose();
  });
});

describe('createTutorialController — step predicates', () => {
  test('welcome is Next-gated; next() advances to select-home', () => {
    const c = createTutorialController({ localFactionId: 'charter', bus: mitt<GalaxyEvents>() });
    c.tick(snapshot(), null, 0);
    expect(c.currentStep()?.id).toBe('welcome');
    c.next();
    expect(c.currentStep()?.id).toBe('select-home');
    c.dispose();
  });

  test('select-home auto-advances when the home planet is selected', () => {
    const c = createTutorialController({
      localFactionId: 'charter',
      steps: onlyStep('select-home'),
      bus: mitt<GalaxyEvents>(),
    });
    c.tick(snapshot(), null, 0);
    expect(c.currentStep()?.id).toBe('select-home');
    c.tick(snapshot(), planetSel(HOME_PLANET), 0);
    expect(c.currentStep()).toBeNull();
    c.dispose();
  });

  test('set-pace completes only when the time multiplier is 1×', () => {
    const c = createTutorialController({
      localFactionId: 'charter',
      steps: onlyStep('set-pace'),
      bus: mitt<GalaxyEvents>(),
    });
    c.tick(snapshot(), null, 4);
    expect(c.currentStep()?.id).toBe('set-pace');
    c.tick(snapshot(), null, 1);
    expect(c.currentStep()).toBeNull();
    c.dispose();
  });

  test('capture-neutral completes when the neutral world becomes charter-owned', () => {
    const c = createTutorialController({
      localFactionId: 'charter',
      steps: onlyStep('capture-neutral'),
      bus: mitt<GalaxyEvents>(),
    });
    c.tick(snapshot({ planets: [planet('system-01', 'planet-01', null)] as never }), null, 1);
    expect(c.currentStep()?.id).toBe('capture-neutral');
    c.tick(snapshot({ planets: [planet('system-01', 'planet-01', 'charter')] as never }), null, 1);
    expect(c.currentStep()).toBeNull();
    c.dispose();
  });

  test('attack-defended opens the inspector lesson during its battle, not after an unrelated battle event', () => {
    const bus = mitt<GalaxyEvents>();
    const c = createTutorialController({
      localFactionId: 'charter',
      steps: onlyStep('attack-defended'),
      bus,
    });
    c.tick(
      snapshot({ fleets: [fleet('f-marshalate', 'marshalate', 'system-02')] as never }),
      null,
      1,
    );
    expect(c.currentStep()?.id).toBe('attack-defended');
    bus.emit('battle-ended', {
      encounterId: 'e0',
      outcome: 'side-wiped',
      durationTicks: 1,
    } as never);
    c.tick(
      snapshot({ fleets: [fleet('f-marshalate', 'marshalate', 'system-02')] as never }),
      null,
      1,
    );
    expect(c.currentStep()?.id).toBe('attack-defended');
    c.tick(snapshot({ encounters: [{ id: 'e1', systemId: 'system-02' }] as never }), null, 1);
    expect(c.currentStep()).toBeNull();
    c.dispose();
  });

  test('take-defended completes when the defended world becomes charter-owned', () => {
    const c = createTutorialController({
      localFactionId: 'charter',
      steps: onlyStep('take-defended'),
      bus: mitt<GalaxyEvents>(),
    });
    c.tick(snapshot({ planets: [planet('system-02', 'planet-02', null)] as never }), null, 1);
    expect(c.currentStep()?.id).toBe('take-defended');
    c.tick(snapshot({ planets: [planet('system-02', 'planet-02', 'charter')] as never }), null, 1);
    expect(c.currentStep()).toBeNull();
    c.dispose();
  });

  test('capture-home completes when the last enemy world becomes charter-owned', () => {
    const c = createTutorialController({
      localFactionId: 'charter',
      steps: onlyStep('capture-home'),
      bus: mitt<GalaxyEvents>(),
    });
    c.tick(
      snapshot({ planets: [planet('system-03', 'planet-03', 'marshalate')] as never }),
      null,
      1,
    );
    expect(c.currentStep()?.id).toBe('capture-home');
    c.tick(snapshot({ planets: [planet('system-03', 'planet-03', 'charter')] as never }), null, 1);
    expect(c.currentStep()).toBeNull();
    c.dispose();
  });

  test('capture-home also completes on a game-victory bus event', () => {
    const bus = mitt<GalaxyEvents>();
    const c = createTutorialController({
      localFactionId: 'charter',
      steps: onlyStep('capture-home'),
      bus,
    });
    c.tick(
      snapshot({ planets: [planet('system-03', 'planet-03', 'marshalate')] as never }),
      null,
      1,
    );
    expect(c.currentStep()?.id).toBe('capture-home');
    bus.emit('game-victory', { winnerFactionId: 'charter', tick: 5 } as never);
    c.tick(
      snapshot({ planets: [planet('system-03', 'planet-03', 'marshalate')] as never }),
      null,
      1,
    );
    expect(c.currentStep()).toBeNull();
    c.dispose();
  });

  test('tick computes the active step highlight anchor', () => {
    const c = createTutorialController({
      localFactionId: 'charter',
      steps: onlyStep('select-home'),
      bus: mitt<GalaxyEvents>(),
    });
    c.tick(snapshot(), null, 0);
    expect(c.highlight()).toBe(`galaxy-hud-system-${HOME_PLANET}`);
    c.dispose();
  });

  test('dispose detaches bus handlers (no advance after dispose)', () => {
    const bus = mitt<GalaxyEvents>();
    const c = createTutorialController({
      localFactionId: 'charter',
      steps: onlyStep('capture-home'),
      bus,
    });
    c.dispose();
    bus.emit('game-victory', { winnerFactionId: 'charter', tick: 1 } as never);
    // The world is still marshalate-held + the victory handler is detached → no advance.
    c.tick(
      snapshot({ planets: [planet('system-03', 'planet-03', 'marshalate')] as never }),
      null,
      1,
    );
    expect(c.currentStep()?.id).toBe('capture-home');
    c.dispose();
  });
});

describe('tutorial recovery and expanded lessons', () => {
  test('Skip lesson moves past an impossible objective without changing game state', () => {
    const galaxy = snapshot();
    const before = JSON.stringify(galaxy);
    const c = createTutorialController({
      localFactionId: 'charter',
      bus: mitt<GalaxyEvents>(),
      steps: [
        { id: 'lost-ships', title: '', body: '', isComplete: () => false },
        { id: 'recovery', title: '', body: '' },
      ],
    });
    c.tick(galaxy, null, 0);
    expect(c.canNext()).toBe(false);
    expect(c.canSkip()).toBe(true);
    c.skip();
    expect(c.currentStep()?.id).toBe('recovery');
    expect(c.canSkip()).toBe(false);
    expect(JSON.stringify(galaxy)).toBe(before);
    c.prev();
    expect(c.currentStep()?.id).toBe('lost-ships');
    expect(c.canNext()).toBe(true);
    c.dispose();
  });

  test('already deployed ships satisfy both construction objectives', () => {
    const squadron = fleet('f-player', 'charter', 'system-01');
    const galaxy = snapshot({
      fleets: [
        { ...squadron, ships: [squadron.ships[0], squadron.ships[0], squadron.ships[0]] },
      ] as never,
    });
    for (const id of ['build-fleet', 'let-time-flow'] as const) {
      const c = createTutorialController({
        localFactionId: 'charter',
        bus: mitt<GalaxyEvents>(),
        steps: onlyStep(id),
      });
      c.tick(galaxy, null, 1);
      expect(c.currentStep()).toBeNull();
      c.dispose();
    }
  });

  test('enemy ships and a captured home shipyard do not satisfy player construction', () => {
    const c = createTutorialController({
      localFactionId: 'charter',
      bus: mitt<GalaxyEvents>(),
      steps: onlyStep('build-fleet'),
    });
    c.tick(
      snapshot({
        planets: [
          planet('system-00', HOME_PLANET, 'marshalate', { production: { queue: [{}, {}, {}] } }),
        ] as never,
        fleets: [fleet('enemy', 'marshalate', 'system-00')] as never,
      }),
      null,
      1,
    );
    expect(c.currentStep()?.id).toBe('build-fleet');
    c.dispose();
  });

  test('moving onward after capturing the neutral world does not strand the arrival objective', () => {
    const c = createTutorialController({
      localFactionId: 'charter',
      bus: mitt<GalaxyEvents>(),
      steps: onlyStep('move-to-neutral'),
    });
    c.tick(
      snapshot({
        planets: [planet('system-01', 'planet-01', 'charter')] as never,
        fleets: [fleet('player', 'charter', 'system-02')] as never,
      }),
      null,
      1,
    );
    expect(c.currentStep()).toBeNull();
    c.dispose();
  });

  test('the picket victory objective requires surviving presence, not just a battle ending', () => {
    const bus = mitt<GalaxyEvents>();
    const c = createTutorialController({
      localFactionId: 'charter',
      bus,
      steps: onlyStep('win-picket'),
    });
    bus.emit('battle-ended', {
      encounterId: 'lost',
      outcome: 'side-wiped',
      durationTicks: 12,
    } as never);
    c.tick(snapshot(), null, 1);
    expect(c.currentStep()?.id).toBe('win-picket');
    c.tick(
      snapshot({
        fleets: [fleet('player', 'charter', 'system-02')] as never,
        encounters: [{ id: 'active', systemId: 'system-02' }] as never,
      }),
      null,
      1,
    );
    expect(c.currentStep()?.id).toBe('win-picket');
    c.tick(snapshot({ fleets: [fleet('player', 'charter', 'system-02')] as never }), null, 1);
    expect(c.currentStep()).toBeNull();
    c.dispose();
  });

  test('merge only concerns the conquered system, so a reserve fleet elsewhere does not block it', () => {
    const c = createTutorialController({
      localFactionId: 'charter',
      bus: mitt<GalaxyEvents>(),
      steps: onlyStep('merge-fleets'),
    });
    c.tick(
      snapshot({
        planets: [planet('system-02', 'planet-02', 'charter')] as never,
        fleets: [
          fleet('combined', 'charter', 'system-02'),
          fleet('reserve', 'charter', 'system-00'),
        ] as never,
      }),
      null,
      1,
    );
    expect(c.currentStep()).toBeNull();
    c.dispose();
  });

  test('an enemy victory does not complete the player campaign lesson', () => {
    const bus = mitt<GalaxyEvents>();
    const c = createTutorialController({
      localFactionId: 'charter',
      bus,
      steps: onlyStep('capture-home'),
    });
    bus.emit('game-victory', { winnerFactionId: 'marshalate', tick: 1 } as never);
    c.tick(snapshot(), null, 1);
    expect(c.currentStep()?.id).toBe('capture-home');
    c.dispose();
  });

  test('navigation refreshes highlights immediately and dispose blocks later state changes', () => {
    const c = createTutorialController({
      localFactionId: 'charter',
      bus: mitt<GalaxyEvents>(),
      steps: [
        { id: 'first', title: '', body: '', highlight: () => 'one' },
        { id: 'second', title: '', body: '', highlight: () => 'two' },
      ],
    });
    c.tick(snapshot(), null, 1);
    expect(c.highlight()).toBe('one');
    c.next();
    expect(c.highlight()).toBe('two');
    c.dispose();
    c.next();
    c.prev();
    expect(c.currentStep()?.id).toBe('second');
  });

  test('new mechanics are short chapter lessons and upgrades never spend the opening squadron budget', () => {
    const ids = new Set(TUTORIAL_STEPS.map((step) => step.id));
    expect(ids.size).toBe(TUTORIAL_STEPS.length);
    for (const id of [
      'sensors',
      'route-controls',
      'combat-roles',
      'watch-battle',
      'repair-ships',
      'planet-upgrades',
      'support-upgrades',
      'save-and-shortcuts',
    ] as const) {
      const step = onlyStep(id)[0]!;
      expect(step.chapter).toBeTruthy();
      expect(step.body.split(/\s+/).length).toBeLessThan(75);
    }
    expect(onlyStep('planet-upgrades')[0]!.isComplete).toBeUndefined();
    expect(onlyStep('support-upgrades')[0]!.isComplete).toBeUndefined();
    expect(TUTORIAL_STEPS.findIndex((step) => step.id === 'planet-upgrades')).toBeGreaterThan(
      TUTORIAL_STEPS.findIndex((step) => step.id === 'take-defended'),
    );
  });
});

describe('tutorial texts', () => {
  const unnamed = tutorialStepTexts({
    home: '',
    neutral: '',
    defended: '',
    enemyHome: '',
    frigate: '',
    cruiser: '',
    destroyer: '',
  });

  test('every text belongs to a step, in the order of the lessons', () => {
    expect(Object.keys(unnamed)).toEqual(TUTORIAL_STEPS.map((step) => step.id));
    for (const { title, body, chapter } of TUTORIAL_STEPS) {
      expect(title).not.toBe('');
      expect(body).not.toBe('');
      expect(chapter).not.toBe('');
    }
  });

  test('lessons call the worlds what the tutorial map calls them', () => {
    const { planets } = seedTutorial(0, 'charter', 'marshalate');
    const texts = TUTORIAL_STEPS.map((step) => step.title + step.body).join();
    for (const { name } of planets) expect(texts).toContain(name);
  });
});
