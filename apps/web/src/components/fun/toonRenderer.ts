import { Frame, lookAt, multiply, perspective, project, VERTEX_FLOATS, type Animal, type Pose, type Vec3 } from "./toon";

/**
 * Draws a companion (Companion.tsx) with raw WebGL1: soft flat colour with one step of shade underneath, and a dark
 * outline round every part, drawn as an inverted hull (each mesh's back faces pushed out along its normals, then the
 * mesh itself on top).
 *
 * A little pixelated (the user asked for that): the picture is drawn small, without antialiasing, and scaled up with
 * hard edges (`image-rendering: pixelated`): at half the screen's resolution on a 1× screen and a third on a 2× one
 * (`pixelSize`), with the outline one drawn pixel wide. Chunky, not the dithered PS1 look tried first.
 */

/**
 * The picture on screen, in CSS pixels: the view below (`BASE_H` tall) plus `HEADROOM` added above it, so a seasonal
 * hat on a raised head stays inside the canvas. Both a multiple of 6, so the canvas is a whole number of drawn pixels
 * at either pixel size (`pixelSize`).
 */
export const CSS_W = 150;
const BASE_H = 120;
const HEADROOM = 24;
export const CSS_H = BASE_H + HEADROOM;
/** How big one drawn pixel should look, in CSS pixels (never under two of the screen's own, or it wouldn't show). */
const PIXEL_CSS = 1.5;
/** The outline's width, in drawn pixels. */
const OUTLINE = 1.05;

/**
 * From nearly side-on and only a little above, so every foot stands close to the one line it walks along. The view is
 * the one drawn in `BASE_H` (26° tall), with the canvas taller by `HEADROOM` at the top: the same scale and the same
 * picture, only more room above it (its y is scaled to the taller canvas and shifted down by the room added).
 */
const PROJ = perspective((26 * Math.PI) / 180, CSS_W / BASE_H, 0.1, 20);
PROJ[5] *= BASE_H / CSS_H;
PROJ[9] = HEADROOM / CSS_H;
const VIEW_PROJ = multiply(PROJ, lookAt([0, 0.76, 3.6], [0, 0.43, 0]));

/** Where a ground point is in the picture, CSS pixels. */
function onScreen(x: number, z: number): [number, number] {
  const [px, py, , w] = project(VIEW_PROJ, [x, 0, z]);
  return [((px / w + 1) / 2) * CSS_W, ((1 - py / w) / 2) * CSS_H];
}
/** Where a point of the model's world is in the picture, CSS pixels (for the development tools' measurements). */
export function screenPoint(p: Vec3): [number, number] {
  const [px, py, , w] = project(VIEW_PROJ, p);
  return [((px / w + 1) / 2) * CSS_W, ((1 - py / w) / 2) * CSS_H];
}
/** The ground under its middle (CSS px from the picture's top), and how many CSS pixels a unit of the model covers. */
export const GROUND_Y = onScreen(0, 0)[1];
export const PX_PER_UNIT = onScreen(0.5, 0)[0] - onScreen(-0.5, 0)[0];

/**
 * How many device pixels one drawn pixel covers: a whole number, so every drawn pixel is the same size. 2 on a 1×
 * screen (half resolution: 75 × 60 drawn pixels), 3 on a 2× one (a third: 100 × 80).
 */
export function pixelSize(dpr: number): number {
  return Math.max(2, Math.round(dpr * PIXEL_CSS));
}

const VERTEX = `
attribute vec3 aPos;
attribute vec3 aNormal;
attribute vec3 aColor;
attribute vec4 aLine;
uniform mat4 uVP;
uniform vec2 uRes;
// Shared with the fragment shader, so the same precision in both.
uniform mediump float uOutline;
uniform float uWidth;
varying vec3 vColor;
varying vec3 vNormal;
void main() {
  vec4 p = uVP * vec4(aPos, 1.0);
  vNormal = aNormal;
  if (uOutline > 0.5) {
    // A mesh without an outline (eyes, nose) sends its hull off screen.
    if (aLine.a <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
    // Push the back faces out along the normal, by the same number of pixels everywhere.
    vec2 dir = (uVP * vec4(aNormal, 0.0)).xy;
    float len = length(dir);
    dir = len > 0.00001 ? dir / len : vec2(0.0);
    p.xy += dir * uWidth * aLine.a / uRes * 2.0 * p.w;
    vColor = aLine.rgb;
  } else {
    vColor = aColor;
  }
  gl_Position = p;
}`;

// Toon shade: flat colour, one step darker where a surface faces down and away from the light (upper left, a little
// in front), a touch lighter on top.
const FRAGMENT = `
precision mediump float;
uniform mediump float uOutline;
varying vec3 vColor;
varying vec3 vNormal;
const vec3 LIGHT = vec3(-0.34, 0.86, 0.38);
void main() {
  vec3 c = vColor;
  if (uOutline < 0.5) {
    float l = dot(normalize(vNormal), LIGHT);
    c *= 1.0 + 0.045 * step(0.5, l) - 0.1 * step(l, -0.42);
  }
  gl_FragColor = vec4(c, 1.0);
}`;

function compile(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  return gl.getShaderParameter(shader, gl.COMPILE_STATUS) ? shader : null;
}

export interface Renderer {
  draw(animal: Animal, pose: Pose): void;
  /**
   * Whether the animal's picture covers the point (x, y), CSS pixels from the canvas's top left, or any drawn pixel
   * within `reach` drawn pixels of it: what a press must land on to pick it up. The last frame is drawn again and its
   * pixels read back at once (WebGL keeps nothing to read after the frame is shown).
   */
  hit(x: number, y: number, reach?: number): boolean;
  dispose(): void;
}

/**
 * Sizes the canvas (its drawn pixels and its CSS box, so each drawn pixel is a whole number of device pixels) and
 * returns what draws on it, or null without WebGL.
 */
export function createRenderer(canvas: HTMLCanvasElement, dpr = window.devicePixelRatio || 1): Renderer | null {
  const size = pixelSize(dpr);
  const W = Math.round((CSS_W * dpr) / size);
  const H = Math.round((CSS_H * dpr) / size);
  canvas.width = W;
  canvas.height = H;
  canvas.style.width = `${(W * size) / dpr}px`;
  canvas.style.height = `${(H * size) / dpr}px`;
  const gl = canvas.getContext("webgl", { antialias: false, alpha: true, premultipliedAlpha: true, depth: true });
  if (!gl) return null;
  const vs = compile(gl, gl.VERTEX_SHADER, VERTEX);
  const fs = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
  const program = gl.createProgram();
  if (!vs || !fs || !program) return null;
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  const stride = VERTEX_FLOATS * 4;
  const attributes: Array<[string, number, number]> = [
    ["aPos", 3, 0],
    ["aNormal", 3, 3],
    ["aColor", 3, 6],
    ["aLine", 4, 9],
  ];
  for (const [name, count, offset] of attributes) {
    const loc = gl.getAttribLocation(program, name);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, count, gl.FLOAT, false, stride, offset * 4);
  }
  gl.uniformMatrix4fv(gl.getUniformLocation(program, "uVP"), false, VIEW_PROJ);
  gl.uniform2f(gl.getUniformLocation(program, "uRes"), W, H);
  gl.uniform1f(gl.getUniformLocation(program, "uWidth"), OUTLINE);
  const uOutline = gl.getUniformLocation(program, "uOutline");
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.CULL_FACE);
  gl.viewport(0, 0, W, H);
  gl.clearColor(0, 0, 0, 0);
  const frame = new Frame();
  let count = 0;
  const paint = () => {
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    // The outline: back faces, pushed out.
    gl.cullFace(gl.FRONT);
    gl.uniform1f(uOutline, 1);
    gl.drawArrays(gl.TRIANGLES, 0, count);
    // The animal: front faces.
    gl.cullFace(gl.BACK);
    gl.uniform1f(uOutline, 0);
    gl.drawArrays(gl.TRIANGLES, 0, count);
  };
  const pixels = new Uint8Array(4 * 7 * 7);
  return {
    draw(animal, pose) {
      frame.begin();
      animal.build(pose, frame);
      const data = frame.end();
      count = data.length / VERTEX_FLOATS;
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
      paint();
    },
    hit(x, y, reach = 1) {
      const r = Math.max(0, Math.min(3, Math.round(reach)));
      const gx = Math.floor((x / CSS_W) * W);
      const gy = H - 1 - Math.floor((y / CSS_H) * H);
      if (gx < -r || gy < -r || gx > W - 1 + r || gy > H - 1 + r || !count) return false;
      paint();
      const x0 = Math.max(0, gx - r);
      const y0 = Math.max(0, gy - r);
      const w = Math.min(W, gx + r + 1) - x0;
      const h = Math.min(H, gy + r + 1) - y0;
      if (w <= 0 || h <= 0) return false;
      gl.readPixels(x0, y0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      for (let i = 0; i < w * h; i++) if (pixels[i * 4 + 3] > 0) return true;
      return false;
    },
    dispose() {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
