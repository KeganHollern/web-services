import type { Origin } from '../../music/origin';
import type { InterfaceSoundId, Sound } from '../types';

import buildComplete from './build-complete.ogg';
import buildQueued from './build-queued.ogg';
import button from './button-click.ogg';
import captureComplete from './capture-complete.ogg';
import captureTick from './capture-tick.ogg';
import error from './error-tone.ogg';
import routeConfirm from './fleet-route-confirm.ogg';
import fleetSelect from './fleet-select.ogg';
import menuButton from './menu-button-click.ogg';
import panelClose from './panel-close.ogg';
import panelOpen from './panel-open.ogg';
import planetSelect from './planet-select.ogg';

// Made by scripts/sounds/make-sounds.mjs: tones made in code, and the click of a real switch.
// More in ../licences.txt.
const switchClick: Origin = {
  licence: 'cc-by-4.0',
  title: 'Clocking-in machine',
  maker: 'Work With Sounds / La Fonderie',
  source: 'https://commons.wikimedia.org/wiki/File:WWS_Clocking-inmachine.ogg',
  changed: 'Cut, filtered and mixed with tones made in code.',
};
const origins: Sound['origins'] = [switchClick];

export const interfaceSounds: Readonly<Record<InterfaceSoundId, Sound>> = {
  button: { file: button, title: 'Button', origins },
  menuButton: { file: menuButton, title: 'Menu button', origins },
  panelOpen: { file: panelOpen, title: 'Panel opens', origins },
  panelClose: { file: panelClose, title: 'Panel closes', origins },
  error: { file: error, title: 'Not possible', origins },
  planetSelect: { file: planetSelect, title: 'Planet selected', origins },
  fleetSelect: { file: fleetSelect, title: 'Fleet selected', origins },
  routeConfirm: { file: routeConfirm, title: 'Route confirmed', origins },
  buildQueued: { file: buildQueued, title: 'Ship ordered', origins },
  buildComplete: { file: buildComplete, title: 'Ship finished', origins },
  captureTick: { file: captureTick, title: 'Capture in progress', origins },
  captureComplete: { file: captureComplete, title: 'Planet captured', origins },
};
