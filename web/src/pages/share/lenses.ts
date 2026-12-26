import { LEFT, LENS, RIGHT } from "@/lib/lens";

export type Showing =
    /** Snow, like a TV without a channel. */
    | { kind: "nothing" }
    /** Rings going out, until someone answers. */
    | { kind: "calling" }
    /** Half of the number in each lens. */
    | { kind: "code"; code: string }
    /** Whatever the video on the page is playing. */
    | { kind: "screen"; video: HTMLVideoElement };

const GLASS = "#232428";
const CREAM = "#f0e7d6";
const RED = "#ff5236";
const LENSES = [
    { shape: new Path2D(LEFT), ...LENS.left },
    { shape: new Path2D(RIGHT), ...LENS.right },
];
/** The middle of what you can see through a lens. */
const MIDDLE = { x: 148, y: 82 };
const DOT = 7;
/** How long a new picture takes to come through the snow. */
export const TUNING = 0.6;

/** A field of dots like in a printed picture, where only their size makes the image. */
function dots(ctx: CanvasRenderingContext2D, size: (x: number, y: number) => number) {
    ctx.beginPath();
    for (let row = 0, y = 4; y < LENS.height; row++, y += DOT * 0.87) {
        for (let x = row % 2 ? 40 : 40 + DOT / 2; x < 256; x += DOT) {
            const r = size(x, y);
            if (r < 0.35) continue;
            ctx.moveTo(x + r, y);
            ctx.arc(x, y, r, 0, Math.PI * 2);
        }
    }
    ctx.fillStyle = CREAM;
    ctx.fill();
}

/** `amount` goes from 1 to 0 as a picture comes through. */
function snow(ctx: CanvasRenderingContext2D, seconds: number, amount: number) {
    dots(ctx, (_, y) => {
        // A brighter band rolls up through it, like on a TV that can't hold the picture.
        const band = 0.5 + 0.5 * Math.sin((y / LENS.height + seconds * 0.35) * Math.PI * 2);
        return Math.random() ** 2 * (1.6 + 2.6 * band) * amount;
    });
}

function rings(ctx: CanvasRenderingContext2D, seconds: number) {
    dots(ctx, (x, y) => {
        const far = Math.hypot(x - MIDDLE.x, y - MIDDLE.y);
        const wave = Math.max(0, Math.sin(far * 0.13 - seconds * 3.6));
        return far < 14 ? 0 : 0.6 + wave ** 2 * 3 * Math.max(0, 1 - far / 130);
    });
    ctx.beginPath();
    ctx.arc(MIDDLE.x, MIDDLE.y, 7 + 1.5 * Math.sin(seconds * 3.6), 0, Math.PI * 2);
    ctx.fillStyle = RED;
    ctx.fill();
}

function number(ctx: CanvasRenderingContext2D, digits: string) {
    ctx.save();
    ctx.translate(MIDDLE.x, MIDDLE.y);
    ctx.rotate((-5 * Math.PI) / 180);
    ctx.font = '116px "League Gothic", "Arial Narrow", sans-serif';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = CREAM;
    ctx.fillText(digits, 0, 6);
    ctx.restore();
}

function picture(ctx: CanvasRenderingContext2D, video: HTMLVideoElement) {
    const { videoWidth: w, videoHeight: h } = video;
    if (!w || !h) return;
    // All of its width, because the edges of a screen are the least interesting part to lose.
    const scale = Math.max(200 / w, 150 / h);
    ctx.drawImage(video, MIDDLE.x - (w * scale) / 2, MIDDLE.y - (h * scale) / 2, w * scale, h * scale);
}

/** Draws both lenses. `since` is how many seconds ago this picture came on. */
export function drawLenses(ctx: CanvasRenderingContext2D, showing: Showing, seconds: number, since: number) {
    ctx.clearRect(0, 0, 700, 700);
    LENSES.forEach(({ shape, x, y }, side) => {
        ctx.save();
        ctx.clip(shape);
        ctx.fillStyle = GLASS;
        ctx.fillRect(x, y, LENS.width, LENS.height + 6);
        ctx.translate(x, y);
        if (showing.kind === "nothing") snow(ctx, seconds, 1);
        if (showing.kind === "calling") rings(ctx, seconds);
        if (showing.kind === "code") number(ctx, showing.code.split(" ")[side] ?? "");
        if (showing.kind === "screen") picture(ctx, showing.video);
        const tuning = 1 - since / TUNING;
        if (tuning > 0 && (showing.kind === "code" || showing.kind === "screen")) snow(ctx, seconds, tuning);
        ctx.restore();
        ctx.lineWidth = 5;
        ctx.strokeStyle = "#0c0b0a";
        ctx.stroke(shape);
    });
}
