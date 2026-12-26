import portraitUrl from "@/assets/home-portrait.webp";
import { LEFT, RIGHT } from "@/lib/lens";

import type { GameState, Paddle, Vec2 } from "./types";

const INK = "12 11 10";
const CREAM = "#f0e7d6";
const DIM = "#9a9184";
const RED = "#ff5236";

/** What the glasses show until the game starts. It's also what the home page shows for Ping. */
const ART = "/art/ping.webp";

/** The part of the portrait to fit above the title, in the portrait's own 700 unit space. */
const CROP = { x: 100, y: 224, w: 476, h: 172 };

/** Each lens, the box its reflection of the game fits in, and where the picture sits. */
const LENSES = [
    { shape: new Path2D(LEFT), x: 152, y: 252, w: 168, h: 118, art: { x: 88, y: 230 } },
    { shape: new Path2D(RIGHT), x: 385, y: 272, w: 140, h: 118, art: { x: 306, y: 250 } },
];

const TRAIL = 9;
const GLINT_TIME = 0.5;
const BURST_TIME = 0.6;

export interface Renderer {
    /** Sizes are in CSS pixels. The face fills the space down to `faceHeight`. */
    resize: (width: number, height: number, scale: number, faceHeight: number) => void;
    draw: (state: GameState, now: number) => void;
    /** The ball hit a paddle. */
    hit: (now: number) => void;
    /** The ball was missed at this spot. */
    miss: (spot: Vec2, now: number) => void;
}

function load(src: string): HTMLImageElement {
    const image = new Image();
    image.src = src;
    return image;
}

const ready = (image: HTMLImageElement) => image.complete && image.naturalWidth > 0;

export function createRenderer(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, still: boolean): Renderer {
    const portrait = load(portraitUrl);
    const art = load(ART);
    const trail: Vec2[] = [];
    let width = 1;
    let height = 1;
    let scale = 1;
    let dpr = 1;
    let faceHeight = 0;
    let dimmed = 0;
    let hitAt = -Infinity;
    let burst = { x: 0, y: 0, at: -Infinity };

    const bar = (paddle: Paddle, color: string) => {
        ctx.fillStyle = color;
        ctx.fillRect(paddle.pos.x, paddle.pos.y, paddle.size.w, paddle.size.h);
    };

    const dot = (x: number, y: number, radius: number) => {
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
    };

    /** The whole game again inside one lens, smaller and dimmer than the real one so nobody follows the wrong ball. */
    const reflectGame = (state: GameState, lens: (typeof LENSES)[number]) => {
        const x = (value: number) => lens.x + (value / state.field.w) * lens.w;
        const y = (value: number) => lens.y + (value / state.field.h) * lens.h;
        ctx.globalAlpha = 0.8;
        ctx.fillStyle = DIM;
        for (const { pos, size } of [state.leftPaddle, state.rightPaddle]) {
            ctx.fillRect(x(pos.x + size.w / 2) - 2, y(pos.y), 4, y(pos.y + size.h) - y(pos.y));
        }
        ctx.fillStyle = RED;
        dot(x(state.ball.pos.x + state.ball.size.w / 2), y(state.ball.pos.y + state.ball.size.h / 2), 5);
        ctx.globalAlpha = 1;
    };

    const drawFace = (state: GameState, now: number) => {
        if (!ready(portrait) || faceHeight < 40) return;
        const fit = Math.min(width / CROP.w, faceHeight / CROP.h);
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, width, faceHeight);
        ctx.clip();

        ctx.save();
        ctx.translate((width - CROP.w * fit) / 2, (faceHeight - CROP.h * fit) / 2);
        ctx.scale(fit, fit);
        ctx.translate(-CROP.x, -CROP.y);
        ctx.globalAlpha = 1 - 0.6 * dimmed;
        ctx.drawImage(portrait, 0, 110, 660, 470);
        ctx.globalAlpha = 1;

        const glint = (now - hitAt) / GLINT_TIME;
        for (const lens of LENSES) {
            ctx.save();
            ctx.clip(lens.shape);
            ctx.fillStyle = "#1d1b19";
            ctx.fillRect(CROP.x, CROP.y, CROP.w, CROP.h + 40);
            if (state.isPlaying || !ready(art)) reflectGame(state, lens);
            // Both are 16:9, so it fills the box the home page uses for its pictures.
            else ctx.drawImage(art, lens.art.x, lens.art.y - 2.5, 300, 169);
            if (!still && glint < 1) {
                const x = lens.x - 90 + glint * 320;
                ctx.fillStyle = `rgb(255 255 255 / ${0.35 * (1 - glint)})`;
                ctx.beginPath();
                ctx.moveTo(x + 60, 210);
                ctx.lineTo(x + 94, 210);
                ctx.lineTo(x + 24, 420);
                ctx.lineTo(x - 10, 420);
                ctx.fill();
            }
            ctx.restore();
            ctx.strokeStyle = `rgb(${INK})`;
            ctx.lineWidth = 5;
            ctx.stroke(lens.shape);
        }
        ctx.restore();

        const fade = ctx.createLinearGradient(0, 0, 0, faceHeight);
        fade.addColorStop(0.04, `rgb(${INK})`);
        fade.addColorStop(0.26, `rgb(${INK} / 0)`);
        fade.addColorStop(0.76, `rgb(${INK} / 0)`);
        fade.addColorStop(1, `rgb(${INK})`);
        ctx.fillStyle = fade;
        ctx.fillRect(0, 0, width, faceHeight);
        ctx.restore();
    };

    const drawBurst = (now: number) => {
        const age = (now - burst.at) / BURST_TIME;
        if (still || age >= 1) return;
        const inner = 700 * age;
        const outer = 1100 * Math.sqrt(age);
        ctx.fillStyle = RED;
        ctx.globalAlpha = 1 - age;
        for (let i = 0; i < 14; i++) {
            const angle = (i / 14) * Math.PI * 2 + 0.2;
            ctx.beginPath();
            ctx.moveTo(burst.x + Math.cos(angle) * inner, burst.y + Math.sin(angle) * inner);
            ctx.arc(burst.x, burst.y, outer, angle - 0.1, angle + 0.1);
            ctx.fill();
        }
        ctx.globalAlpha = 1;
    };

    const drawBall = ({ ball, isPlaying }: GameState) => {
        const radius = ball.size.w / 2;
        const x = ball.pos.x + radius;
        const y = ball.pos.y + radius;
        if (isPlaying && !still) {
            ctx.fillStyle = RED;
            trail.forEach((spot, index) => {
                ctx.globalAlpha = (0.3 * (index + 1)) / TRAIL;
                dot(spot.x, spot.y, radius * (0.4 + (0.5 * index) / TRAIL));
            });
            ctx.globalAlpha = 1;
            trail.push({ x, y });
            if (trail.length > TRAIL) trail.shift();
        } else {
            trail.length = 0;
        }
        // The dark edge keeps the ball readable in front of the portrait and the letters.
        ctx.fillStyle = `rgb(${INK})`;
        dot(x, y, radius + 9);
        ctx.fillStyle = RED;
        dot(x, y, radius);
    };

    return {
        resize(nextWidth, nextHeight, nextScale, nextFaceHeight) {
            width = nextWidth;
            height = nextHeight;
            scale = nextScale;
            faceHeight = nextFaceHeight;
            dpr = window.devicePixelRatio || 1;
            canvas.width = Math.round(width * dpr);
            canvas.height = Math.round(height * dpr);
            trail.length = 0;
        },
        draw(state, now) {
            const target = state.isPlaying ? 1 : 0;
            dimmed = still ? target : dimmed + (target - dimmed) * 0.12;

            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, width, height);
            drawFace(state, now);

            ctx.scale(scale, scale);
            drawBurst(now);
            const next = state.ball.vel.x < 0 ? state.leftPaddle : state.rightPaddle;
            bar(state.leftPaddle, next === state.leftPaddle ? CREAM : DIM);
            bar(state.rightPaddle, next === state.rightPaddle ? CREAM : DIM);
            drawBall(state);
        },
        hit(now) {
            hitAt = now;
        },
        miss(spot, now) {
            burst = { ...spot, at: now };
        },
    };
}
