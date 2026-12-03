/** @import { RemoteFunctionResponse } from 'types' */
import { app_dir, base } from '#app/paths';
import { dev_fetch } from '../../fetcher.js';
import { notify_version } from '#app/state/client';
import {
	handle_side_channel_response,
	decode_remote_data,
	create_remote_call_context
} from '../shared.svelte.js';
import { DEV } from 'esm-env';
import { HttpError, HandledHttpError } from '@sveltejs/kit/internal';
import { noop } from '../../../../utils/functions.js';
import { read_sse } from '../../sse.js';

/**
 * @template T
 * @param {string} id
 * @param {string} payload
 * @param {AbortController} [controller]
 * @param {() => void} [on_connect]
 * @returns {AsyncGenerator<T>}
 */
export async function* create_live_iterator(
	id,
	payload,
	controller = new AbortController(),
	on_connect = noop
) {
	const url = `${base}/${app_dir}/remote/${id}${payload ? `?payload=${payload}` : ''}`;

	// One context per live connection: every `result` message on this stream is
	// attributed to the same live call, while a reconnect (a new iterator) gets
	// its own context. Concurrent live queries therefore never share attribution.
	const call_context = create_remote_call_context(url, undefined, {
		kind: 'live',
		remote_id: id,
		payload: payload || undefined
	});

	const response = await (DEV ? dev_fetch : fetch)(url, {
		headers: { accept: 'text/event-stream' },
		signal: controller.signal
	});

	// detect new deployments from the response header
	notify_version(response.headers.get('x-sveltekit-version'));

	if (!response.ok) {
		/** @type {RemoteFunctionResponse | undefined} */
		const result = await response.json().catch(() => undefined);

		throw result?.type === 'error'
			? new HandledHttpError(result.error)
			: new HttpError({ status: response.status, message: response.statusText });
	}

	if (response.headers.get('content-type')?.includes('application/json')) {
		// we can end up here if we e.g. redirect in `handle`
		const result = await response.json();
		await handle_side_channel_response(result);
		throw new HttpError({ status: 500, message: 'Invalid query.live response' });
	}

	if (!response.body) {
		throw new Error('Expected query.live response body to be a ReadableStream');
	}

	const reader = response.body.getReader();

	try {
		on_connect();

		for await (const node of read_sse(reader)) {
			if (node.type === 'result') {
				yield decode_remote_data(node.result, call_context);
				continue;
			}

			await handle_side_channel_response(node);
			throw new HttpError({ status: 500, message: 'Invalid query.live response' });
		}
	} finally {
		try {
			await reader.cancel();
		} catch {
			// already closed
		}
	}
}
