import { BALL_SIZE, BALL_SPEED, PADDLE_HEIGHT, PADDLE_MARGIN, PADDLE_WIDTH, REFERENCE } from "./constants";
import type { GameState, Paddle, Size } from "./types";

function makePaddle(): Paddle {
    return {
        pos: { x: 0, y: 0 },
        size: { w: PADDLE_WIDTH, h: PADDLE_HEIGHT },
        anim: { start_time: 0, start_y: 0, end_y: 0, start_h: 0, end_h: 0 },
    };
}

/** A field shaped like the screen, with the same area on every screen so the game feels the same. */
export function fieldFor(width: number, height: number): Size & { scale: number } {
    const scale = Math.sqrt((width * height) / (REFERENCE.w * REFERENCE.h));
    return { w: width / scale, h: height / scale, scale };
}

export function createInitialState(highscore: number, field: Size = REFERENCE): GameState {
    const state: GameState = {
        field: { w: field.w, h: field.h },
        ball: {
            pos: { x: 0, y: 0 },
            vel: { x: 0, y: 0 },
            size: { w: BALL_SIZE, h: BALL_SIZE },
        },
        leftPaddle: makePaddle(),
        rightPaddle: makePaddle(),
        score: 0,
        highscore,
        isPlaying: false,
    };
    resetState(state, highscore);
    return state;
}

export function resetState(state: GameState, highscore: number): void {
    const { field, ball, leftPaddle, rightPaddle } = state;
    ball.pos.x = (field.w - BALL_SIZE) / 2;
    ball.pos.y = (field.h - BALL_SIZE) / 2;
    ball.vel.x = BALL_SPEED;
    ball.vel.y = 0;

    for (const paddle of [leftPaddle, rightPaddle]) {
        paddle.pos.y = (field.h - PADDLE_HEIGHT) / 2;
        paddle.size.h = PADDLE_HEIGHT;
        paddle.anim.start_time = 0;
    }
    leftPaddle.pos.x = PADDLE_MARGIN;
    rightPaddle.pos.x = field.w - PADDLE_MARGIN - PADDLE_WIDTH;

    state.score = 0;
    state.highscore = highscore;
    state.isPlaying = false;
}

/** Fits a running game to a new screen, for example when a phone is turned. */
export function resizeField(state: GameState, field: Size): void {
    const x = field.w / state.field.w;
    const y = field.h / state.field.h;
    state.field = { w: field.w, h: field.h };
    if (!state.isPlaying) return resetState(state, state.highscore);

    state.ball.pos.x *= x;
    state.ball.pos.y *= y;
    state.rightPaddle.pos.x = field.w - PADDLE_MARGIN - PADDLE_WIDTH;
    for (const { pos, size, anim } of [state.leftPaddle, state.rightPaddle]) {
        pos.y = Math.max(0, Math.min(field.h - size.h, pos.y * y));
        anim.start_y *= y;
        anim.end_y = Math.max(0, Math.min(field.h - anim.end_h, anim.end_y * y));
    }
}
