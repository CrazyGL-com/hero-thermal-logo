import * as React from 'react';
import CrazyGLWrapper, {
	useContent,
	useHeroAnimationFrame,
	useHeroReady,
	useHeroAssetGate,
	type HeroComponentProps,
} from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';

/* Thermal Logo

   Renders any logo as a live thermal read-out: a glowing temperature field flows
   through the silhouette, a soft halo radiates around it, and the whole thing is
   tinted through a cold-to-white-hot palette. Moving the cursor deposits heat
   that diffuses and slowly cools, leaving a luminous trail.

   PIPELINE
   1) BAKE (CPU, once per logo). The art is rasterised to a coverage mask, then
      three box-blurred grayscale fields are packed into a single texture:
        R = wide blur   — soft halo + interior fill
        G = medium blur — a band hugging the inner edge
        B = tight blur  — the silhouette itself
      The mark is laid into the central 4/7 of the texture; the surrounding
      margin gives the wide blur room to bloom past the outline.
   2) FIELD (fragment shader). Those channels become a glowing body, an outer
      aura and an edge seam. Motion comes from soft "cooling waves" that slide
      down the body at three staggered phases — carving cold streaks through the
      heat — plus a brightness band scrolling around the aura. The resulting 0..1
      temperature is walked through a multi-stop palette; the mark emerges from
      the heat itself and is composited over the backdrop with a little grain.
   3) TRAIL. A ping-pong buffer accumulates and diffuses cursor heat (deposit →
      blur → decay) which is added on top of the ambient field.
*/

type StageProps = {
	rootRef: React.RefObject<HTMLElement | null>;
	size: { width: number; height: number; dpr: number };
	input: { x: number; y: number; active: boolean };
	reducedMotion: boolean;
	logo: string;
	sampleMode: string;
	maskThreshold: number;
	logoScale: number;
	speed: number;
	angle: number;
	innerGlow: number;
	outerGlow: number;
	contour: number;
	noise: number;
	pointerHeat: number;
	pointerRadius: number;
	coolSeconds: number;
	colorCold: string;
	colorCool: string;
	colorMid: string;
	colorWarm: string;
	colorHot: string;
	colorPeak: string;
	backgroundColor: string;
	transparentBackground: boolean;
};

const FIELD_RES = 1024;            // baked field texture (square)
const SHAPE_INSET = 4 / 7;         // mark fills the central 4/7; the rest is blur margin
const TRAIL_RES = 320;             // cursor-heat feedback buffer resolution
const DEFAULT_LOGO = 'https://crazygl.com/samples/apple-logo.png';

const VERT = `#version 300 es
in vec2 a_position;
void main() { gl_Position = vec4(a_position, 0.0, 1.0); }`;

// ── Cursor-heat feedback pass (ping-pong): blur the previous frame, decay it,
//    and inject a Gaussian dab at the cursor. ────────────────────────────────
const FRAG_TRAIL = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D u_src;
uniform vec2  u_px;
uniform float u_decay;
uniform float u_spread;
uniform vec2  u_tip;
uniform float u_inject;
uniform float u_tipR;
void main() {
	vec2 uv = gl_FragCoord.xy * u_px;
	float here = texture(u_src, uv).r;
	float ring = texture(u_src, uv + vec2(u_px.x, 0.0)).r
	           + texture(u_src, uv - vec2(u_px.x, 0.0)).r
	           + texture(u_src, uv + vec2(0.0, u_px.y)).r
	           + texture(u_src, uv - vec2(0.0, u_px.y)).r;
	float v = mix(here, ring * 0.25, u_spread) * u_decay;
	// The bright trail decays exponentially (u_decay), but a pure exponential never
	// reaches zero — and 8-bit storage pins the last 1/255 as a permanent ghost. So
	// blend in a SUBTRACTIVE sink that ramps up as the heat weakens: the whole faded
	// tail is pulled cleanly to zero in finite time, matching how the ambient waves
	// dissipate, while heat above the band keeps its natural exponential fall-off.
	v -= 0.014 * (1.0 - smoothstep(0.0, 0.30, v));
	if (u_inject > 0.0) {
		float d = distance(uv, u_tip);
		v += u_inject * exp(-(d * d) / (u_tipR * u_tipR));
	}
	outColor = vec4(clamp(v, 0.0, 1.0), 0.0, 0.0, 1.0);
}`;

// ── Field pass: temperature field → palette ────────────────────────────────
const FRAG_FIELD = `#version 300 es
precision highp float;
out vec4 fragColor;

uniform vec2  u_res;
uniform float u_time;
uniform float u_ratio;

uniform sampler2D u_field;   // R = wide blur, G = medium blur, B = silhouette
uniform sampler2D u_trail;   // cursor heat (R)
uniform vec2  u_center;
uniform float u_halfSpan;

uniform float u_flowAngle;
uniform float u_grain;
uniform float u_coreHeat;
uniform float u_auraSize;
uniform float u_edgeHeat;
uniform float u_trailHeat;

uniform vec4  u_palette[6];
uniform float u_paletteSize;
uniform vec4  u_backdrop;

const float PI = 3.14159265358979;
const float INSET = 4.0 / 7.0;

// soft inset frame so the field eases off before the texture border
float edgeFade(vec2 uv, float w) {
	vec2 lo = smoothstep(vec2(0.0), vec2(w), uv);
	vec2 hi = vec2(1.0) - smoothstep(vec2(1.0 - w), vec2(1.0), uv);
	return lo.x * lo.y * hi.x * hi.y;
}

// filled radial mass: 1 within r.x, easing to 0 by r.y
float radialMass(vec2 uv, vec2 c, vec2 r) {
	return 1.0 - smoothstep(r.x, r.y, length(uv - c));
}

float ramp(float a, float b, float x) { return clamp((x - a) / (b - a), 0.0, 1.0); }

// A soft cooling mass that slides down the mark as ph runs 0→1. Three phase-
// shifted copies overlap to carve a continuous stream of cold waves.
float coolingWave(vec2 uv, float ph) {
	vec2 p = uv;
	float drop = 3.0 * ph - 1.0;                 // enters from above, exits below

	// stretch the mass vertically while it crosses the mid band
	float stretch = smoothstep(0.0, 0.8, drop) * ramp(1.4, 0.9, drop);
	p.y = (p.y - 0.5) * (1.0 + 1.5 * stretch) + 0.5;

	float reach = 0.62 - 0.12 * (smoothstep(0.1, 0.2, ph) * (1.0 - smoothstep(0.2, 0.5, ph)));
	float m = radialMass(p, vec2(0.5, drop - 0.2), vec2(0.16, reach));
	m = pow(m, 1.4);

	// flatten the leading edge so it reads as a front rolling down, not a disk
	float gap = drop - uv.y;
	float front = pow(ramp(-0.4, 0.0, gap) * (1.0 - smoothstep(0.0, 1.0, gap)), 3.0);
	m = mix(front, m, 1.0 - smoothstep(0.0, 0.3, gap));

	return clamp(m, 0.0, 1.0);
}

// weighted 3x3 tap softening of the wide-blur channel (R), in texel units
float soften(sampler2D tex, vec2 uv, vec2 dx, vec2 dy, float rad, float mid) {
	vec2 s = rad / vec2(textureSize(tex, 0));
	float acc = 4.0 * mid;
	acc += 2.0 * (textureGrad(tex, uv + vec2(0.0, -s.y), dx, dy).r
	            + textureGrad(tex, uv + vec2(0.0,  s.y), dx, dy).r
	            + textureGrad(tex, uv + vec2(-s.x, 0.0), dx, dy).r
	            + textureGrad(tex, uv + vec2( s.x, 0.0), dx, dy).r);
	acc += textureGrad(tex, uv + vec2(-s.x, -s.y), dx, dy).r
	     + textureGrad(tex, uv + vec2( s.x, -s.y), dx, dy).r
	     + textureGrad(tex, uv + vec2(-s.x,  s.y), dx, dy).r
	     + textureGrad(tex, uv + vec2( s.x,  s.y), dx, dy).r;
	return acc / 16.0;
}

// per-pixel hash for film grain (uniform, flicker-free)
float speckle(vec2 p) {
	vec3 q = fract(vec3(p.xyx) * 0.1031);
	q += dot(q, q.yzx + 33.33);
	return fract((q.x + q.y) * q.z);
}

void main() {
	vec2 frag = gl_FragCoord.xy / u_res;
	vec2 centered = vec2((frag.x - 0.5) * u_ratio, frag.y - 0.5);
	vec2 shapeUV = (centered - u_center) / (2.0 * max(u_halfSpan, 1e-4));   // -0.5..0.5 over the mark
	// the mark lives in the central INSET of the texture, padding around it; flip Y
	// so the canvas-baked field reads upright on the bottom-up framebuffer.
	vec2 fieldUV = vec2(shapeUV.x, -shapeUV.y) * INSET + 0.5;
	vec2 trailUV = shapeUV + 0.5;

	float border = edgeFade(fieldUV, 0.03);
	vec2 fUV = clamp(fieldUV, 0.0, 1.0);
	vec4 field = texture(u_field, fUV);
	vec2 dx = dFdx(fieldUV);
	vec2 dy = dFdy(fieldUV);

	float solid = field.b;                                 // ~0 inside, ~1 outside
	float wide = soften(u_field, fUV, dx, dy, 8.0, field.r);

	float aura = (1.0 - mix(1.0, wide, solid)) * border;   // glow outside the mark
	float body = wide * (1.0 - solid);                     // soft interior fill
	float seam = field.g * (1.0 - solid);                  // band along the inner edge

	// one loop sampled at three offsets → a steady procession of waves
	float phase  = mod(0.1 * u_time - 0.3, 1.0);
	float phaseB = mod(phase + 1.0 / 3.0, 1.0);
	float phaseC = mod(phase + 2.0 / 3.0, 1.0);

	// rotate the direction the waves travel
	float rad = u_flowAngle * (-PI / 180.0);
	float cs = cos(rad), sn = sin(rad);
	vec2 q = fieldUV - 0.5;
	vec2 flowUV = vec2(q.x * cs - q.y * sn, q.x * sn + q.y * cs) + 0.5;

	float core = 0.8 + 0.8 * body;
	core *= (1.0 - coolingWave(flowUV, phase));
	core *= (1.0 - coolingWave(flowUV, phaseB));
	core *= (1.0 - coolingWave(flowUV, phaseC));
	core *= 2.0 * u_coreHeat;
	core += 2.0 * u_edgeHeat * seam;                       // energise the contour
	core = min(1.0, core) * (1.0 - solid);

	// brightness band scrolling around the outer aura
	float sweep = mod(phase * 3.0 - 0.1, 1.0);
	float y = mod(flowUV.y - sweep, 1.0);
	float bandMask = 0.5 + smoothstep(0.3, 0.65, y) * (1.0 - smoothstep(0.65, 1.0, y));
	float glow = 0.9 * pow(aura, 0.8) * bandMask * (5.0 * u_auraSize * u_auraSize) * border;

	core = pow(core, 1.2);
	float temp = clamp(core + glow, 0.0, 1.0);

	// interactive cursor heat on top of the ambient field
	float trail = texture(u_trail, clamp(trailUV, 0.0, 1.0)).r;
	temp = clamp(temp + u_trailHeat * trail * (1.0 - solid), 0.0, 1.0);

	temp += (0.005 + 0.35 * u_grain) * (speckle(gl_FragCoord.xy) - 0.5);

	// walk the palette by temperature; the mark fades in from the backdrop
	float stop = temp * u_paletteSize;
	vec4 tint = u_palette[0]; tint.rgb *= tint.a;
	float cover = 0.0;
	for (int i = 1; i < 7; i++) {
		if (i > int(u_paletteSize)) break;
		float m = clamp(stop - float(i - 1), 0.0, 1.0);
		if (i == 1) cover = m;
		vec4 c = u_palette[i - 1]; c.rgb *= c.a;
		tint = mix(tint, c, m);
	}

	vec3 rgb = tint.rgb * cover;
	float alpha = tint.a * cover;
	vec3 back = u_backdrop.rgb * u_backdrop.a;
	rgb = rgb + back * (1.0 - alpha);
	alpha = alpha + u_backdrop.a * (1.0 - alpha);

	rgb += 0.02 * (speckle(gl_FragCoord.xy + 17.3) - 0.5);

	fragColor = vec4(rgb, alpha);                          // premultiplied
}`;

/* ── CPU box blur via a running integral image (constant time per radius) ──── */
function boxBlur(src: Uint8ClampedArray, w: number, h: number, radius: number): Uint8ClampedArray {
	if (radius <= 0) return src.slice();
	const out = new Uint8ClampedArray(w * h);
	const sat = new Float64Array(w * h);
	for (let y = 0; y < h; y++) {
		let rowAcc = 0;
		for (let x = 0; x < w; x++) {
			const i = y * w + x;
			rowAcc += src[i];
			sat[i] = rowAcc + (y > 0 ? sat[i - w] : 0);
		}
	}
	for (let y = 0; y < h; y++) {
		const y0 = Math.max(0, y - radius);
		const y1 = Math.min(h - 1, y + radius);
		for (let x = 0; x < w; x++) {
			const x0 = Math.max(0, x - radius);
			const x1 = Math.min(w - 1, x + radius);
			const a = sat[y1 * w + x1];
			const b = x0 > 0 ? sat[y1 * w + (x0 - 1)] : 0;
			const c = y0 > 0 ? sat[(y0 - 1) * w + x1] : 0;
			const d = x0 > 0 && y0 > 0 ? sat[(y0 - 1) * w + (x0 - 1)] : 0;
			const area = (x1 - x0 + 1) * (y1 - y0 + 1);
			out[y * w + x] = Math.round((a - b - c + d) / area);
		}
	}
	return out;
}
// repeated box passes approximate a Gaussian
function stackBlur(src: Uint8ClampedArray, w: number, h: number, radius: number, passes: number): Uint8ClampedArray {
	if (radius <= 0 || passes <= 1) return boxBlur(src, w, h, radius);
	let buf = src;
	for (let p = 0; p < passes; p++) buf = boxBlur(buf, w, h, radius);
	return buf;
}

type BakedField = { data: Uint8Array; size: number };

// Rasterise the logo to a coverage mask, then pack three increasingly-soft blurs
// of it (wide / medium / tight) into one RGBA texture. `sampleMode` picks which
// channel of the source becomes the silhouette, so SVGs and PNGs both work.
function bakeFieldTexture(img: HTMLImageElement, sampleMode: string, threshold: number): BakedField | null {
	const S = FIELD_RES;
	const cv = document.createElement('canvas');
	cv.width = S; cv.height = S;
	const ctx = cv.getContext('2d', { willReadFrequently: true });
	if (!ctx) return null;
	ctx.clearRect(0, 0, S, S);

	const span = Math.round(S * SHAPE_INSET);
	const pad = Math.round((S - span) / 2);
	const iw = img.naturalWidth || img.width || 1;
	const ih = img.naturalHeight || img.height || 1;
	const ratio = iw / Math.max(ih, 1);
	let dw = span, dh = span;
	if (ratio >= 1) dh = Math.round(span / ratio); else dw = Math.round(span * ratio);
	const ox = pad + Math.round((span - dw) / 2);
	const oy = pad + Math.round((span - dh) / 2);
	ctx.imageSmoothingEnabled = true;
	ctx.imageSmoothingQuality = 'high';
	try { ctx.drawImage(img, ox, oy, dw, dh); }
	catch { return null; }

	let px: Uint8ClampedArray;
	try { px = ctx.getImageData(0, 0, S, S).data; }
	catch { return null; }

	const n = S * S;
	// mark dark (0), surround light (255) — the silhouette reads as a low value
	const mask = new Uint8ClampedArray(n);
	const thr = Math.max(0.02, Math.min(0.98, threshold));
	const feather = 0.16;
	for (let i = 0; i < n; i++) {
		const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
		const a = px[i * 4 + 3] / 255;
		const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
		let v: number;
		if (sampleMode === 'luminosity') v = a * luma;
		else if (sampleMode === 'inverseLuma') v = a * (1 - luma);
		else v = a;
		const inside = v <= thr - feather ? 0 : v >= thr + feather ? 1
			: (v - (thr - feather)) / (2 * feather);
		mask[i] = ((1 - inside) * 255) | 0;
	}

	const wideR = Math.max(1, Math.floor(0.15 * span));
	const medR = Math.max(1, Math.round(0.12 * wideR));
	const tightR = Math.max(1, Math.round((5 * span) / 1000));

	const wide = stackBlur(mask, S, S, wideR, 3);
	const med = stackBlur(mask, S, S, medR, 3);
	const tight = stackBlur(mask, S, S, tightR, 1);

	const data = new Uint8Array(n * 4);
	for (let i = 0; i < n; i++) {
		data[i * 4] = wide[i];       // R wide blur (halo + body)
		data[i * 4 + 1] = med[i];    // G medium blur (edge seam)
		data[i * 4 + 2] = tight[i];  // B silhouette
		data[i * 4 + 3] = 255;
	}
	return { data, size: S };
}

function loadImage(src: string): Promise<HTMLImageElement> {
	return new Promise((resolve, reject) => {
		const img = new Image();
		img.crossOrigin = 'anonymous';
		img.decoding = 'async';
		img.onload = () => resolve(img);
		img.onerror = () => reject(new Error(`Could not load ${src}`));
		img.src = src;
	});
}

function makeShader(gl: WebGL2RenderingContext, type: number, src: string) {
	const sh = gl.createShader(type)!;
	gl.shaderSource(sh, src);
	gl.compileShader(sh);
	if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
		console.error('[thermal-logo]', gl.getShaderInfoLog(sh));
		gl.deleteShader(sh);
		return null;
	}
	return sh;
}
function makeProgram(gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string) {
	const vs = makeShader(gl, gl.VERTEX_SHADER, vsSrc);
	const fs = makeShader(gl, gl.FRAGMENT_SHADER, fsSrc);
	if (!vs || !fs) return null;
	const p = gl.createProgram()!;
	gl.attachShader(p, vs);
	gl.attachShader(p, fs);
	gl.linkProgram(p);
	if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
		console.error('[thermal-logo] link', gl.getProgramInfoLog(p));
		return null;
	}
	return p;
}
function locate(gl: WebGL2RenderingContext, program: WebGLProgram, names: string[]) {
	const u: Record<string, WebGLUniformLocation | null> = {};
	for (const nm of names) u[nm] = gl.getUniformLocation(program, nm);
	return u;
}

function parseHex(hex: string): [number, number, number] {
	const h = String(hex || '').replace('#', '').trim();
	const full = h.length === 3 ? h.split('').map((x) => x + x).join('') : h.padEnd(6, '0').slice(0, 6);
	const n = Number.parseInt(full, 16);
	if (!Number.isFinite(n)) return [1, 1, 1];
	return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function clamp(v: number, min: number, max: number) {
	return Math.max(min, Math.min(max, Number.isFinite(v) ? v : min));
}

function ThermalStage(props: StageProps) {
	const {
		rootRef, size, input, reducedMotion,
		logo, sampleMode, maskThreshold, logoScale,
		speed, angle, innerGlow, outerGlow, contour, noise,
		pointerHeat, pointerRadius, coolSeconds,
		colorCold, colorCool, colorMid, colorWarm, colorHot, colorPeak,
		backgroundColor, transparentBackground,
	} = props;

	const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
	const cursorRef = React.useRef({ x: 0, y: 0, hasMoved: false });
	const loadIdRef = React.useRef(0);
	const tipRef = React.useRef({ x: 0.5, y: 0.5, active: 0 });

	const ctxRef = React.useRef<{
		gl: WebGL2RenderingContext | null;
		trail: { p: WebGLProgram; u: Record<string, WebGLUniformLocation | null> } | null;
		field: { p: WebGLProgram; u: Record<string, WebGLUniformLocation | null> } | null;
		fieldTex: WebGLTexture | null;
		trailTex: WebGLTexture[];
		trailFbo: WebGLFramebuffer[];
		cur: number;
		ready: boolean;
	}>({ gl: null, trail: null, field: null, fieldTex: null, trailTex: [], trailFbo: [], cur: 0, ready: false });

	const [assetReady, setAssetReady] = React.useState(false);
	useHeroAssetGate(assetReady);

	React.useEffect(() => {
		const onMove = (event: PointerEvent) => {
			cursorRef.current.x = event.clientX;
			cursorRef.current.y = event.clientY;
			cursorRef.current.hasMoved = true;
		};
		window.addEventListener('pointermove', onMove, { passive: true });
		return () => window.removeEventListener('pointermove', onMove);
	}, []);

	React.useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const gl = canvas.getContext('webgl2', { antialias: false, alpha: true, premultipliedAlpha: true });
		if (!gl) { console.error('[thermal-logo] WebGL2 unavailable'); return; }

		const trailP = makeProgram(gl, VERT, FRAG_TRAIL);
		const fieldP = makeProgram(gl, VERT, FRAG_FIELD);
		if (!trailP || !fieldP) return;

		const quad = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, quad);
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
		for (const prog of [trailP, fieldP]) {
			const loc = gl.getAttribLocation(prog, 'a_position');
			gl.enableVertexAttribArray(loc);
			gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
		}

		const trail = { p: trailP, u: locate(gl, trailP, ['u_src', 'u_px', 'u_decay', 'u_spread', 'u_tip', 'u_inject', 'u_tipR']) };
		const field = {
			p: fieldP, u: locate(gl, fieldP, [
				'u_res', 'u_time', 'u_ratio', 'u_field', 'u_trail', 'u_center', 'u_halfSpan',
				'u_flowAngle', 'u_grain', 'u_coreHeat', 'u_auraSize', 'u_edgeHeat', 'u_trailHeat',
				'u_palette[0]', 'u_paletteSize', 'u_backdrop',
			]),
		};

		const fieldTex = gl.createTexture();
		gl.bindTexture(gl.TEXTURE_2D, fieldTex);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

		const trailTex: WebGLTexture[] = [];
		const trailFbo: WebGLFramebuffer[] = [];
		const blank = new Uint8Array(TRAIL_RES * TRAIL_RES * 4);
		for (let i = 0; i < 2; i++) {
			const tx = gl.createTexture()!;
			gl.bindTexture(gl.TEXTURE_2D, tx);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, TRAIL_RES, TRAIL_RES, 0, gl.RGBA, gl.UNSIGNED_BYTE, blank);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
			const fb = gl.createFramebuffer()!;
			gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
			gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tx, 0);
			trailTex.push(tx); trailFbo.push(fb);
		}
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);

		const st = ctxRef.current;
		st.gl = gl; st.trail = trail; st.field = field;
		st.fieldTex = fieldTex; st.trailTex = trailTex; st.trailFbo = trailFbo; st.cur = 0;

		return () => {
			st.gl = null; st.trail = null; st.field = null;
			st.fieldTex = null; st.trailTex = []; st.trailFbo = []; st.ready = false;
		};
	}, []);

	React.useEffect(() => {
		let cancelled = false;
		const loadId = ++loadIdRef.current;
		const upload = (baked: BakedField | null) => {
			if (!baked || cancelled || loadId !== loadIdRef.current) return;
			const st = ctxRef.current;
			const gl = st.gl;
			if (!gl || !st.fieldTex) return;
			gl.bindTexture(gl.TEXTURE_2D, st.fieldTex);
			gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, baked.size, baked.size, 0, gl.RGBA, gl.UNSIGNED_BYTE, baked.data);
			st.ready = true;
		};
		loadImage(logo)
			.then((img) => { upload(bakeFieldTexture(img, sampleMode, maskThreshold)); setAssetReady(true); })
			.catch(() => {
				if (cancelled || logo === DEFAULT_LOGO) { setAssetReady(true); return; }
				loadImage(DEFAULT_LOGO)
					.then((img) => { upload(bakeFieldTexture(img, sampleMode, maskThreshold)); setAssetReady(true); })
					.catch(() => { setAssetReady(true); });
			});
		return () => { cancelled = true; };
	}, [logo, sampleMode, maskThreshold]);

	useHeroAnimationFrame(rootRef, ({ elapsed, delta }) => {
		const st = ctxRef.current;
		const gl = st.gl;
		const canvas = canvasRef.current;
		if (!gl || !st.trail || !st.field || !canvas || !st.ready) return;

		const width = Math.max(1, Math.floor(size.width || canvas.clientWidth || 1));
		const height = Math.max(1, Math.floor(size.height || canvas.clientHeight || 1));
		const dpr = clamp(size.dpr || window.devicePixelRatio || 1, 1, 2);
		const bw = Math.round(width * dpr);
		const bh = Math.round(height * dpr);
		if (canvas.width !== bw || canvas.height !== bh) {
			canvas.width = bw; canvas.height = bh;
			canvas.style.width = `${width}px`;
			canvas.style.height = `${height}px`;
		}

		const ratio = width / Math.max(1, height);
		const shortEdge = Math.min(width, height);
		// half the mark's extent (aspect-corrected units where the height spans 1)
		const halfSpan = 0.5 * (shortEdge / Math.max(1, height)) * clamp(logoScale, 0.2, 1.4);

		const bounds = rootRef.current?.getBoundingClientRect();
		const cursor = cursorRef.current;
		const tip = tipRef.current;
		let localX = 0, localY = 0, inside = false;
		if (bounds && cursor.hasMoved) {
			const nx = (cursor.x - bounds.left) / Math.max(1, bounds.width);
			const ny = 1 - (cursor.y - bounds.top) / Math.max(1, bounds.height);
			localX = ((nx - 0.5) * ratio) / halfSpan;
			localY = (ny - 0.5) / halfSpan;
			inside = nx >= -0.05 && nx <= 1.05 && ny >= -0.05 && ny <= 1.05;
		} else if (typeof input?.x === 'number') {
			localX = ((input.x - 0.5) * ratio) / halfSpan;
			localY = (input.y - 0.5) / halfSpan;
			inside = !!input.active;
		}
		const targetActive = inside && !reducedMotion ? 1 : 0;
		const ease = 1 - Math.exp(-Math.max(0.001, delta) / 0.05);
		if (targetActive) { tip.x += (localX * 0.5 + 0.5 - tip.x) * ease; tip.y += (localY * 0.5 + 0.5 - tip.y) * ease; }
		tip.active += (targetActive - tip.active) * ease;

		const dt = Math.min(0.05, Math.max(0.001, delta));

		// ── Pass 1: cursor-heat feedback → next FBO. ──
		const next = 1 - st.cur;
		gl.bindFramebuffer(gl.FRAMEBUFFER, st.trailFbo[next]);
		gl.viewport(0, 0, TRAIL_RES, TRAIL_RES);
		gl.disable(gl.BLEND);
		gl.useProgram(st.trail.p);
		gl.activeTexture(gl.TEXTURE1);
		gl.bindTexture(gl.TEXTURE_2D, st.trailTex[st.cur]);
		const tu = st.trail.u;
		gl.uniform1i(tu.u_src, 1);
		gl.uniform2f(tu.u_px, 1 / TRAIL_RES, 1 / TRAIL_RES);
		gl.uniform1f(tu.u_decay, Math.exp(-dt / clamp(coolSeconds, 0.2, 6)));
		gl.uniform1f(tu.u_spread, 0.16);
		gl.uniform2f(tu.u_tip, clamp(tip.x, 0, 1), clamp(tip.y, 0, 1));
		gl.uniform1f(tu.u_inject, tip.active > 0.02 ? clamp(pointerHeat, 0, 3) * dt * 6.5 * tip.active : 0);
		gl.uniform1f(tu.u_tipR, clamp(pointerRadius, 0.03, 0.8) * 0.5);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
		st.cur = next;

		// ── Pass 2: field → canvas. ──
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		gl.viewport(0, 0, bw, bh);
		gl.enable(gl.BLEND);
		gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);   // premultiplied
		gl.useProgram(st.field.p);
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, st.fieldTex);
		gl.activeTexture(gl.TEXTURE1);
		gl.bindTexture(gl.TEXTURE_2D, st.trailTex[st.cur]);
		const clock = reducedMotion ? 30.0 : elapsed * clamp(speed, 0, 3);
		const u = st.field.u;
		gl.uniform2f(u.u_res, bw, bh);
		gl.uniform1f(u.u_time, clock);
		gl.uniform1f(u.u_ratio, ratio);
		gl.uniform1i(u.u_field, 0);
		gl.uniform1i(u.u_trail, 1);
		gl.uniform2f(u.u_center, 0, 0);
		gl.uniform1f(u.u_halfSpan, halfSpan);
		gl.uniform1f(u.u_flowAngle, clamp(angle, 0, 360));
		gl.uniform1f(u.u_grain, clamp(noise, 0, 1));
		gl.uniform1f(u.u_coreHeat, clamp(innerGlow, 0, 1));
		gl.uniform1f(u.u_auraSize, clamp(outerGlow, 0, 1));
		gl.uniform1f(u.u_edgeHeat, clamp(contour, 0, 1));
		gl.uniform1f(u.u_trailHeat, clamp(pointerHeat, 0, 3));
		const [r0, g0, b0] = parseHex(colorCold);
		const [r1, g1, b1] = parseHex(colorCool);
		const [r2, g2, b2] = parseHex(colorMid);
		const [r3, g3, b3] = parseHex(colorWarm);
		const [r4, g4, b4] = parseHex(colorHot);
		const [r5, g5, b5] = parseHex(colorPeak);
		gl.uniform4fv(u['u_palette[0]'], [
			r0, g0, b0, 1, r1, g1, b1, 1, r2, g2, b2, 1,
			r3, g3, b3, 1, r4, g4, b4, 1, r5, g5, b5, 1,
		]);
		gl.uniform1f(u.u_paletteSize, 6);
		const [kr, kg, kb] = parseHex(backgroundColor);
		gl.uniform4f(u.u_backdrop, kr, kg, kb, transparentBackground ? 0 : 1);
		gl.clearColor(0, 0, 0, 0);
		gl.clear(gl.COLOR_BUFFER_BIT);
		gl.drawArrays(gl.TRIANGLES, 0, 3);
	});

	return <canvas ref={canvasRef} className="crazygl-thermal-canvas" aria-hidden="true" />;
}

function ThermalLogoHero(props: HeroComponentProps) {
	const {
		rootRef, size, input, reducedMotion,
		logo = DEFAULT_LOGO,
		sampleMode = 'alpha',
		maskThreshold = 0.4,
		logoScale = 0.5,
		speed = 0.45,
		angle = 0,
		innerGlow = 0.3,
		outerGlow = 0.5,
		contour = 0.5,
		noise = 0.12,
		pointerHeat = 0.85,
		pointerRadius = 0.12,
		coolSeconds = 1.6,
		colorCold = '#03040e',
		colorCool = '#0c38c5',
		colorMid = '#2d8dfe',
		colorWarm = '#fe7b14',
		colorHot = '#ffce3a',
		colorPeak = '#fef7dc',
		backgroundColor = '#000000',
		transparentBackground = false,
	} = props as any;

	const content = useContent(props);
	useHeroReady(props);
	const showContent = (props as any).contentType !== 'none';

	return (
		<>
			<crazygl-stage
				style={{
					position: 'absolute',
					inset: 0,
					zIndex: 0,
					overflow: 'hidden',
					background: transparentBackground ? 'transparent' : backgroundColor,
				} as React.CSSProperties}
			>
				<ThermalStage
					rootRef={rootRef}
					size={size}
					input={input}
					reducedMotion={!!reducedMotion}
					logo={typeof logo === 'string' && logo ? logo : DEFAULT_LOGO}
					sampleMode={String(sampleMode)}
					maskThreshold={Number(maskThreshold)}
					logoScale={Number(logoScale)}
					speed={Number(speed)}
					angle={Number(angle)}
					innerGlow={Number(innerGlow)}
					outerGlow={Number(outerGlow)}
					contour={Number(contour)}
					noise={Number(noise)}
					pointerHeat={Number(pointerHeat)}
					pointerRadius={Number(pointerRadius)}
					coolSeconds={Number(coolSeconds)}
					colorCold={String(colorCold)}
					colorCool={String(colorCool)}
					colorMid={String(colorMid)}
					colorWarm={String(colorWarm)}
					colorHot={String(colorHot)}
					colorPeak={String(colorPeak)}
					backgroundColor={String(backgroundColor)}
					transparentBackground={!!transparentBackground}
				/>
			</crazygl-stage>
			{showContent ? (
				<crazygl-content>
					<div className="crazygl-thermal-copy">{content.node}</div>
				</crazygl-content>
			) : null}
		</>
	);
}

export default function ThermalLogo(props: any) {
	return <CrazyGLWrapper hero={ThermalLogoHero} metadata={metadata as any} {...props} />;
}

export { metadata };
