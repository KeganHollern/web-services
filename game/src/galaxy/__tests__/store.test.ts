// @vitest-environment node
//
// Coverage for the galaxy Zustand store. The store is consumed by Solid
// components in the HUD and by the Scheduler-driven tick handler; the unit
// tests here exercise only the pure store surface in Node.

import { describe, expect, test } from 'vitest';

import { seedArmistice } from '@core/scenarios/armistice';

import {
  createGalaxyStore,
  DEFAULT_TIME_MULTIPLIER,
  selectFactions,
  selectFleets,
  selectPlanets,
  selectTick,
  selectTimeMultiplier,
} from '../store';

function fixtureState() {
  return seedArmistice(42, 'charter', 'marshalate');
}

describe('galaxy store', () => {
  test('seeds with the provided GalaxyState and default multiplier', () => {
    const galaxy = fixtureState();
    const store = createGalaxyStore({ galaxy });
    const s = store.getState();
    expect(s.galaxy).toBe(galaxy);
    expect(s.timeMultiplier).toBe(DEFAULT_TIME_MULTIPLIER);
  });

  test('honours an explicit initial timeMultiplier', () => {
    const galaxy = fixtureState();
    const store = createGalaxyStore({ galaxy, timeMultiplier: 4 });
    expect(store.getState().timeMultiplier).toBe(4);
  });

  test('setGalaxy replaces the state and notifies subscribers', () => {
    const initial = fixtureState();
    const store = createGalaxyStore({ galaxy: initial });
    const next = { ...initial, tick: initial.tick + 1 };
    let observed = 0;
    const unsubscribe = store.subscribe((state) => {
      if (state.galaxy.tick === next.tick) observed++;
    });
    store.getState().setGalaxy(next);
    unsubscribe();
    expect(store.getState().galaxy).toBe(next);
    expect(observed).toBe(1);
  });

  test('setTimeMultiplier round-trips through the store', () => {
    const store = createGalaxyStore({ galaxy: fixtureState() });
    store.getState().setTimeMultiplier(0);
    expect(store.getState().timeMultiplier).toBe(0);
    store.getState().setTimeMultiplier(2);
    expect(store.getState().timeMultiplier).toBe(2);
  });

  test('selectors expose the five fields', () => {
    const galaxy = fixtureState();
    const store = createGalaxyStore({ galaxy, timeMultiplier: 2 });
    const s = store.getState();
    expect(selectPlanets(s)).toBe(galaxy.planets);
    expect(selectFleets(s)).toBe(galaxy.fleets);
    expect(selectFactions(s)).toBe(galaxy.factions);
    expect(selectTick(s)).toBe(galaxy.tick);
    expect(selectTimeMultiplier(s)).toBe(2);
  });

  test('subscribe receives previous state too', () => {
    const galaxy = fixtureState();
    const store = createGalaxyStore({ galaxy });
    const events: Array<{ tick: number; prev: number }> = [];
    const unsubscribe = store.subscribe((state, prev) => {
      events.push({ tick: state.galaxy.tick, prev: prev.galaxy.tick });
    });
    store.getState().setGalaxy({ ...galaxy, tick: 1 });
    store.getState().setGalaxy({ ...galaxy, tick: 5 });
    unsubscribe();
    expect(events).toEqual([
      { tick: 1, prev: 0 },
      { tick: 5, prev: 1 },
    ]);
  });
});
