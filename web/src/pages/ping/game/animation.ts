import { BALL_SPEED, CLIMB_PACE, PADDLE_ANIM_DURATION, PADDLE_SHRINK_FACTOR } from "./constants";
import type { Paddle, Size } from "./types";

/** Shrinks a paddle that was just hit and sends it to a new spot the ball can still reach from the other one. */
export function setPaddleAnimation(paddle: Paddle, other: Paddle, field: Size, now: number): void {
    const newH = paddle.size.h * PADDLE_SHRINK_FACTOR;
    const reach = (field.w / BALL_SPEED) * CLIMB_PACE;
    const across = other.pos.y + (other.size.h - newH) / 2;
    const maxY = Math.max(0, field.h - newH);
    const top = Math.min(maxY, Math.max(0, across - reach));
    const bottom = Math.max(0, Math.min(maxY, across + reach));
    const newY = top + Math.random() * (bottom - top);

    paddle.anim.start_time = now;
    paddle.anim.start_y = paddle.pos.y;
    paddle.anim.end_y = newY;
    paddle.anim.start_h = paddle.size.h;
    paddle.anim.end_h = newH;
}

export function animatePaddle(paddle: Paddle, now: number): void {
    if (paddle.anim.start_time === 0) return;

    const elapsed = now - paddle.anim.start_time;
    const t = Math.max(0, Math.min(1, elapsed / PADDLE_ANIM_DURATION));

    paddle.pos.y = paddle.anim.start_y + (paddle.anim.end_y - paddle.anim.start_y) * t;
    paddle.size.h = paddle.anim.start_h + (paddle.anim.end_h - paddle.anim.start_h) * t;

    if (t >= 1) paddle.anim.start_time = 0;
}
