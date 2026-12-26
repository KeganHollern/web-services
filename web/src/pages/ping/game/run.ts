import { animatePaddle, setPaddleAnimation } from "./animation";
import { play, preload, resume } from "./audio";
import { JUMP_VELOCITY, RESTART_DELAY } from "./constants";
import { loadHighscore, updateHighscore } from "./highscore";
import { attachInput } from "./input";
import { createLoop } from "./loop";
import { applyPhysics, checkCollision, checkGameOver } from "./physics";
import { createRenderer } from "./renderer";
import { createInitialState, fieldFor, resetState, resizeField } from "./state";

export type Round = { phase: "ready" | "playing" | "over"; score: number; best: number };

type Options = {
    canvas: HTMLCanvasElement;
    /** The words under the face. The portrait fills the space above them. */
    words: HTMLElement;
    onRound: (round: Round) => void;
    onBack: () => void;
};

const seconds = () => performance.now() / 1000;

/** Runs the game on a canvas until the returned function is called. */
export function runPing({ canvas, words, onRound, onBack }: Options): () => void {
    const ctx = canvas.getContext("2d");
    if (!ctx) return () => {};

    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const renderer = createRenderer(canvas, ctx, still);
    const state = createInitialState(loadHighscore());
    let missedAt = -Infinity;

    void preload();

    const resize = () => {
        const { clientWidth: width, clientHeight: height } = canvas;
        if (width === 0 || height === 0) return;
        const field = fieldFor(width, height);
        resizeField(state, field);
        renderer.resize(width, height, field.scale, words.offsetTop);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    observer.observe(words);

    const update = (dt: number) => {
        if (!state.isPlaying) return;
        const now = seconds();

        applyPhysics(state.ball, dt);
        animatePaddle(state.leftPaddle, now);
        animatePaddle(state.rightPaddle, now);

        if (checkCollision(state)) {
            const goingRight = state.ball.vel.x > 0;
            const paddle = goingRight ? state.rightPaddle : state.leftPaddle;
            const other = goingRight ? state.leftPaddle : state.rightPaddle;
            state.ball.vel.x = -state.ball.vel.x;
            state.score += 1;
            setPaddleAnimation(paddle, other, state.field, now);
            renderer.hit(now);
            play("wallhit");
            onRound({ phase: "playing", score: state.score, best: Math.max(state.score, state.highscore) });
        }

        if (checkGameOver(state)) {
            const { score } = state;
            missedAt = now;
            renderer.miss({ ...state.ball.pos }, now);
            play("explosion");
            resetState(state, updateHighscore(score));
            onRound({ phase: "over", score, best: state.highscore });
        }
    };

    const loop = createLoop(update, () => renderer.draw(state, seconds()));
    loop.start();

    const jump = () => {
        resume();
        if (!state.isPlaying) {
            if (seconds() - missedAt < RESTART_DELAY) return;
            state.isPlaying = true;
            onRound({ phase: "playing", score: 0, best: state.highscore });
        }
        state.ball.vel.y = JUMP_VELOCITY;
        play("jump");
    };
    const detachInput = attachInput(canvas, jump, onBack);

    return () => {
        loop.stop();
        detachInput();
        observer.disconnect();
    };
}
