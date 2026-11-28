'use strict';
// Unit tests with a fake HTTP layer. Run after `npm run build` (npm test does both).
const test = require('node:test');
const assert = require('node:assert/strict');

const { Becda } = require('../dist/nodes/Becda/Becda.node.js');
const { BecdaApi } = require('../dist/credentials/BecdaApi.credentials.js');
const { CLIENT_VERSION } = require('../dist/nodes/Becda/version.js');
const pkg = require('../package.json');

const NODE = { name: 'Becda', type: 'n8n-nodes-becda.becda', typeVersion: 1, parameters: {} };

/**
 * Builds a fake IExecuteFunctions. `responder(req)` returns {statusCode, body} for each HTTP call.
 * `calls` collects every request the node made.
 */
function fake({ params, items = [{ json: {} }], responder, credentials, continueOnFail = false }) {
	const calls = [];
	const creds = credentials ?? { apiKey: 'k-secret', tenantId: 'acme', baseUrl: 'http://becda.test/' };
	const ctx = {
		getInputData: () => items,
		getNode: () => NODE,
		continueOnFail: () => continueOnFail,
		getCredentials: async () => creds,
		getNodeParameter: (name, i, fallback) => {
			const v = params[name];
			if (typeof v === 'function') return v(i);
			if (Array.isArray(v) && params.__perItem === name) return v[i];
			return v === undefined ? fallback : v;
		},
		helpers: {
			httpRequestWithAuthentication: async (credName, opts) => {
				assert.equal(credName, 'becdaApi');
				calls.push(opts);
				return await responder(opts, calls.length);
			},
		},
	};
	return { ctx, calls };
}

const run = async (setup) => {
	const { ctx, calls } = fake(setup);
	const result = await new Becda().execute.call(ctx);
	return { out: result[0], calls };
};
const ok = (body, statusCode = 200) => ({ statusCode, body });

test('package metadata follows n8n verification rules', () => {
	assert.equal(pkg.license, 'MIT');
	assert.ok(pkg.keywords.includes('n8n-community-node-package'));
	assert.equal(pkg.dependencies, undefined);
	assert.equal(CLIENT_VERSION, pkg.version);
	assert.deepEqual(pkg.n8n.nodes, ['dist/nodes/Becda/Becda.node.js']);
	assert.deepEqual(pkg.n8n.credentials, ['dist/credentials/BecdaApi.credentials.js']);
});

test('credential: api key, tenant id, base url default, bearer header', () => {
	const c = new BecdaApi();
	const byName = Object.fromEntries(c.properties.map((p) => [p.name, p]));
	assert.deepEqual(Object.keys(byName), ['apiKey', 'tenantId', 'baseUrl']);
	assert.equal(byName.baseUrl.default, 'https://api.becda.com');
	assert.equal(byName.apiKey.typeOptions.password, true);
	assert.match(c.authenticate.properties.headers.Authorization, /Bearer \{\{\$credentials\.apiKey\}\}/);
	assert.match(c.test.request.url, /whoami/);
});

test('node lists the seven operations and has no tenant parameter', () => {
	const props = new Becda().description.properties;
	const ops = props.filter((p) => p.name === 'operation').flatMap((p) => p.options.map((o) => o.value));
	assert.deepEqual(ops.sort(), ['feedback', 'learn', 'learnBatch', 'predict', 'predictBatch', 'rollback', 'status']);
	assert.equal(props.some((p) => /tenant/i.test(p.name)), false);
});

test('predict: URL, tenant from credential, headers, body with item_id', async () => {
	const { out, calls } = await run({
		params: { operation: 'predict', fields: '{"supplier":"T1","unit":"pcs"}', text: 'paper', itemId: 'inv-1:1' },
		responder: () => ok({ code: '770', confidence: 0.9, route: 'confident' }),
	});
	assert.equal(calls.length, 1);
	assert.equal(calls[0].method, 'POST');
	assert.equal(calls[0].url, 'http://becda.test/v2/tenants/acme/predict');
	assert.equal(calls[0].headers['X-Becda-Client'], `n8n/${pkg.version}`);
	assert.deepEqual(calls[0].body, { fields: { supplier: 'T1', unit: 'pcs' }, text: 'paper', item_id: 'inv-1:1' });
	assert.equal(out[0].json.code, '770');
});

test('predict: empty text and item id are not sent; fields can be an object', async () => {
	const { calls } = await run({
		params: { operation: 'predict', fields: { a: 1 }, text: '', itemId: '' },
		responder: () => ok({ code: null }),
	});
	assert.deepEqual(calls[0].body, { fields: { a: 1 } });
});

test('predict: one request per input item, pairedItem set', async () => {
	const { out, calls } = await run({
		items: [{ json: {} }, { json: {} }],
		params: { operation: 'predict', fields: (i) => ({ n: i }), text: '', itemId: '' },
		responder: () => ok({ code: 'x' }),
	});
	assert.equal(calls.length, 2);
	assert.deepEqual(calls.map((c) => c.body.fields.n), [0, 1]);
	assert.deepEqual(out.map((o) => o.pairedItem.item), [0, 1]);
});

test('predict: invalid fields JSON gives a clear error', async () => {
	await assert.rejects(
		run({ params: { operation: 'predict', fields: '{oops', text: '', itemId: '' }, responder: () => ok({}) }),
		/"Fields" is not valid JSON/,
	);
});

test('learn: body has fields, code, date, item_id', async () => {
	const { out, calls } = await run({
		params: { operation: 'learn', fields: '{"supplier":"T1"}', code: 770, date: '20261128', text: '', itemId: 'inv-1:1' },
		responder: () => ok({ status: 'learned', observations: 5 }),
	});
	assert.equal(calls[0].url, 'http://becda.test/v2/tenants/acme/learn');
	assert.deepEqual(calls[0].body, { fields: { supplier: 'T1' }, code: '770', date: 20261128, item_id: 'inv-1:1' });
	assert.equal(out[0].json.observations, 5);
});

test('predict batch from input items', async () => {
	const items = [{ json: { fields: { a: 1 } } }, { json: { fields: { a: 2 }, item_id: 'z' } }];
	const { out, calls } = await run({
		items,
		params: { operation: 'predictBatch', recordsFrom: 'items' },
		responder: (req) =>
			ok({ processed: 2, succeeded: 1, results: [{ code: '1' }, { index: 1, error: { code: 'invalid_record', message: 'bad' } }] }),
	});
	assert.equal(calls[0].url, 'http://becda.test/v2/tenants/acme/predict-batch');
	assert.deepEqual(calls[0].body.records, [items[0].json, items[1].json]);
	assert.equal(out.length, 2);
	assert.equal(out[1].json.error.code, 'invalid_record');
	assert.deepEqual(out[1].pairedItem, { item: 1 });
});

test('learn batch from JSON array splits into chunks of 1000', async () => {
	const records = Array.from({ length: 2500 }, (_, i) => ({ fields: { a: i }, code: '1', date: 20260101 }));
	const { out, calls } = await run({
		params: { operation: 'learnBatch', recordsFrom: 'json', records: JSON.stringify(records) },
		responder: (req) => {
			const n = req.body.records.length;
			return ok({ processed: n, succeeded: n, results: req.body.records.map(() => ({ status: 'learned', observations: 1 })) });
		},
	});
	assert.deepEqual(calls.map((c) => c.body.records.length), [1000, 1000, 500]);
	assert.ok(calls.every((c) => c.url.endsWith('/learn-batch')));
	assert.equal(out.length, 2500);
});

test('batch: error index is global across chunks', async () => {
	const items = Array.from({ length: 1001 }, () => ({ json: { fields: {} } }));
	const { out } = await run({
		items,
		params: { operation: 'predictBatch', recordsFrom: 'items' },
		responder: (req) =>
			ok({
				processed: req.body.records.length,
				succeeded: 0,
				results: req.body.records.map((_, i) => ({ index: i, error: { code: 'invalid_record', message: 'x' } })),
			}),
	});
	assert.equal(out[1000].json.index, 1000);
});

test('status: GET status', async () => {
	const { out, calls } = await run({
		params: { operation: 'status' },
		responder: () => ok({ tenant_id: 'acme', observations: 3 }),
	});
	assert.equal(calls[0].method, 'GET');
	assert.equal(calls[0].url, 'http://becda.test/v2/tenants/acme/status');
	assert.equal(out[0].json.observations, 3);
});

test('feedback: type, text, item_id', async () => {
	const { out, calls } = await run({
		params: { operation: 'feedback', feedbackType: 'accuracy', feedbackText: 'wrong code', itemId: 'inv-1:1' },
		responder: () => ok({ id: 'f1', status: 'new' }, 201),
	});
	assert.equal(calls[0].url, 'http://becda.test/v2/tenants/acme/feedback');
	assert.deepEqual(calls[0].body, { type: 'accuracy', text: 'wrong code', item_id: 'inv-1:1' });
	assert.equal(out[0].json.status, 'new');
});

const rollbackParams = (extra = {}) => ({
	operation: 'rollback',
	fields: '{"supplier":"T1"}',
	code: '770',
	date: '20261128',
	text: '',
	waitForCompletion: true,
	pollIntervalSeconds: 0,
	timeoutSeconds: 30,
	idempotencyKey: '',
	...extra,
});

test('rollback waits for the job: 202, queued, running, done', async () => {
	const states = ['queued', 'running', 'done'];
	const { out, calls } = await run({
		params: rollbackParams({ idempotencyKey: 'abc' }),
		responder: (req, n) => {
			if (n === 1) return ok({ job_id: 'j1', status: 'accepted', status_url: '/v2/tenants/acme/jobs/j1' }, 202);
			const status = states[n - 2];
			return ok({ job_id: 'j1', type: 'rollback', status, ...(status === 'done' ? { result: { status: 'rolled_back', observations: 4 } } : {}) });
		},
	});
	assert.equal(calls.length, 4);
	assert.equal(calls[0].url, 'http://becda.test/v2/tenants/acme/rollback');
	assert.equal(calls[0].headers['Idempotency-Key'], 'abc');
	assert.equal(calls[1].url, 'http://becda.test/v2/tenants/acme/jobs/j1');
	assert.equal(calls[1].method, 'GET');
	assert.deepEqual(out[0].json, { job_id: 'j1', type: 'rollback', job_status: 'done', status: 'rolled_back', observations: 4 });
});

test('rollback without waiting returns the accepted job', async () => {
	const { out, calls } = await run({
		params: rollbackParams({ waitForCompletion: false }),
		responder: () => ok({ job_id: 'j9', status: 'accepted', status_url: '/x' }, 202),
	});
	assert.equal(calls.length, 1);
	assert.equal(out[0].json.job_id, 'j9');
	assert.equal(calls[0].headers['Idempotency-Key'], undefined);
});

test('rollback job failure becomes a node error with the server message', async () => {
	await assert.rejects(
		run({
			params: rollbackParams(),
			responder: (req, n) =>
				n === 1
					? ok({ job_id: 'j2', status: 'accepted' }, 202)
					: ok({ job_id: 'j2', status: 'failed', error: { code: 'invalid_request', message: 'Invalid request: no matching learned record to roll back' } }),
		}),
		/no matching learned record to roll back/,
	);
});

test('rollback timeout names the job', async () => {
	await assert.rejects(
		run({
			params: rollbackParams({ timeoutSeconds: 0 }),
			responder: (req, n) => (n === 1 ? ok({ job_id: 'j3', status: 'accepted' }, 202) : ok({ job_id: 'j3', status: 'running' })),
		}),
		/job j3 did not finish within 0 seconds/,
	);
});

test('error mapping: v2 error body becomes NodeApiError with server message and code', async () => {
	await assert.rejects(
		run({
			params: { operation: 'status' },
			responder: () => ok({ error: { code: 'quota_exceeded', message: 'Decision quota is used up. Contact sales@becda.com.' } }, 429),
		}),
		(err) => {
			assert.equal(err.name, 'NodeApiError');
			assert.equal(err.message, 'Decision quota is used up. Contact sales@becda.com.');
			assert.match(err.description, /quota_exceeded/);
			assert.equal(String(err.httpCode), '429');
			return true;
		},
	);
});

test('error mapping: read-only key 403 on learn is explained clearly', async () => {
	await assert.rejects(
		run({
			params: { operation: 'learn', fields: '{}', code: '1', date: '20260101', text: '', itemId: '' },
			responder: () => ok({ error: { code: 'read_only_key', message: 'This is a read-only key.' } }, 403),
		}),
		(err) => {
			assert.equal(err.name, 'NodeApiError');
			assert.match(err.message, /read-only/);
			assert.match(err.message, /read\/write key/);
			assert.match(err.description, /read_only_key/);
			assert.equal(String(err.httpCode), '403');
			return true;
		},
	);
});

test('error mapping: non-JSON error still gives a status message', async () => {
	await assert.rejects(run({ params: { operation: 'status' }, responder: () => ({ statusCode: 502, body: '<html>bad gateway</html>' }) }), /HTTP 502/);
});

test('error mapping: connection failure is a NodeApiError', async () => {
	await assert.rejects(
		run({ params: { operation: 'status' }, responder: () => { throw new Error('connect ECONNREFUSED'); } }),
		/Could not reach the Becda API at http:\/\/becda\.test/,
	);
});

test('continue on fail returns the error as an item', async () => {
	const { out } = await run({
		continueOnFail: true,
		params: { operation: 'status' },
		responder: () => ok({ error: { code: 'unauthorized', message: 'A valid Bearer API key is required.' } }, 401),
	});
	assert.equal(out[0].json.error, 'A valid Bearer API key is required.');
});

test('base url trailing slashes are trimmed and tenant id is URL-encoded', async () => {
	const { calls } = await run({
		credentials: { apiKey: 'k', tenantId: 'a b/c', baseUrl: 'https://api.example.com///' },
		params: { operation: 'status' },
		responder: () => ok({}),
	});
	assert.equal(calls[0].url, 'https://api.example.com/v2/tenants/a%20b%2Fc/status');
});

test('learn batch converts digit-only text dates to numbers', async () => {
	const { calls } = await run({
		items: [{ json: { fields: { a: 1 }, code: '1', date: '20260105' } }],
		params: { operation: 'learnBatch', recordsFrom: 'items' },
		responder: () => ok({ processed: 1, succeeded: 1, results: [{ status: 'learned', observations: 1 }] }),
	});
	assert.equal(calls[0].body.records[0].date, 20260105);
});
