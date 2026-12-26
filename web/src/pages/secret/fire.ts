import { LEFT, LENS, RIGHT } from "@/lib/lens";

/**
 * Fire that eats through a box from the bottom up, drawn like the site's pictures: flat red and cream, with
 * halftone dots where the light falls off.
 */
const SHADER = `
precision highp float;
uniform vec4 box;       // left, bottom, right, top
uniform float scale;    // canvas pixels per CSS pixel
uniform float progress; // 0 is unlit, 1 is burnt out
uniform float time;     // seconds
uniform float hideBurnt;
uniform vec3 cover;

const vec3 EMBER = vec3(150., 34., 18.) / 255.;
const vec3 RED = vec3(255., 82., 54.) / 255.;
const vec3 ORANGE = vec3(255., 142., 92.) / 255.;
const vec3 CREAM = vec3(246., 233., 206.) / 255.;

float hash(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
}

float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3. - 2. * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}

float fbm(vec2 p) {
    float sum = 0., size = .533;
    for (int i = 0; i < 4; i++) {
        sum += size * noise(p);
        p = mat2(1.6, 1.2, -1.2, 1.6) * p + 7.3;
        size *= .5;
    }
    return sum;
}

vec4 over(vec4 under, vec3 color, float amount) {
    return vec4(color * amount, amount) + under * (1. - amount);
}

void main() {
    vec2 p = gl_FragCoord.xy / scale;
    vec2 q = p - box.xy;
    vec2 area = box.zw - box.xy;
    float inside = step(0., q.x) * step(q.x, area.x) * step(0., q.y) * step(q.y, area.y);

    // How far above the fire this spot is. The paper burns unevenly, so the edge is ragged.
    float line = mix(-70., area.y + 70., progress);
    float above = q.y - line + (fbm(p * .009 + 3.) - .5) * 130. + (fbm(p * .055) - .5) * 34.;
    float whole = smoothstep(-.8, .8, above);

    float power = smoothstep(0., .1, progress) * (1. - smoothstep(.84, 1., progress));
    float sides = smoothstep(-10., 14., q.x) * smoothstep(-10., 14., area.x - q.x) * step(0., q.y);

    vec4 result = vec4(0.);
    if (hideBurnt > .5) {
        result = over(result, cover, inside * max(1. - whole, .8 * smoothstep(30., 0., above)));
    } else {
        result = over(result, cover, inside * whole);
    }

    // Light on the paper ahead of the fire, as halftone dots.
    vec2 grid = mat2(.81, .59, -.59, .81) * p / 6.;
    float light = exp(-max(above, 0.) / 62.) * step(0., above) * power * sides * (.75 + .5 * noise(vec2(time * 9., p.x * .01)));
    float dots = length(fract(grid) - .5);
    result = over(result, EMBER, smoothstep(.09, -.09, dots - .62 * light) * step(.06, light));

    // What's left glows for a moment.
    float cinder = smoothstep(.53, .66, fbm(p * .085 + vec2(0., time * .35)) - .22 * smoothstep(0., -60., above)) * smoothstep(-70., -4., above);
    result = over(result, mix(EMBER, RED, cinder), cinder * (1. - whole) * inside * power);

    // Tongues of flame. They narrow upwards, sway, and tear off.
    float height = max(above, q.y - area.y);
    float reach = (58. + 105. * noise(vec2(p.x * .013, time * 1.7))) * (.35 + .65 * power);
    float up = height / reach;
    float sway = (fbm(vec2(p.x * .011, p.y * .012 - time * 1.6)) - .5) * (.5 + 2.2 * clamp(up, 0., 1.));
    float flicker = fbm(vec2(p.x * .027 + sway, p.y * .0115 - time * 2.9));
    float heat = flicker * 1.55 + .28 - up * 1.05 - (1. - power) * 1.1 - (1. - sides) * 1.4;
    heat *= smoothstep(-9., 2., height);
    float soft = .016;
    result = over(result, EMBER, smoothstep(.40, .40 + soft, heat) * step(dots, .5));
    result = over(result, RED, smoothstep(.50, .50 + soft, heat));
    result = over(result, ORANGE, smoothstep(.80, .80 + soft, heat));
    result = over(result, CREAM, smoothstep(.96, .96 + soft, heat));

    // The burning edge itself.
    float edge = smoothstep(3.2, .8, abs(above)) * inside * power;
    result = over(result, mix(RED, CREAM, noise(p * .08 + time * 3.)), edge);

    // Sparks.
    for (int i = 0; i < 3; i++) {
        float n = float(i);
        vec2 at = vec2(p.x + sin(time * (1.7 + n) + p.y * .021 + n * 2.) * 11., p.y - time * (130. + 70. * n));
        float cell = 44. + 13. * n;
        vec2 id = floor(at / cell) + n * 31.;
        vec2 spot = (.2 + .6 * vec2(hash(id + 1.7), hash(id + 5.1))) * cell;
        float size = .9 + 1.5 * hash(id + 9.4);
        float spark = smoothstep(size + .6, size - .6, length(mod(at, cell) - spot)) * step(.66, hash(id));
        spark *= smoothstep(4., 26., height) * (1. - smoothstep(110., 190., height)) * step(.25, noise(vec2(time * 12., hash(id) * 90.)));
        result = over(result, mix(RED, CREAM, step(.6, hash(id + 2.2))), spark * sides * step(.05, power));
    }

    gl_FragColor = result;
}`;

/** Which side of the fire hides what is under the canvas. */
export type Hides = "burnt" | "unburnt";

/** What is hidden, and the color that hides it. */
export type Cover = { hides: Hides; color: [number, number, number] };

/** Returns a function that draws one moment of the fire, or null where the browser can't. */
export function lightFire(canvas: HTMLCanvasElement, box: DOMRect) {
    const gl = canvas.getContext("webgl", { antialias: false, powerPreference: "low-power" });
    if (!gl) return null;

    // Sharp on a phone, and never more work than a big screen can do without a hitch.
    const own = canvas.getBoundingClientRect();
    const scale = Math.min(window.devicePixelRatio, 2, Math.sqrt(700_000 / (own.width * own.height)));
    canvas.width = Math.round(own.width * scale);
    canvas.height = Math.round(own.height * scale);
    gl.viewport(0, 0, canvas.width, canvas.height);

    const program = gl.createProgram();
    for (const [type, source] of [
        [gl.VERTEX_SHADER, "attribute vec2 corner; void main() { gl_Position = vec4(corner, 0., 1.); }"],
        [gl.FRAGMENT_SHADER, SHADER],
    ] as const) {
        const shader = gl.createShader(type)!;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    gl.useProgram(program);

    // One triangle that covers everything.
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(program, "corner");
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);

    const uniform = (name: string) => gl.getUniformLocation(program, name);
    gl.uniform4f(uniform("box"), box.left - own.left, own.bottom - box.bottom, box.right - own.left, own.bottom - box.top);
    gl.uniform1f(uniform("scale"), scale);
    const progress = uniform("progress");
    const time = uniform("time");
    const hideBurnt = uniform("hideBurnt");
    const cover = uniform("cover");

    return ({ hides, color }: Cover, at: number, seconds: number) => {
        gl.uniform1f(hideBurnt, hides === "burnt" ? 1 : 0);
        gl.uniform3fv(cover, color.map((part) => part / 255));
        gl.uniform1f(progress, at);
        gl.uniform1f(time, seconds);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
}

/** Shows a canvas in both lenses, with `box` filling them. Lies over the portrait and lines up with it. */
export function mirrorInLenses(canvas: HTMLCanvasElement, portrait: SVGSVGElement, source: HTMLCanvasElement, box: DOMRect) {
    const ctx = canvas.getContext("2d");
    const matrix = portrait.getScreenCTM();
    if (!ctx || !matrix) return null;

    const own = canvas.getBoundingClientRect();
    const scale = Math.min(window.devicePixelRatio, 2);
    canvas.width = Math.round(own.width * scale);
    canvas.height = Math.round(own.height * scale);
    ctx.setTransform(matrix.a * scale, 0, 0, matrix.d * scale, (matrix.e - own.left) * scale, (matrix.f - own.top) * scale);
    ctx.lineWidth = 5;
    ctx.strokeStyle = "#0c0b0a";

    const fire = source.getBoundingClientRect();
    const across = LENS.width / box.width;
    const down = LENS.height / box.height;
    const lenses = [
        { shape: new Path2D(LEFT), ...LENS.left },
        { shape: new Path2D(RIGHT), ...LENS.right },
    ];

    return () => {
        ctx.clearRect(0, 0, 700, 700);
        for (const { shape, x, y } of lenses) {
            ctx.save();
            ctx.clip(shape);
            ctx.drawImage(source, x + (fire.left - box.left) * across, y + (fire.top - box.top) * down, fire.width * across, fire.height * down);
            ctx.restore();
            ctx.stroke(shape);
        }
    };
}
