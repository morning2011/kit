import { describe, expect, test, vi, beforeEach } from 'vitest';

// Mock `client.js` — the real module pulls in the SvelteKit router/hydration
// machinery and resolves `$app/paths` to a server-side virtual module that only
// exists during a real SvelteKit build. We only need stubs for the names that
// `shared.svelte.js` imports.
vi.mock(new URL('../client.js', import.meta.url).pathname, () => ({
	app: { decoders: {} },
	query_map: new Map(),
	query_responses: {},
	live_query_map: new Map(),
	_goto: () => {}
}));

// Mock `#app/state/client` — imports `navigating` and `page` which are reactive
// Svelte state only available in a full SvelteKit runtime.
vi.mock('#app/state/client', () => ({
	navigating: { current: null },
	page: { url: new URL('http://localhost/') },
	updated: { current: false, check: () => Promise.resolve(false) },
	notify_version: () => {}
}));

const {
	fail_unhandled_refreshes,
	remote_request,
	categorize_updates,
	apply_remote_data,
	QUERY_OVERRIDE_KEY
} = await import('./shared.svelte.js');
const { HttpError, HandledHttpError } = await import('@sveltejs/kit/internal');
const { query_map, live_query_map, query_responses } = await import('../client.js');
const devalue = await import('devalue');
const { command } = await import('./command.svelte.js');

test('command update warnings retain the original promise and deferred argument failures', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const fetch = vi.fn(() =>
		mock_response({
			json: () => Promise.resolve({ type: 'result', data: devalue.stringify({ _: 42 }) })
		})
	);
	vi.stubGlobal('fetch', fetch);
	try {
		const mutate = command('hash/mutate');
		const promise = mutate(undefined);
		expect(promise.updates()).toBe(promise);
		expect(promise.updates()).toBe(promise);
		await expect(promise).resolves.toBe(42);
		expect(warn).toHaveBeenCalledOnce();
		expect(warn).toContainKitDiagnostic('remote_updates_repeated', {
			contains: ['command invocation']
		});
		expect(mutate.pending).toBe(0);
		const invalid = mutate(undefined);
		expect(invalid.updates(/** @type {any} */ (null))).toBe(invalid);
		await expect(invalid).rejects.toThrowKitError('remote_updates_invalid_argument');
		expect(fetch).toHaveBeenCalledOnce();
		expect(mutate.pending).toBe(0);
	} finally {
		warn.mockRestore();
		vi.unstubAllGlobals();
	}
});

test('command redirects reject with client guidance', async () => {
	vi.stubGlobal('fetch', () =>
		mock_response({
			json: () =>
				Promise.resolve({ type: 'result', data: devalue.stringify({ redirect: '/next' }) })
		})
	);
	try {
		const mutate = command('hash/mutate');
		await expect(mutate(undefined)).rejects.toThrowKitError('remote_command_redirect');
		expect(mutate.pending).toBe(0);
	} finally {
		vi.unstubAllGlobals();
	}
});

test('invalid update arguments throw without changing their value', () => {
	for (const value of [null, undefined, 1, 'query', {}]) {
		expect(() => categorize_updates([/** @type {any} */ (value)])).toThrowKitError(
			'remote_updates_invalid_argument'
		);
	}
	const release = () => {};
	Object.defineProperty(release, QUERY_OVERRIDE_KEY, { value: 'hash/query/' });
	expect(() => categorize_updates([release, release])).toThrowKitError(
		'remote_updates_duplicate_override'
	);
});

/**
 * Build a mock fetch Response. `remote_request` reads `response.headers` before
 * anything else, so every mock needs a `headers` object.
 * @param {Partial<Response> & { json?: () => Promise<any> }} props
 */
function mock_response(props) {
	return Promise.resolve({
		headers: new Headers(),
		ok: true,
		status: 200,
		statusText: 'OK',
		json: () => Promise.resolve({}),
		...props
	});
}

describe('remote_request transport error handling', () => {
	beforeEach(() => {
		vi.unstubAllGlobals();
		query_map.clear();
		live_query_map.clear();
	});

	test('non-OK response with JSON error body preserves status and error body', async () => {
		vi.stubGlobal('fetch', () =>
			mock_response({
				ok: false,
				status: 401,
				statusText: 'Unauthorized',
				json: () =>
					Promise.resolve({
						type: 'error',
						status: 401,
						error: { status: 401, message: 'unauthorized' }
					})
			})
		);

		await expect(remote_request('/x')).rejects.toSatisfy((e) => {
			return (
				e instanceof HandledHttpError && e.status === 401 && e.body?.message === 'unauthorized'
			);
		});
	});

	test('non-OK response with non-JSON body falls back to response.status and statusText', async () => {
		vi.stubGlobal('fetch', () =>
			mock_response({
				ok: false,
				status: 503,
				statusText: 'Service Unavailable',
				json: () => Promise.reject(new SyntaxError('Unexpected token'))
			})
		);

		await expect(remote_request('/x')).rejects.toSatisfy((e) => {
			return e instanceof HttpError && !(e instanceof HandledHttpError) && e.status === 503;
		});
	});

	test('OK response with valid result payload does not throw an HttpError with status 500', async () => {
		// Build a minimal valid RemoteFunctionResponse with type 'result' and no data.
		const body = JSON.stringify({ type: 'result', data: null });

		vi.stubGlobal('fetch', () =>
			mock_response({
				json: () => Promise.resolve(JSON.parse(body))
			})
		);

		// Should resolve without throwing.
		await expect(remote_request('/x')).resolves.toBeDefined();
	});

	test('fails requested updates missing from the response', async () => {
		const fail = vi.fn();
		query_map.set('hash/query', /** @type {any} */ (new Map([['[-1]', { resource: { fail } }]])));
		vi.stubGlobal('fetch', () =>
			mock_response({
				json: () => Promise.resolve({ type: 'result', data: devalue.stringify({}) })
			})
		);

		await remote_request('/x', undefined, new Set(['hash/query/[-1]']));
		fail_unhandled_refreshes(new Set(['hash/query/[-1]']));

		expect(fail).toHaveBeenCalledWith(
			expect.objectContaining({
				status: 400,
				body: expect.objectContaining({
					message: 'Requested update was not handled by the remote function'
				})
			})
		);
	});

	test('does not fail missing updates before the caller commits reconciliation', async () => {
		const fail = vi.fn();
		query_map.set('hash/query', /** @type {any} */ (new Map([['[-1]', { resource: { fail } }]])));
		vi.stubGlobal('fetch', () =>
			mock_response({
				json: () =>
					Promise.resolve({
						type: 'result',
						data: devalue.stringify({ _: { issues: [{ message: 'invalid' }] } })
					})
			})
		);

		await remote_request('/x', undefined, new Set(['hash/query/[-1]']));

		expect(fail).not.toHaveBeenCalled();
	});

	test('does not fail requested updates returned in the response', async () => {
		const resource = { fail: vi.fn(), set: vi.fn() };
		query_map.set('hash/query', /** @type {any} */ (new Map([['[-1]', { resource }]])));
		vi.stubGlobal('fetch', () =>
			mock_response({
				json: () =>
					Promise.resolve({
						type: 'result',
						data: devalue.stringify({ q: { 'hash/query/[-1]': { v: 42 } } })
					})
			})
		);

		const refreshes = new Set(['hash/query/[-1]']);
		await remote_request('/x', undefined, refreshes);
		fail_unhandled_refreshes(refreshes);

		expect(resource.set).toHaveBeenCalledWith(42);
		expect(resource.fail).not.toHaveBeenCalled();
	});

	test('does not fail explicitly ignored requested updates', async () => {
		const fail = vi.fn();
		query_map.set('hash/query', /** @type {any} */ (new Map([['[-1]', { resource: { fail } }]])));
		vi.stubGlobal('fetch', () =>
			mock_response({
				json: () =>
					Promise.resolve({
						type: 'result',
						data: devalue.stringify({ i: ['hash/query/[-1]'] })
					})
			})
		);

		const refreshes = new Set(['hash/query/[-1]']);
		await remote_request('/x', undefined, refreshes);
		fail_unhandled_refreshes(refreshes);

		expect(fail).not.toHaveBeenCalled();
	});
});

describe('apply_remote_data shared reconciliation', () => {
	beforeEach(() => {
		query_map.clear();
		live_query_map.clear();
		for (const key of Object.keys(query_responses)) delete query_responses[key];
	});

	test('seeds form output nodes (the non-enhanced path) into query_responses untouched', () => {
		const output = { v: { input: { name: 'a' }, issues: [], result: 'ok' } };

		apply_remote_data({ f: { 'hash/form': output } });

		expect(query_responses['hash/form']).toBe(output);
	});

	test('seeds runtime value nodes into query_responses when no resource exists', () => {
		const query_node = { v: 1 };
		const live_node = { v: 2 };

		apply_remote_data({
			q: { 'hash/query/[-1]': query_node },
			l: { 'hash/live/[-1]': live_node }
		});

		expect(query_responses['hash/query/[-1]']).toBe(query_node);
		expect(query_responses['hash/live/[-1]']).toBe(live_node);
	});

	test('drops runtime error nodes when no live resource exists', () => {
		const error_body = { status: 500, message: 'boom' };

		apply_remote_data({
			q: { 'hash/query/[-1]': { e: error_body } },
			l: { 'hash/live/[-1]': { e: error_body } }
		});

		expect(Object.hasOwn(query_responses, 'hash/query/[-1]')).toBe(false);
		expect(Object.hasOwn(query_responses, 'hash/live/[-1]')).toBe(false);
	});

	test('durable hydration keeps error nodes so resources hydrate into a failed state', () => {
		const query_error = { e: { status: 500, message: 'query' } };
		const live_error = { e: { status: 502, message: 'live' } };
		const value_node = { v: 'ok' };

		apply_remote_data(
			{
				q: { 'hash/query/[-1]': query_error },
				l: { 'hash/live/[-1]': live_error },
				f: { 'hash/form': value_node }
			},
			null,
			true
		);

		expect(query_responses['hash/query/[-1]']).toBe(query_error);
		expect(query_responses['hash/live/[-1]']).toBe(live_error);
		expect(query_responses['hash/form']).toBe(value_node);
	});

	test('durable mode does not reconnect live queries before resources exist', () => {
		// maps are empty here, simulating the pre-mount hydration window
		expect(() =>
			apply_remote_data({ l: { 'hash/live/[-1]': { v: 1 } } }, null, true)
		).not.toThrow();
		expect(query_responses['hash/live/[-1]']).toEqual({ v: 1 });
	});

	test('pushes values/errors into existing resources and reconnects successful live queries', () => {
		const set = vi.fn();
		const fail = vi.fn();
		const reconnect = vi.fn();
		query_map.set(
			'hash/query',
			/** @type {any} */ (new Map([['[-1]', { resource: { set, fail } }]]))
		);
		live_query_map.set(
			'hash/live',
			/** @type {any} */ (new Map([['[-1]', { resource: { set, fail, reconnect } }]]))
		);

		apply_remote_data({
			q: { 'hash/query/[-1]': { v: 42 } },
			l: { 'hash/live/[-1]': { v: 99 } }
		});

		expect(set).toHaveBeenCalledWith(42);
		expect(set).toHaveBeenCalledWith(99);
		expect(reconnect).toHaveBeenCalledOnce();
		expect(fail).not.toHaveBeenCalled();
	});

	test('fails existing resources on error nodes without reconnecting live queries', () => {
		const set = vi.fn();
		const fail = vi.fn();
		const reconnect = vi.fn();
		live_query_map.set(
			'hash/live',
			/** @type {any} */ (new Map([['[-1]', { resource: { set, fail, reconnect } }]]))
		);
		const error_body = { status: 500, message: 'boom' };

		apply_remote_data({ l: { 'hash/live/[-1]': { e: error_body } } });

		expect(fail).toHaveBeenCalledWith(expect.any(HandledHttpError));
		expect(fail.mock.calls[0][0].body).toEqual(error_body);
		expect(reconnect).not.toHaveBeenCalled();
		expect(set).not.toHaveBeenCalled();
	});

	test('deletes handled and explicitly ignored keys from the refreshes set', () => {
		const refreshes = new Set(['hash/query/[-1]', 'hash/live/[-1]', 'hash/ignored/[-1]']);
		query_map.set(
			'hash/query',
			/** @type {any} */ (new Map([['[-1]', { resource: { set: vi.fn(), fail: vi.fn() } }]]))
		);
		live_query_map.set(
			'hash/live',
			/** @type {any} */ (
				new Map([['[-1]', { resource: { set: vi.fn(), fail: vi.fn(), reconnect: vi.fn() } }]])
			)
		);

		apply_remote_data(
			{
				q: { 'hash/query/[-1]': { v: 1 } },
				l: { 'hash/live/[-1]': { v: 2 } },
				i: ['hash/ignored/[-1]']
			},
			refreshes
		);

		expect(refreshes.size).toBe(0);
	});

	test('works without a refreshes set (refreshes/ignored keys are optional)', () => {
		expect(() => apply_remote_data({ f: { 'hash/form': { v: {} } }, i: ['x'] })).not.toThrow();
		expect(query_responses['hash/form']).toEqual({ v: {} });
	});
});
