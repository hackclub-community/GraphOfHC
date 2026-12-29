import type {
	Camera,
	PackedGraph,
	ResolvedPalette,
	RenderStats
} from './types';

export interface RendererSettings {
	lightMode: boolean;
	useYswsColor: boolean;
	nodeSize: number;
	edgeWeight: number;
	disableLod: boolean;
}

const EDGE_BASE_BUDGET = 15000;
const EDGE_ZOOM_EXPONENT = 2.4;
const MIN_QUALITY = 0.12;
const MAX_HOVER_NEIGHBORS = 64;
const RING_SEGMENTS = 24;

const NODE_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec3 a_node;
layout(location = 2) in vec4 a_color;

uniform vec2 u_offset;
uniform float u_scale;
uniform vec2 u_resolution;
uniform float u_nodeSize;

out vec2 v_local;
out float v_radius;
out vec4 v_color;

void main() {
	vec2 screen = (a_node.xy + u_offset) * u_scale;
	float pixelRadius = max(0.35, max(a_node.z, 0.2) * u_scale * u_nodeSize);
	// One extra pixel gives the fragment shader room for analytical AA.
	float extent = pixelRadius + 1.0;
	screen += a_corner * extent;

	vec2 clip = vec2(
		screen.x / u_resolution.x * 2.0 - 1.0,
		1.0 - screen.y / u_resolution.y * 2.0
	);
	gl_Position = vec4(clip, 0.0, 1.0);

	v_local = a_corner * extent;
	v_radius = pixelRadius;
	v_color = a_color;
}`;

const NODE_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_local;
in float v_radius;
in vec4 v_color;

out vec4 outColor;

void main() {
	float distanceToCenter = length(v_local);
	float coverage = clamp(v_radius + 0.5 - distanceToCenter, 0.0, 1.0);
	if (coverage <= 0.0) discard;
	outColor = vec4(v_color.rgb, v_color.a * coverage);
}`;

const EDGE_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec4 a_segment;
layout(location = 2) in vec4 a_color;

uniform vec2 u_offset;
uniform float u_scale;
uniform vec2 u_resolution;
uniform float u_edgeWidth;

out float v_side;
out float v_halfWidth;
out vec4 v_color;

void main() {
	vec2 p1 = (a_segment.xy + u_offset) * u_scale;
	vec2 p2 = (a_segment.zw + u_offset) * u_scale;
	vec2 delta = p2 - p1;
	float segmentLength = length(delta);
	vec2 direction = segmentLength > 0.0001 ? delta / segmentLength : vec2(1.0, 0.0);
	vec2 normal = vec2(-direction.y, direction.x);

	float halfWidth = max(0.5, u_edgeWidth * 0.5);
	float extent = halfWidth + 1.0;
	float t = (a_corner.x + 1.0) * 0.5;
	vec2 screen = mix(p1, p2, t) + normal * a_corner.y * extent;

	vec2 clip = vec2(
		screen.x / u_resolution.x * 2.0 - 1.0,
		1.0 - screen.y / u_resolution.y * 2.0
	);
	gl_Position = vec4(clip, 0.0, 1.0);

	v_side = a_corner.y * extent;
	v_halfWidth = halfWidth;
	v_color = a_color;
}`;

const EDGE_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in float v_side;
in float v_halfWidth;
in vec4 v_color;

uniform float u_opacity;
out vec4 outColor;

void main() {
	float coverage = clamp(v_halfWidth + 0.5 - abs(v_side), 0.0, 1.0);
	if (coverage <= 0.0) discard;
	outColor = vec4(v_color.rgb, v_color.a * coverage * u_opacity);
}`;

interface HoverBatch {
	points: Float32Array;
	colors: Uint8Array;
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
	const shader = gl.createShader(type);
	if (!shader) throw new Error('Unable to create WebGL shader.');
	gl.shaderSource(shader, source);
	gl.compileShader(shader);
	if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
		const log = gl.getShaderInfoLog(shader) ?? 'Unknown shader compilation error.';
		gl.deleteShader(shader);
		throw new Error(log);
	}
	return shader;
}

function createProgram(gl: WebGL2RenderingContext, vertexSource: string, fragmentSource: string) {
	const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
	const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
	const program = gl.createProgram();
	if (!program) throw new Error('Unable to create WebGL program.');
	gl.attachShader(program, vertex);
	gl.attachShader(program, fragment);
	gl.linkProgram(program);
	gl.deleteShader(vertex);
	gl.deleteShader(fragment);
	if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
		const log = gl.getProgramInfoLog(program) ?? 'Unknown program link error.';
		gl.deleteProgram(program);
		throw new Error(log);
	}
	return program;
}

function rgbaBytes(color: [number, number, number, number]): [number, number, number, number] {
	return color;
}

export class GraphRenderer {
	private readonly gl: WebGL2RenderingContext;
	private readonly nodeProgram: WebGLProgram;
	private readonly edgeProgram: WebGLProgram;
	private readonly nodeUniforms: Record<string, WebGLUniformLocation | null>;
	private readonly edgeUniforms: Record<string, WebGLUniformLocation | null>;

	private readonly cornerBuffer: WebGLBuffer;
	private readonly nodeGeometryBuffer: WebGLBuffer;
	private readonly nodeColorBuffer: WebGLBuffer;
	private readonly edgeGeometryBuffer: WebGLBuffer;
	private readonly edgeColorBuffer: WebGLBuffer;
	private readonly overlayGeometryBuffer: WebGLBuffer;
	private readonly overlayColorBuffer: WebGLBuffer;

	private readonly nodeVao: WebGLVertexArrayObject;
	private readonly edgeVao: WebGLVertexArrayObject;
	private readonly overlayVao: WebGLVertexArrayObject;

	private graph: PackedGraph | null = null;
	private palette: ResolvedPalette | null = null;
	private nodeColorNormal: Uint8Array | null = null;
	private nodeColorYsws: Uint8Array | null = null;
	private edgeColorNormal: Uint8Array | null = null;
	private edgeColorYsws: Uint8Array | null = null;

	private settings: RendererSettings = {
		lightMode: false,
		useYswsColor: false,
		nodeSize: 6,
		edgeWeight: 0.3,
		disableLod: false
	};

	private hoverIndex = -1;
	private hoverNeighbors: number[] = [];

	private quality = 1;
	private frameEma = 0;
	private lastRenderTime = 0;
	private slowFrames = 0;
	private fastFrames = 0;

	private stats: RenderStats = {
		nodeCount: 0,
		edgeCount: 0,
		nodesDrawn: 0,
		edgesDrawn: 0,
		nodeBudgetStart: 0,
		quality: 1
	};

	constructor(canvas: HTMLCanvasElement) {
		const gl = canvas.getContext('webgl2', {
			alpha: false,
			antialias: false,
			depth: false,
			stencil: false,
			powerPreference: 'high-performance',
			preserveDrawingBuffer: false
		});
		if (!gl) throw new Error('WebGL2 is not supported by this browser.');
		this.gl = gl;

		this.nodeProgram = createProgram(gl, NODE_VERTEX_SHADER, NODE_FRAGMENT_SHADER);
		this.edgeProgram = createProgram(gl, EDGE_VERTEX_SHADER, EDGE_FRAGMENT_SHADER);

		this.nodeUniforms = {
			offset: gl.getUniformLocation(this.nodeProgram, 'u_offset'),
			scale: gl.getUniformLocation(this.nodeProgram, 'u_scale'),
			resolution: gl.getUniformLocation(this.nodeProgram, 'u_resolution'),
			nodeSize: gl.getUniformLocation(this.nodeProgram, 'u_nodeSize')
		};
		this.edgeUniforms = {
			offset: gl.getUniformLocation(this.edgeProgram, 'u_offset'),
			scale: gl.getUniformLocation(this.edgeProgram, 'u_scale'),
			resolution: gl.getUniformLocation(this.edgeProgram, 'u_resolution'),
			edgeWidth: gl.getUniformLocation(this.edgeProgram, 'u_edgeWidth'),
			opacity: gl.getUniformLocation(this.edgeProgram, 'u_opacity')
		};

		const createBuffer = () => {
			const buffer = gl.createBuffer();
			if (!buffer) throw new Error('Unable to create WebGL buffer.');
			return buffer;
		};
		this.cornerBuffer = createBuffer();
		this.nodeGeometryBuffer = createBuffer();
		this.nodeColorBuffer = createBuffer();
		this.edgeGeometryBuffer = createBuffer();
		this.edgeColorBuffer = createBuffer();
		this.overlayGeometryBuffer = createBuffer();
		this.overlayColorBuffer = createBuffer();

		const createVao = () => {
			const vao = gl.createVertexArray();
			if (!vao) throw new Error('Unable to create WebGL vertex array.');
			return vao;
		};
		this.nodeVao = createVao();
		this.edgeVao = createVao();
		this.overlayVao = createVao();

		const corners = new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]);
		gl.bindBuffer(gl.ARRAY_BUFFER, this.cornerBuffer);
		gl.bufferData(gl.ARRAY_BUFFER, corners, gl.STATIC_DRAW);

		this.setupNodeVao();
		this.setupEdgeVao(this.edgeVao, this.edgeGeometryBuffer, this.edgeColorBuffer);
		this.setupEdgeVao(this.overlayVao, this.overlayGeometryBuffer, this.overlayColorBuffer);
		gl.bindVertexArray(null);

		gl.disable(gl.DEPTH_TEST);
		gl.disable(gl.CULL_FACE);
		gl.enable(gl.BLEND);
		gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
	}

	private setupNodeVao() {
		const gl = this.gl;
		gl.bindVertexArray(this.nodeVao);
		gl.bindBuffer(gl.ARRAY_BUFFER, this.cornerBuffer);
		gl.enableVertexAttribArray(0);
		gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
		gl.vertexAttribDivisor(0, 0);

		gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeGeometryBuffer);
		gl.enableVertexAttribArray(1);
		gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 12, 0);
		gl.vertexAttribDivisor(1, 1);

		gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeColorBuffer);
		gl.enableVertexAttribArray(2);
		gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 4, 0);
		gl.vertexAttribDivisor(2, 1);
	}

	private setupEdgeVao(
		vao: WebGLVertexArrayObject,
		geometryBuffer: WebGLBuffer,
		colorBuffer: WebGLBuffer
	) {
		const gl = this.gl;
		gl.bindVertexArray(vao);
		gl.bindBuffer(gl.ARRAY_BUFFER, this.cornerBuffer);
		gl.enableVertexAttribArray(0);
		gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
		gl.vertexAttribDivisor(0, 0);

		gl.bindBuffer(gl.ARRAY_BUFFER, geometryBuffer);
		gl.enableVertexAttribArray(1);
		gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 16, 0);
		gl.vertexAttribDivisor(1, 1);

		gl.bindBuffer(gl.ARRAY_BUFFER, colorBuffer);
		gl.enableVertexAttribArray(2);
		gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 4, 0);
		gl.vertexAttribDivisor(2, 1);
	}

	fillColors(
		count: number,
		colorIds: Uint32Array,
		defaultId: number,
		uniformColor: [number, number, number, number] | null
	): Uint8Array {
		const result = new Uint8Array(count * 4);
		const palette = this.palette;
		if (!palette) return result;
		if (uniformColor) {
			for (let i = 0; i < count; i += 1) {
				result[i * 4] = uniformColor[0];
				result[i * 4 + 1] = uniformColor[1];
				result[i * 4 + 2] = uniformColor[2];
				result[i * 4 + 3] = uniformColor[3];
			}
			return result;
		}

		const fallbackOffset = palette.valid[defaultId] ? defaultId * 4 : -1;
		for (let i = 0; i < count; i += 1) {
			let id = colorIds[i];
			if (!palette.valid[id]) id = defaultId;
			const source = palette.valid[id] ? id * 4 : fallbackOffset;
			if (source < 0) continue;
			const target = i * 4;
			result[target] = palette.rgba[source];
			result[target + 1] = palette.rgba[source + 1];
			result[target + 2] = palette.rgba[source + 2];
			result[target + 3] = palette.rgba[source + 3];
		}
		return result;
	}

	setGraph(graph: PackedGraph, palette: ResolvedPalette) {
		const gl = this.gl;
		this.graph = graph;
		this.palette = palette;
		this.hoverIndex = -1;
		this.hoverNeighbors = [];
		this.quality = 1;
		this.frameEma = 0;
		this.lastRenderTime = 0;
		this.slowFrames = 0;
		this.fastFrames = 0;

		this.nodeColorNormal = this.fillColors(
			graph.nodeCount,
			graph.nodeColorId,
			graph.defaultNodeColorId,
			null
		);
		this.nodeColorYsws = this.fillColors(
			graph.nodeCount,
			graph.nodeYswsColorId,
			graph.defaultNodeColorId,
			null
		);
		this.edgeColorNormal = this.fillColors(
			graph.edgeCount,
			graph.edgeColorId,
			graph.defaultEdgeColorId,
			null
		);

		const edgeDefaultDraw = graph.defaultEdgeColorId;
		const defaultEdgeBytes: [number, number, number, number] | null =
			palette.valid[edgeDefaultDraw]
				? [
						palette.rgba[edgeDefaultDraw * 4],
						palette.rgba[edgeDefaultDraw * 4 + 1],
						palette.rgba[edgeDefaultDraw * 4 + 2],
						palette.rgba[edgeDefaultDraw * 4 + 3]
					]
				: [128, 128, 128, 255];
		this.edgeColorYsws = this.fillColors(
			graph.edgeCount,
			graph.edgeColorId,
			graph.defaultEdgeColorId,
			rgbaBytes(defaultEdgeBytes)
		);

		gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeGeometryBuffer);
		gl.bufferData(gl.ARRAY_BUFFER, graph.nodePosRadius, gl.STATIC_DRAW);
		gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeGeometryBuffer);
		gl.bufferData(gl.ARRAY_BUFFER, graph.edgePoints, gl.STATIC_DRAW);

		this.uploadSelectedColors();
		this.stats = {
			nodeCount: graph.nodeCount,
			edgeCount: graph.edgeCount,
			nodesDrawn: graph.nodeCount,
			edgesDrawn: graph.edgeCount,
			nodeBudgetStart: 0,
			quality: 1
		};
	}

	private uploadSelectedColors() {
		const gl = this.gl;
		const graph = this.graph;
		if (!graph) return;
		const nodeColors = this.settings.useYswsColor ? this.nodeColorYsws : this.nodeColorNormal;
		const edgeColors = this.settings.useYswsColor ? this.edgeColorYsws : this.edgeColorNormal;

		gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeColorBuffer);
		gl.bufferData(gl.ARRAY_BUFFER, nodeColors ?? new Uint8Array(0), gl.STATIC_DRAW);
		gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeColorBuffer);
		gl.bufferData(gl.ARRAY_BUFFER, edgeColors ?? new Uint8Array(0), gl.STATIC_DRAW);
	}

	setSettings(settings: RendererSettings) {
		const yswsChanged = settings.useYswsColor !== this.settings.useYswsColor;
		this.settings = settings;
		if (yswsChanged && this.graph) this.uploadSelectedColors();
	}

	setHover(index: number, neighbors: number[]) {
		if (index === this.hoverIndex) return;
		this.hoverIndex = index;
		this.hoverNeighbors = index >= 0 ? neighbors.slice(0, MAX_HOVER_NEIGHBORS) : [];
	}

	getStats(): RenderStats {
		return this.stats;
	}

	private updateAdaptiveQuality(now: number) {
		if (this.settings.disableLod) {
			this.quality = 1;
			this.frameEma = 0;
			this.lastRenderTime = now;
			return;
		}

		const delta = this.lastRenderTime > 0 ? now - this.lastRenderTime : 0;
		this.lastRenderTime = now;
		// Ignore idle gaps: they do not describe rendering cost.
		if (delta <= 0 || delta > 120) return;

		this.frameEma = this.frameEma === 0 ? delta : this.frameEma * 0.85 + delta * 0.15;

		if (this.frameEma > 20.5) {
			this.fastFrames = 0;
			this.slowFrames += 1;
			if (this.slowFrames >= 3) {
				this.quality = Math.max(MIN_QUALITY, this.quality * 0.72);
				this.slowFrames = 0;
			}
		} else if (this.frameEma < 17.8) {
			this.slowFrames = 0;
			this.fastFrames += 1;
			if (this.fastFrames >= 45 && this.quality < 1) {
				this.quality = Math.min(1, this.quality + 0.08);
				this.fastFrames = 0;
			}
		} else {
			this.slowFrames = 0;
			this.fastFrames = 0;
		}
	}

	private computeBudgets(camera: Camera) {
		const graph = this.graph!;
		if (this.settings.disableLod) {
			return {
				nodeCount: graph.nodeCount,
				edgeCount: graph.edgeCount,
				nodeStart: 0
			};
		}

		const zoom = Math.max(0.05, camera.scale / Math.max(camera.fitScale, 0.000001));
		const desiredEdges = Math.min(
			graph.edgeCount,
			Math.round(EDGE_BASE_BUDGET * Math.pow(zoom, EDGE_ZOOM_EXPONENT))
		);
		const edgeCount = Math.max(0, Math.min(graph.edgeCount, Math.round(desiredEdges * this.quality)));

		let nodeCount = graph.nodeCount;
		if (this.quality < 0.3) {
			const fraction = Math.min(1, 0.55 + this.quality);
			nodeCount = Math.min(
				graph.nodeCount,
				Math.max(15000, Math.round(graph.nodeCount * fraction))
			);
		}
		return {
			nodeCount,
			edgeCount,
			nodeStart: graph.nodeCount - nodeCount
		};
	}

	/** Point instance attributes at a sub-range of the sorted static buffers. */
	private setInstanceRange(kind: 'node' | 'edge', startInstance: number) {
		const gl = this.gl;
		if (kind === 'node') {
			gl.bindVertexArray(this.nodeVao);
			gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeGeometryBuffer);
			gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 12, startInstance * 12);
			gl.bindBuffer(gl.ARRAY_BUFFER, this.nodeColorBuffer);
			gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 4, startInstance * 4);
		} else {
			gl.bindVertexArray(this.edgeVao);
			gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeGeometryBuffer);
			gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 16, startInstance * 16);
			gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeColorBuffer);
			gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 4, startInstance * 4);
		}
	}

	private uploadOverlay(batch: HoverBatch) {
		const gl = this.gl;
		gl.bindVertexArray(this.overlayVao);
		gl.bindBuffer(gl.ARRAY_BUFFER, this.overlayGeometryBuffer);
		gl.bufferData(gl.ARRAY_BUFFER, batch.points, gl.DYNAMIC_DRAW);
		gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 16, 0);
		gl.bindBuffer(gl.ARRAY_BUFFER, this.overlayColorBuffer);
		gl.bufferData(gl.ARRAY_BUFFER, batch.colors, gl.DYNAMIC_DRAW);
		gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 4, 0);
	}

	private buildHoverBatches(): { edges: HoverBatch; rings: HoverBatch } {
		const graph = this.graph;
		const edgePoints: number[] = [];
		const edgeColors: number[] = [];
		const ringPoints: number[] = [];
		const ringColors: number[] = [];

		const push = (
			points: number[],
			colors: number[],
			x1: number,
			y1: number,
			x2: number,
			y2: number,
			color: [number, number, number, number]
		) => {
			points.push(x1, y1, x2, y2);
			colors.push(color[0], color[1], color[2], color[3]);
		};

		const pushRing = (
			centerX: number,
			centerY: number,
			radiusWorld: number,
			color: [number, number, number, number]
		) => {
			let prevX = centerX + radiusWorld;
			let prevY = centerY;
			for (let i = 1; i <= RING_SEGMENTS; i += 1) {
				const angle = (i / RING_SEGMENTS) * Math.PI * 2;
				const x = centerX + Math.cos(angle) * radiusWorld;
				const y = centerY + Math.sin(angle) * radiusWorld;
				push(ringPoints, ringColors, prevX, prevY, x, y, color);
				prevX = x;
				prevY = y;
			}
		};

		if (!graph || this.hoverIndex < 0 || this.hoverIndex >= graph.nodeCount) {
			return {
				edges: { points: new Float32Array(0), colors: new Uint8Array(0) },
				rings: { points: new Float32Array(0), colors: new Uint8Array(0) }
			};
		}

		const light = this.settings.lightMode;
		const strong: [number, number, number, number] = light
			? [0, 0, 0, 242]
			: [255, 214, 140, 242];
		const soft: [number, number, number, number] = light
			? [0, 0, 0, 150]
			: [255, 214, 140, 150];

		const baselineScale = Math.max(this.statsScale, 0.000001);
		const nodeSize = this.settings.nodeSize;
		const hoverOffset = this.hoverIndex * 3;
		const hoverX = graph.nodePosRadius[hoverOffset];
		const hoverY = graph.nodePosRadius[hoverOffset + 1];
		const hoverPixelRadius = Math.max(
			0.35,
			Math.max(0.2, graph.nodePosRadius[hoverOffset + 2]) * baselineScale * nodeSize
		);

		for (const neighbor of this.hoverNeighbors) {
			if (neighbor < 0 || neighbor >= graph.nodeCount) continue;
			const offset = neighbor * 3;
			const nx = graph.nodePosRadius[offset];
			const ny = graph.nodePosRadius[offset + 1];
			push(edgePoints, edgeColors, hoverX, hoverY, nx, ny, strong);
		}

		// Rings sit outside the normal radius. The node itself is never scaled up.
		pushRing(hoverX, hoverY, (hoverPixelRadius + 4.5) / baselineScale, strong);
		for (const neighbor of this.hoverNeighbors) {
			if (neighbor < 0 || neighbor >= graph.nodeCount) continue;
			const offset = neighbor * 3;
			const neighborPixelRadius = Math.max(
				0.35,
				Math.max(0.2, graph.nodePosRadius[offset + 2]) * baselineScale * nodeSize
			);
			pushRing(
				graph.nodePosRadius[offset],
				graph.nodePosRadius[offset + 1],
				(neighborPixelRadius + 2.5) / baselineScale,
				soft
			);
		}

		return {
			edges: { points: new Float32Array(edgePoints), colors: new Uint8Array(edgeColors) },
			rings: { points: new Float32Array(ringPoints), colors: new Uint8Array(ringColors) }
		};
	}

	private statsScale = 1;

	render(camera: Camera): RenderStats {
		const gl = this.gl;
		const graph = this.graph;
		const now = performance.now();
		this.updateAdaptiveQuality(now);
		this.statsScale = camera.scale;

		gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
		if (this.settings.lightMode) gl.clearColor(1, 1, 1, 1);
		else gl.clearColor(0, 0, 0, 1);
		gl.clear(gl.COLOR_BUFFER_BIT);

		if (!graph || !this.palette) return this.stats;

		const budgets = this.computeBudgets(camera);
		const width = Math.max(1, camera.width);
		const height = Math.max(1, camera.height);
		const resolutionX = width;
		const resolutionY = height;

		const useEdgeProgram = (
			edgeWidth: number,
			opacity: number
		) => {
			gl.useProgram(this.edgeProgram);
			gl.uniform2f(this.edgeUniforms.offset, camera.offsetX, camera.offsetY);
			gl.uniform1f(this.edgeUniforms.scale, camera.scale);
			gl.uniform2f(this.edgeUniforms.resolution, resolutionX, resolutionY);
			gl.uniform1f(this.edgeUniforms.edgeWidth, edgeWidth);
			gl.uniform1f(this.edgeUniforms.opacity, opacity);
		};

		// Strongest edges are at the end of the sorted edge arrays. Drawing that
		// suffix from weakest to strongest puts important edges on top.
		if (budgets.edgeCount > 0) {
			useEdgeProgram(1.0, this.settings.edgeWeight);
			this.setInstanceRange('edge', graph.edgeCount - budgets.edgeCount);
			gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, budgets.edgeCount);
		}

		const hasHover = this.hoverIndex >= 0 && this.hoverIndex < graph.nodeCount;
		const hoverBatches = hasHover ? this.buildHoverBatches() : null;

		// Highlighted incident edges go above regular edges but below all nodes.
		if (hoverBatches && hoverBatches.edges.points.length > 0) {
			this.uploadOverlay(hoverBatches.edges);
			useEdgeProgram(1.5, 1.0);
			gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, hoverBatches.edges.points.length / 4);
		}

		if (budgets.nodeCount > 0) {
			gl.useProgram(this.nodeProgram);
			gl.uniform2f(this.nodeUniforms.offset, camera.offsetX, camera.offsetY);
			gl.uniform1f(this.nodeUniforms.scale, camera.scale);
			gl.uniform2f(this.nodeUniforms.resolution, resolutionX, resolutionY);
			gl.uniform1f(this.nodeUniforms.nodeSize, this.settings.nodeSize);
			this.setInstanceRange('node', budgets.nodeStart);
			gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, budgets.nodeCount);
		}

		// Hover rings are outlines only, so hovering never changes a node's size.
		if (hoverBatches && hoverBatches.rings.points.length > 0) {
			this.uploadOverlay(hoverBatches.rings);
			useEdgeProgram(1.8, 1.0);
			gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, hoverBatches.rings.points.length / 4);
		}

		gl.bindVertexArray(null);

		this.stats = {
			nodeCount: graph.nodeCount,
			edgeCount: graph.edgeCount,
			nodesDrawn: budgets.nodeCount,
			edgesDrawn: budgets.edgeCount,
			nodeBudgetStart: budgets.nodeStart,
			quality: this.quality
		};
		return this.stats;
	}

	destroy() {
		const gl = this.gl;
		gl.deleteProgram(this.nodeProgram);
		gl.deleteProgram(this.edgeProgram);
		for (const buffer of [
			this.cornerBuffer,
			this.nodeGeometryBuffer,
			this.nodeColorBuffer,
			this.edgeGeometryBuffer,
			this.edgeColorBuffer,
			this.overlayGeometryBuffer,
			this.overlayColorBuffer
		]) {
			gl.deleteBuffer(buffer);
		}
		gl.deleteVertexArray(this.nodeVao);
		gl.deleteVertexArray(this.edgeVao);
		gl.deleteVertexArray(this.overlayVao);
	}
}
