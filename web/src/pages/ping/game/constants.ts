/** The screen the speeds below were tuned on. Other screens get a field of the same area. */
export const REFERENCE = { w: 1920, h: 1080 };

export const GRAVITY = 4000;
export const JUMP_VELOCITY = -1500;

export const BALL_SPEED = 600;
export const BALL_SIZE = 48;

export const PADDLE_WIDTH = 28;
export const PADDLE_HEIGHT = 500;
export const PADDLE_MARGIN = 24;

export const PADDLE_SHRINK_FACTOR = 0.8;
export const PADDLE_ANIM_DURATION = 0.5;

/**
 * How far apart the two paddles may be, in units of height per second of flight.
 * On a narrow phone the ball crosses twice as fast, so the next paddle has to be closer.
 */
export const CLIMB_PACE = 360;

/** Taps right after a miss are the tail of the last game, not the start of a new one. */
export const RESTART_DELAY = 0.5;
