import { NodeApiError, NodeOperationError, sleep as n8nSleep } from 'n8n-workflow';
import type { IDataObject, IExecuteFunctions, IHttpRequestMethods, JsonObject } from 'n8n-workflow';

import { CLIENT_VERSION } from './version';

export const CLIENT_HEADER = `n8n/${CLIENT_VERSION}`;
export const MAX_BATCH = 1000;

export const READ_ONLY_MESSAGE =
	'This Becda API key is read-only. It can Predict, Predict Batch, Status and Feedback, but not Learn, Learn Batch or Rollback. Use a read/write key in the Becda API credential.';

type Ctx = Pick<IExecuteFunctions, 'getCredentials' | 'getNode' | 'helpers'>;

interface ApiResult {
	status: number;
	body: IDataObject;
}

export interface RequestOptions {
	body?: IDataObject;
	headers?: Record<string, string>;
	timeoutMs?: number;
}

function isObject(value: unknown): value is IDataObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Raw call to `/v2/tenants/{tenant}/<path>`. Never throws on an HTTP error status. */
async function call(
	ctx: Ctx,
	method: IHttpRequestMethods,
	path: string,
	options: RequestOptions = {},
): Promise<ApiResult> {
	const credentials = await ctx.getCredentials('becdaApi');
	const base = String(credentials.baseUrl ?? '').replace(/\/+$/, '');
	const tenant = encodeURIComponent(String(credentials.tenantId ?? ''));
	if (!base || !tenant) {
		throw new NodeOperationError(
			ctx.getNode(),
			'The Becda API credential needs a Tenant ID and a Base URL.',
		);
	}
	let response: unknown;
	try {
		response = await ctx.helpers.httpRequestWithAuthentication.call(ctx as IExecuteFunctions, 'becdaApi', {
			method,
			url: `${base}/v2/tenants/${tenant}/${path}`,
			headers: {
				Accept: 'application/json',
				'X-Becda-Client': CLIENT_HEADER,
				...(options.headers ?? {}),
			},
			body: options.body,
			json: true,
			returnFullResponse: true,
			ignoreHttpStatusErrors: true,
			timeout: options.timeoutMs ?? 60000,
		});
	} catch (error) {
		throw new NodeApiError(ctx.getNode(), error as JsonObject, {
			message: `Could not reach the Becda API at ${base}`,
			description: (error as Error).message,
		});
	}
	const full = (isObject(response) ? response : {}) as IDataObject;
	const status = Number(full.statusCode ?? 0);
	let body = full.body;
	if (typeof body === 'string') {
		try {
			body = JSON.parse(body) as IDataObject;
		} catch {
			body = { raw: body };
		}
	}
	return { status, body: isObject(body) ? body : {} };
}

/** Maps a v2 error `{"error":{"code","message"}}` to a NodeApiError. */
export function apiError(ctx: Pick<Ctx, 'getNode'>, status: number, body: IDataObject): NodeApiError {
	const err = isObject(body.error) ? body.error : undefined;
	const code = err && typeof err.code === 'string' ? err.code : undefined;
	const serverMessage = err && typeof err.message === 'string' ? err.message : undefined;
	let message = serverMessage ?? `The Becda API answered with HTTP ${status}.`;
	let description = code ? `Error code: ${code}` : undefined;
	if (status === 403 && code === 'read_only_key') {
		message = READ_ONLY_MESSAGE;
		description = `Error code: read_only_key. Server message: ${serverMessage ?? ''}`.trim();
	}
	return new NodeApiError(ctx.getNode(), body as JsonObject, {
		message,
		description,
		httpCode: String(status),
	});
}

/** Request that returns the body or throws a NodeApiError for any non-2xx status. */
export async function becdaRequest(
	ctx: Ctx,
	method: IHttpRequestMethods,
	path: string,
	options: RequestOptions = {},
): Promise<IDataObject> {
	const { status, body } = await call(ctx, method, path, options);
	if (status < 200 || status >= 300) {
		throw apiError(ctx, status, body);
	}
	return body;
}

export interface WaitOptions {
	pollIntervalSeconds: number;
	timeoutSeconds: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

const defaultSleep = async (ms: number) => await n8nSleep(ms);

/** Polls `/jobs/{id}` until the job is done or failed, or the timeout passes. */
export async function waitForJob(
	ctx: Ctx,
	jobId: string,
	wait: WaitOptions,
): Promise<IDataObject> {
	const sleep = wait.sleep ?? defaultSleep;
	const now = wait.now ?? Date.now;
	const deadline = now() + wait.timeoutSeconds * 1000;
	for (;;) {
		const job = await becdaRequest(ctx, 'GET', `jobs/${encodeURIComponent(jobId)}`);
		if (job.status === 'done') return job;
		if (job.status === 'failed') {
			const err = isObject(job.error) ? job.error : {};
			throw apiError(ctx, 500, { error: err });
		}
		if (now() >= deadline) {
			throw new NodeOperationError(
				ctx.getNode(),
				`The Becda job ${jobId} did not finish within ${wait.timeoutSeconds} seconds. It keeps running on the server.`,
				{ description: 'Raise "Timeout (Seconds)" or turn off "Wait for Completion" and check the job later.' },
			);
		}
		await sleep(Math.max(0, wait.pollIntervalSeconds * 1000));
	}
}

/** Reads a JSON parameter that may arrive as a string or as an already parsed value. */
export function parseJsonParam(
	ctx: Pick<Ctx, 'getNode'>,
	value: unknown,
	name: string,
	itemIndex: number,
	kind: 'object' | 'array',
): IDataObject | IDataObject[] {
	let parsed: unknown = value;
	if (typeof value === 'string') {
		try {
			parsed = JSON.parse(value);
		} catch {
			throw new NodeOperationError(ctx.getNode(), `"${name}" is not valid JSON`, { itemIndex });
		}
	}
	if (kind === 'array' ? !Array.isArray(parsed) : !isObject(parsed)) {
		throw new NodeOperationError(
			ctx.getNode(),
			`"${name}" must be a JSON ${kind === 'array' ? 'array' : 'object'}`,
			{ itemIndex },
		);
	}
	return parsed as IDataObject | IDataObject[];
}

export function chunk<T>(list: T[], size = MAX_BATCH): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
	return out;
}

/** The API wants the date as a number (YYYYMMDD). Digit-only text is converted. */
export function normalizeDate(value: unknown): unknown {
	if (typeof value === 'string' && /^\d{8}$/.test(value.trim())) return Number(value.trim());
	return value;
}
