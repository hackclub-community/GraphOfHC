<script lang="ts">
	import { onMount } from 'svelte';
	import NodeOverlay from '$lib/NodeOverlay.svelte';
	import { Slider } from '$lib/components/ui/slider/index.js';
	import { GraphRenderer } from '$lib/graph/renderer';
	import { startGraphLoad } from '$lib/graph/loader';
	import { normalizeCssColor, resolvePalette } from '$lib/graph/colors';
	import { pickNode } from '$lib/graph/picking';
	import {
		DEFAULT_NODE_COLOR,
		type Camera,
		type GraphLoadHandle,
		type HoveredNode,
		type LoadedGraph,
		type PackedGraph,
		type RenderStats
	} from '$lib/graph/types';

	let loading = $state(true);
	let loadStage = $state('Opening source file');
	let loadError = $state<string | null>(null);

	// Customization options
	let lightMode = $state(false);
	let useYswsColor = $state(false);
	let edgeWeight = $state(0.3);
	let nodeSize = $state(6);
	let disableLod = $state(false);
	let useAlternateFile = $state(false);

	let hoveredNode = $state<HoveredNode | null>(null);
	let closed = $state(true);

	let canvas: HTMLCanvasElement | null = null;

	let renderer: GraphRenderer | null = null;
	let activeGraph: PackedGraph | null = null;
	let activeLoader: LoadedGraph | null = null;
	let activeCancel: (() => void) | null = null;
	let generation = 0;

	let camera: Camera = {
		width: 0,
		height: 0,
		scale: 1,
		offsetX: 0,
		offsetY: 0,
		fitScale: 1
	};
	let minScale = 0.5;
	let maxScale = 12;
	let hasFit = false;

	let raf = 0;
	let isPanning = false;
	let pointerMoved = false;
	let pointerDownX = 0;
	let pointerDownY = 0;
	let lastPanX = 0;
	let lastPanY = 0;
	let lock = false;

	let hoveredIndex = -1;
	let hoverToken = 0;
	let hoverTimer: ReturnType<typeof setTimeout> | null = null;
	const HOVER_DETAIL_DELAY = 800;

	const clamp = (value: number, min: number, max: number): number =>
		Math.min(max, Math.max(min, value));

	function clearHoverTimer() {
		if (hoverTimer !== null) {
			clearTimeout(hoverTimer);
			hoverTimer = null;
		}
	}

	function extractYsws(value: unknown): string | null {
		if (typeof value === 'string') {
			const trimmed = value.trim();
			return trimmed && trimmed !== 'loading...' ? trimmed : null;
		}
		if (value && typeof value === 'object' && !Array.isArray(value)) {
			const names = Object.keys(value as Record<string, unknown>);
			return names.length > 0 ? names.join(', ') : null;
		}
		return null;
	}

	async function fetchProjectDetails(
		projectId: string,
		index: number,
		token: number,
		graph: PackedGraph
	) {
		try {
			const response = await fetch(
				`/api/getProjectData?projectId=${encodeURIComponent(projectId)}`
			);
			if (!response.ok) return;
			const payload = await response.json();
			const project = Array.isArray(payload) ? payload[0] : payload;
			if (!project) return;
			if (token !== hoverToken || hoveredIndex !== index || activeGraph !== graph) return;
			if (!hoveredNode) return;

			const updates: Partial<HoveredNode> = {};
			if (typeof project.description === 'string') updates.description = project.description;
			if (typeof project.codeUrl === 'string') updates.code_url = project.codeUrl;
			else if (typeof project.code_url === 'string') updates.code_url = project.code_url;
			if (typeof project.demoUrl === 'string') updates.demo_url = project.demoUrl;
			else if (typeof project.demo_url === 'string') updates.demo_url = project.demo_url;
			if (typeof project.creator === 'string') updates.creator = project.creator;
			const ysws = extractYsws(project.ysws);
			if (ysws) updates.ysws = ysws;

			hoveredNode = { ...hoveredNode, ...updates };
		} catch {
			// Leave the placeholder metadata in place if the details request fails.
		}
	}

	function applySettings() {
		renderer?.setSettings({
			lightMode,
			useYswsColor,
			nodeSize,
			edgeWeight,
			disableLod
		});
	}

	function draw() {
		raf = 0;
		if (!renderer || !activeGraph) return;
		renderer.render(camera);
	}

	function scheduleDraw() {
		if (!renderer || !activeGraph || raf) return;
		raf = requestAnimationFrame(draw);
	}

	function fitToScreen() {
		if (!activeGraph) return;
		const { minX, maxX, minY, maxY } = activeGraph.bounds;
		const spanX = Math.max(1, maxX - minX);
		const spanY = Math.max(1, maxY - minY);
		const fitScale = Math.min(
			(camera.width * 0.94) / spanX,
			(camera.height * 0.94) / spanY
		);
		if (!Number.isFinite(fitScale) || fitScale <= 0) return;

		camera.fitScale = fitScale;
		camera.scale = fitScale;
		camera.offsetX = camera.width / (2 * fitScale) - (minX + maxX) / 2;
		camera.offsetY = camera.height / (2 * fitScale) - (minY + maxY) / 2;
		minScale = fitScale;
		maxScale = Math.max(12, fitScale * 24);
		hasFit = true;
	}

	function resize() {
		camera.width = Math.max(1, window.innerWidth);
		camera.height = Math.max(1, window.innerHeight);
		if (canvas) {
			const dpr = Math.min(window.devicePixelRatio || 1, 2);
			const pixelWidth = Math.floor(camera.width * dpr);
			const pixelHeight = Math.floor(camera.height * dpr);
			if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
				canvas.width = pixelWidth;
				canvas.height = pixelHeight;
				canvas.style.width = `${camera.width}px`;
				canvas.style.height = `${camera.height}px`;
			}
		}
		if (!hasFit) fitToScreen();
		scheduleDraw();
	}

	async function setHoverIndex(index: number) {
		if (index === hoveredIndex) return;
		hoveredIndex = index;
		const token = ++hoverToken;
		clearHoverTimer();

		if (index < 0) {
			hoveredNode = null;
			renderer?.setHover(-1, []);
			scheduleDraw();
			return;
		}

		const graph = activeGraph;
		const loader = activeLoader;
		if (!graph || !loader || index >= graph.nodeCount) return;

		const neighbors: number[] = [];
		const start = graph.adjStart[index];
		const end = Math.min(graph.adjStart[index + 1], start + 64);
		for (let p = start; p < end; p += 1) neighbors.push(graph.adjNeighbors[p]);
		renderer?.setHover(index, neighbors);
		scheduleDraw();

		let meta;
		try {
			meta = await loader.getNodeMeta(index);
		} catch {
			return;
		}
		if (token !== hoverToken || hoveredIndex !== index || activeGraph !== graph) return;

		const node = meta ?? { id: '' };
		const displayColor = normalizeCssColor(
			useYswsColor ? node.yswsColor : node.color,
			DEFAULT_NODE_COLOR
		);
		hoveredNode = { ...node, index, displayColor };

		if (node.id) {
			hoverTimer = setTimeout(() => {
				hoverTimer = null;
				void fetchProjectDetails(node.id, index, token, graph);
			}, HOVER_DETAIL_DELAY);
		}
	}

	function clearHover() {
		void setHoverIndex(-1);
	}

	function getPickIndex(mx: number, my: number): number {
		if (!activeGraph || !renderer || loading) return -1;
		const stats: RenderStats = renderer.getStats();
		return pickNode(activeGraph, camera, mx, my, nodeSize, stats.nodeBudgetStart);
	}

	function updateHoverAt(mx: number, my: number) {
		if (lock) return;
		const index = getPickIndex(mx, my);
		if (index !== hoveredIndex) void setHoverIndex(index);
	}

	function handleNodeClick(index: number) {
		void setHoverIndex(index);
		lock = !lock;
	}

	async function loadGraphData() {
		const currentGeneration = ++generation;
		clearHover();
		lock = false;

		activeCancel?.();
		activeCancel = null;
		activeLoader?.destroy();
		activeLoader = null;

		loading = true;
		loadError = null;
		loadStage = 'Opening source file';

		const url = useAlternateFile ? '/render-graph-alternate.json' : '/render-graph.bin.gz';
		const handle: GraphLoadHandle = startGraphLoad(url, currentGeneration, (progress) => {
			if (currentGeneration !== generation) return;
			loadStage =
				progress.percent !== undefined
					? `${progress.stage} ${Math.round(progress.percent * 100)}%`
					: progress.stage;
		});
		activeCancel = handle.cancel;

		try {
			const loaded = await handle.promise;
			if (currentGeneration !== generation) {
				loaded.destroy();
				return;
			}
			activeCancel = null;
			activeLoader = loaded;
			activeGraph = loaded.graph;
			hasFit = false;

			const palette = resolvePalette(loaded.graph.palette);
			renderer?.setGraph(loaded.graph, palette);
			applySettings();
			fitToScreen();
			loading = false;
			scheduleDraw();
		} catch (error) {
			if (currentGeneration !== generation) return;
			activeCancel = null;
			if (error instanceof DOMException && error.name === 'AbortError') return;
			loading = false;
			loadError = error instanceof Error ? error.message : String(error);
		}
	}

	function onAlternateChange(event: Event) {
		useAlternateFile = (event.currentTarget as HTMLInputElement).checked;
		void loadGraphData();
	}

	$effect(() => {
		// Track every rendering option.
		lightMode;
		useYswsColor;
		edgeWeight;
		nodeSize;
		disableLod;

		applySettings();

		if (hoveredNode) {
			const candidate = useYswsColor ? hoveredNode.yswsColor : hoveredNode.color;
			const displayColor = normalizeCssColor(candidate, DEFAULT_NODE_COLOR);
			if (displayColor !== hoveredNode.displayColor) {
				hoveredNode = { ...hoveredNode, displayColor };
			}
		}
		scheduleDraw();
	});

	onMount(() => {
		if (!canvas) return;
		const canvasEl = canvas;

		try {
			renderer = new GraphRenderer(canvasEl);
		} catch (error) {
			loading = false;
			loadError = error instanceof Error ? error.message : 'Unable to initialize WebGL2.';
			return;
		}

		applySettings();
		resize();
		void loadGraphData();

		const onWheel = (event: WheelEvent) => {
			event.preventDefault();
			if (!activeGraph) return;
			const zoomIntensity = 0.0018;
			const delta = -event.deltaY;
			const rect = canvasEl.getBoundingClientRect();
			const mx = event.clientX - rect.left;
			const my = event.clientY - rect.top;
			const worldX = mx / camera.scale - camera.offsetX;
			const worldY = my / camera.scale - camera.offsetY;

			const nextScale = clamp(
				camera.scale * Math.exp(delta * zoomIntensity),
				minScale,
				maxScale
			);
			if (nextScale === camera.scale) return;

			camera.offsetX = mx / nextScale - worldX;
			camera.offsetY = my / nextScale - worldY;
			camera.scale = nextScale;
			scheduleDraw();
		};

		const onPointerDown = (event: PointerEvent) => {
			if (event.pointerType === 'mouse' && event.button !== 0) return;
			isPanning = true;
			pointerMoved = false;
			pointerDownX = event.clientX;
			pointerDownY = event.clientY;
			lastPanX = event.clientX;
			lastPanY = event.clientY;
			try {
				canvasEl.setPointerCapture(event.pointerId);
			} catch {}
		};

		const onPointerMove = (event: PointerEvent) => {
			if (isPanning) {
				const dx = (event.clientX - lastPanX) / camera.scale;
				const dy = (event.clientY - lastPanY) / camera.scale;
				camera.offsetX += dx;
				camera.offsetY += dy;
				lastPanX = event.clientX;
				lastPanY = event.clientY;
				if (Math.hypot(event.clientX - pointerDownX, event.clientY - pointerDownY) > 3) {
					pointerMoved = true;
				}
				scheduleDraw();
				return;
			}

			const rect = canvasEl.getBoundingClientRect();
			updateHoverAt(event.clientX - rect.left, event.clientY - rect.top);
		};

		const onPointerUp = (event: PointerEvent) => {
			if (!isPanning) return;
			isPanning = false;
			const rect = canvasEl.getBoundingClientRect();
			const mx = event.clientX - rect.left;
			const my = event.clientY - rect.top;
			if (!pointerMoved) {
				const hit = getPickIndex(mx, my);
				if (hit >= 0) handleNodeClick(hit);
			} else if (!lock) {
				updateHoverAt(mx, my);
			}
			try {
				canvasEl.releasePointerCapture(event.pointerId);
			} catch {}
		};

		const onPointerLeave = () => {
			if (!isPanning && !lock) clearHover();
		};

		canvasEl.addEventListener('wheel', onWheel, { passive: false });
		canvasEl.addEventListener('pointerdown', onPointerDown);
		canvasEl.addEventListener('pointermove', onPointerMove);
		canvasEl.addEventListener('pointerleave', onPointerLeave);
		window.addEventListener('pointerup', onPointerUp);
		window.addEventListener('resize', resize);

		return () => {
			generation += 1;
			hoverToken += 1;
			clearHoverTimer();
			activeCancel?.();
			activeCancel = null;
			activeLoader?.destroy();
			activeLoader = null;
			window.removeEventListener('pointerup', onPointerUp);
			window.removeEventListener('resize', resize);
			canvasEl.removeEventListener('wheel', onWheel);
			canvasEl.removeEventListener('pointerdown', onPointerDown);
			canvasEl.removeEventListener('pointermove', onPointerMove);
			canvasEl.removeEventListener('pointerleave', onPointerLeave);
			if (raf) cancelAnimationFrame(raf);
			raf = 0;
			renderer?.destroy();
			renderer = null;
		};
	});
</script>

<div class="screen {lightMode ? '' : 'dark'}">
	{#if loading}
		<div
			class="absolute flex items-center justify-center h-screen w-screen bg-black text-white p-0 z-500 flex-col gap-4"
		>
			<div class="size-20 border-3 border-gray-600 border-t-white rounded-full loader"></div>
			<span>Loading the constellation..</span>
			<span class="text-sm text-gray-400">{loadStage}</span>
		</div>
	{/if}
	{#if loadError}
		<div
			class="absolute flex items-center justify-center h-screen w-screen bg-black/95 text-white p-6 z-500 flex-col gap-4 text-center"
		>
			<span class="max-w-2xl">{loadError}</span>
			<div class="flex gap-3">
				<button
					class="rounded border border-gray-500 px-4 py-2 text-sm hover:bg-gray-800"
					onclick={() => void loadGraphData()}
				>
					Try again
				</button>
				{#if useAlternateFile}
					<button
						class="rounded border border-gray-500 px-4 py-2 text-sm hover:bg-gray-800"
						onclick={() => {
							useAlternateFile = false;
							void loadGraphData();
						}}
					>
						Use main file
					</button>
				{/if}
			</div>
		</div>
	{/if}
	<canvas
		bind:this={canvas}
		id="myCanvas"
		style="background:{lightMode ? '#ffffff' : '#000000'}; display:block"
	></canvas>
	<div
		class="filter absolute top-4 left-4 {lightMode
			? 'border-black'
			: 'border-gray-600'} rounded-sm z-10 {lightMode
			? 'text-gray-800'
			: 'text-white'} cursor-pointer {lightMode ? 'bg-gray-200' : 'bg-black'}  border"
	>
		<button
			onclick={() => (closed = !closed)}
			class="filter-bar relative h-12 items-center justify-center flex text-xl gap-2
		{lightMode ? 'border-black' : 'border-gray-600'} border-b"
		>
			<i class="fa-solid fa-gear"></i>
			<span class="text-[15px]">Adjust settings</span>
			<div
				aria-label="Toggle description"
				class="text-white absolute right-3 animate {closed ? '' : 'rotate-180'}"
			>
				<i class="fa-solid fa-angle-down text-[15px]"></i>
			</div>
		</button>
		<div
			style="padding:{closed ? '0' : '10px 20px'}"
			class="options none flex-col gap-3 {closed ? 'opacity-0' : 'opacity-100'} {closed
				? 'height-0'
				: 'height-auto'}"
		>
			<div class="opt1 gap-3 {closed ? 'hidden' : 'flex'} items-center">
				<input type="checkbox" name="" id="" bind:checked={useYswsColor} /><span>Color By YSWS</span
				>
			</div>
			<div class="opt2 gap-3 {closed ? 'hidden' : 'flex'} items-center">
				<input type="checkbox" name="" id="" bind:checked={lightMode} /><span>Light Mode</span>
			</div>
			<br class={closed ? 'hidden' : 'flex'} />
			<div class="opt3 {closed ? 'hidden' : 'flex'} flex-col h-10 flex justify-start">
				<div>Node Size:</div>
				<Slider type="single" bind:value={nodeSize} max={20} min={1} step={1} class="w-full" />
			</div>
			<div class="opt3 {closed ? 'hidden' : 'flex'} flex-col h-10 flex justify-start">
				<div>Edge Weight:</div>
				<Slider type="single" bind:value={edgeWeight} max={1} step={0.1} class="w-full" />
			</div>
			<br class={closed ? 'hidden' : 'flex'} />

			<div class="opt2 gap-3 {closed ? 'hidden' : 'flex'} items-center">
				<input type="checkbox" name="" id="" bind:checked={disableLod} /><span>Disable LOD</span>
			</div>
			<div class="opt2 gap-3 {closed ? 'hidden' : 'flex'} items-center">
				<input
					type="checkbox"
					name=""
					id=""
					checked={useAlternateFile}
					onchange={onAlternateChange}
				/><span>Use Alternate File</span>
			</div>
		</div>
	</div>
	<NodeOverlay {hoveredNode} {lightMode} />
	<div class="bottom-5 absolute w-full flex items-center justify-center text-gray-400">
		<div class="controls h-10 items-center gap-2 flex">
			<svg
				class="size-[clamp(20px,2vw,40px)]"
				version="1.1"
				id="Capa_1"
				xmlns="http://www.w3.org/2000/svg"
				xmlns:xlink="http://www.w3.org/1999/xlink"
				x="0px"
				y="0px"
				viewBox="0 0 416.031 416.031"
				style="enable-background:new 0 0 416.031 416.031;"
				xml:space="preserve"
			>
				<path
					d="M221.605,0h-31.913C123.743,0,72.083,53.745,72.083,122.356v171.306c0,68.618,51.66,122.369,117.609,122.369h31.913
	c67.46,0,122.343-54.894,122.343-122.369V122.356C343.948,54.889,289.065,0,221.605,0z M206.781,64.12h2.469c3.859,0,7,3.14,7,7
	v49.833c0,3.86-3.141,7-7,7h-2.469c-3.859,0-7-3.14-7-7V71.12C199.781,67.26,202.922,64.12,206.781,64.12z M327.948,293.662
	c0,58.652-47.705,106.369-106.343,106.369h-31.913c-56.978,0-101.609-46.723-101.609-106.369V122.356
	C88.083,62.718,132.715,16,189.692,16h10.225v33.167c-9.34,2.927-16.136,11.661-16.136,21.954v49.833
	c0,10.292,6.796,19.027,16.136,21.953v41.166c0,4.418,3.582,8,8,8s8-3.582,8-8v-41.108c9.441-2.865,16.333-11.647,16.333-22.011
	V71.12c0-10.364-6.892-19.146-16.333-22.012V16h5.688c58.638,0,106.343,47.711,106.343,106.356V293.662z"
					fill="#99a1af"
				/>
			</svg> <span class="">Use Scrollwheel to Zoom, Drag to Move Around, Click to lock on a project </span>
		</div>
	</div>
</div>

<style>
	.loader {
		animation: spin 1s linear infinite;
	}
	@keyframes spin {
		0% {
			transform: rotate(0deg);
		}
		100% {
			transform: rotate(360deg);
		}
	}
	* {
		padding: 0;
		margin: 0;
	}
	#myCanvas {
		height: 100vh;
		width: 100vw;
		touch-action: none;
		cursor: grab;
	}

	#myCanvas:active {
		cursor: grabbing;
	}
	.filter-bar {
		padding: 10px 20px;
		padding-right: 120px;
	}
	.options {
		padding-left: 20px;
		transition: all 0.3s ease;
	}
	.animate {
		transition: all 0.3s ease;
	}
</style>
