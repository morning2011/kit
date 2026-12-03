/** @type {import('@sveltejs/kit').Load} */
export async function load({ fetch }) {
	// identical headers and (for the mutations that have one) bodies, so the
	// requests can only be told apart by their method
	const headers = { 'x-collision': 'yes' };
	const body = 'a=1';

	const get = await fetch('/load/serialization-method/data.json', { headers });
	const post = await fetch('/load/serialization-method/data.json', {
		method: 'POST',
		headers,
		body
	});
	const put = await fetch('/load/serialization-method/data.json', {
		method: 'PUT',
		headers,
		body
	});
	const del = await fetch('/load/serialization-method/data.json', {
		method: 'DELETE',
		headers
	});

	return {
		get: await get.text(),
		post: await post.text(),
		put: await put.text(),
		del: await del.text()
	};
}
