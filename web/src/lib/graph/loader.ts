import type {
	GraphLoadHandle,
	GraphNodeMeta,
	LoadedGraph,
	LoadProgress,
	WorkerResponse
} from './types';

const META_CACHE_LIMIT = 256;

export function startGraphLoad(
	url: string,
	generation: number,
	onProgress?: (progress: LoadProgress) => void
): GraphLoadHandle {
	const worker = new Worker(new URL('./loader.worker.ts', import.meta.url), { type: 'module' });
	let settled = false;
	let destroyed = false;
	let metaRequestId = 0;

	type PendingMeta = {
		resolve: (meta: GraphNodeMeta | null) => void;
		reject: (reason: Error) => void;
	};
	const pendingMeta = new Map<number, PendingMeta>();
	const metaCache = new Map<number, GraphNodeMeta>();

	let resolveLoad!: (graph: LoadedGraph) => void;
	let rejectLoad!: (reason: Error) => void;

	const rejectPendingMeta = (reason: Error) => {
		for (const pending of pendingMeta.values()) pending.reject(reason);
		pendingMeta.clear();
	};

	const destroy = () => {
		if (destroyed) return;
		destroyed = true;
		rejectPendingMeta(new Error('Graph loader was closed.'));
		worker.terminate();
	};

	const promise = new Promise<LoadedGraph>((resolve, reject) => {
		resolveLoad = resolve;
		rejectLoad = reject;
	});

	worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
		const message = event.data;
		if (message.type === 'progress') {
			onProgress?.({ stage: message.stage, percent: message.percent });
			return;
		}

		if (message.type === 'meta') {
			const pending = pendingMeta.get(message.requestId);
			if (!pending) return;
			pendingMeta.delete(message.requestId);
			pending.resolve(message.meta);
			return;
		}

		if (message.type === 'error') {
			if (settled) return;
			settled = true;
			destroy();
			rejectLoad(new Error(message.message));
			return;
		}

		if (message.type === 'loaded') {
			if (settled) return;
			settled = true;
			const graph = { ...message.graph, generation };

			const loaded: LoadedGraph = {
				graph,
				getNodeMeta(index: number): Promise<GraphNodeMeta | null> {
					if (destroyed) return Promise.resolve(null);
					const cached = metaCache.get(index);
					if (cached) return Promise.resolve(cached);

					return new Promise((resolve, reject) => {
						const requestId = ++metaRequestId;
						pendingMeta.set(requestId, {
							resolve: (meta) => {
								if (meta) {
									metaCache.set(index, meta);
									if (metaCache.size > META_CACHE_LIMIT) {
										const oldest = metaCache.keys().next().value;
										if (oldest !== undefined) metaCache.delete(oldest);
									}
								}
								resolve(meta);
							},
							reject
						});
						worker.postMessage({ type: 'meta', requestId, index });
					});
				},
				destroy
			};

			resolveLoad(loaded);
		}
	};

	worker.onerror = (event) => {
		const message = event.message || 'Graph loader worker failed.';
		if (settled) {
			rejectPendingMeta(new Error(message));
			destroy();
			return;
		}
		settled = true;
		destroy();
		rejectLoad(new Error(message));
	};

	onProgress?.({ stage: 'Opening source file' });
	worker.postMessage({ type: 'load', url });

	return {
		promise,
		cancel() {
			if (settled) {
				destroy();
				return;
			}
			settled = true;
			destroy();
			rejectLoad(new DOMException('Graph load cancelled.', 'AbortError'));
		}
	};
}
