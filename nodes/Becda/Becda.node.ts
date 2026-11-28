import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';
import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeProperties,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';

import { becdaRequest, chunk, normalizeDate, parseJsonParam, waitForJob } from './GenericFunctions';

const only = (operations: string[]) => ({ show: { operation: operations } });

const fieldsProperty = (operations: string[]): INodeProperties => ({
	displayName: 'Fields',
	name: 'fields',
	type: 'json',
	default: '{}',
	required: true,
	displayOptions: only(operations),
	description:
		'Structured fields of the record, for example {"supplier": "T12", "unit": "pcs"}. Use the same field names and value formats for learning and predicting.',
});

const textProperty = (operations: string[]): INodeProperties => ({
	displayName: 'Text',
	name: 'text',
	type: 'string',
	default: '',
	displayOptions: only(operations),
	description: 'Optional short item text. Do not put personal data here.',
});

const itemIdProperty = (operations: string[], description: string): INodeProperties => ({
	displayName: 'Item ID',
	name: 'itemId',
	type: 'string',
	default: '',
	displayOptions: only(operations),
	description,
});

const ITEM_ID_LINK =
	'Optional stable ID of the item, for example invoice-uuid:line. Send the same ID to Predict and Learn so Becda can count accepted suggestions.';

const batchSource = (operations: string[], required: string): INodeProperties[] => [
	{
		displayName: 'Records From',
		name: 'recordsFrom',
		type: 'options',
		displayOptions: only(operations),
		options: [
			{
				name: 'Input Items',
				value: 'items',
				description: `Each input item is one record. ${required}.`,
			},
			{ name: 'JSON Array', value: 'json', description: 'Type or map one JSON array of records' },
		],
		default: 'items',
	},
	{
		displayName: 'Records',
		name: 'records',
		type: 'json',
		default: '[]',
		required: true,
		displayOptions: { show: { operation: operations, recordsFrom: ['json'] } },
		description: `JSON array of records. ${required}.`,
	},
];

export class Becda implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Becda',
		name: 'becda',
		icon: { light: 'file:becda.svg', dark: 'file:becda.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"]}}',
		description: 'Predict and learn accounting codes with the Becda decision API',
		defaults: { name: 'Becda' },
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'becdaApi', required: true }],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				default: 'record',
				options: [
					{ name: 'Feedback', value: 'feedback' },
					{ name: 'Record', value: 'record' },
					{ name: 'Tenant', value: 'tenant' },
				],
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['feedback'] } },
				default: 'feedback',
				options: [
					{
						name: 'Send',
						value: 'feedback',
						description: 'Send a bug report, feature request or accuracy note',
						action: 'Send feedback',
					},
				],
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['tenant'] } },
				default: 'status',
				options: [
					{
						name: 'Get Status',
						value: 'status',
						description: 'Get the status of the tenant',
						action: 'Get tenant status',
					},
				],
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['record'] } },
				default: 'predict',
				options: [
					{
						name: 'Learn',
						value: 'learn',
						description: 'Teach a code that a person approved',
						action: 'Learn a record',
					},
					{
						name: 'Learn Batch',
						value: 'learnBatch',
						description: 'Teach up to 1000 past records per request',
						action: 'Learn many records',
					},
					{
						name: 'Predict',
						value: 'predict',
						description: 'Suggest a code for one record',
						action: 'Predict a code',
					},
					{
						name: 'Predict Batch',
						value: 'predictBatch',
						description: 'Suggest codes for up to 1000 records per request',
						action: 'Predict codes for many records',
					},
					{
						name: 'Rollback',
						value: 'rollback',
						description: 'Undo one wrongly taught record',
						action: 'Roll back a learned record',
					},
				],
			},

			// predict
			fieldsProperty(['predict']),
			textProperty(['predict']),
			itemIdProperty(['predict'], ITEM_ID_LINK),

			// learn and rollback
			fieldsProperty(['learn', 'rollback']),
			{
				displayName: 'Code',
				name: 'code',
				type: 'string',
				default: '',
				required: true,
				displayOptions: only(['learn', 'rollback']),
				description: 'The code a person approved, for example the account code 770',
			},
			{
				displayName: 'Date',
				name: 'date',
				type: 'string',
				default: '={{ $now.toFormat("yyyyLLdd") }}',
				required: true,
				displayOptions: only(['learn', 'rollback']),
				description: 'Record date as YYYYMMDD',
			},
			textProperty(['learn', 'rollback']),
			itemIdProperty(['learn'], ITEM_ID_LINK),

			// batches
			...batchSource(['predictBatch'], 'Each record needs "fields" and may have "text" and "item_id"'),
			...batchSource(
				['learnBatch'],
				'Each record needs "fields", "code" and "date" and may have "text" and "item_id"',
			),

			// feedback
			{
				displayName: 'Type',
				name: 'feedbackType',
				type: 'options',
				displayOptions: only(['feedback']),
				options: [
					{ name: 'Accuracy Note', value: 'accuracy' },
					{ name: 'Bug', value: 'bug' },
					{ name: 'Feature Request', value: 'feature' },
				],
				default: 'accuracy',
			},
			{
				displayName: 'Message',
				name: 'feedbackText',
				type: 'string',
				typeOptions: { rows: 4 },
				default: '',
				required: true,
				displayOptions: only(['feedback']),
				description:
					'Up to 2000 characters. Do not write invoice content. Tax IDs, IBANs, card numbers and e-mail addresses are masked automatically.',
			},
			itemIdProperty(['feedback'], 'Optional item ID the note is about'),

			// rollback options
			{
				displayName: 'Wait for Completion',
				name: 'waitForCompletion',
				type: 'boolean',
				default: true,
				displayOptions: only(['rollback']),
				description:
					'Whether to wait until the rollback job is done. The rollback runs as a background job on the server and can take several seconds on large tenants.',
			},
			{
				displayName: 'Poll Interval (Seconds)',
				name: 'pollIntervalSeconds',
				type: 'number',
				typeOptions: { minValue: 0, numberPrecision: 2 },
				default: 2,
				displayOptions: { show: { operation: ['rollback'], waitForCompletion: [true] } },
			},
			{
				displayName: 'Timeout (Seconds)',
				name: 'timeoutSeconds',
				type: 'number',
				typeOptions: { minValue: 1 },
				default: 120,
				displayOptions: { show: { operation: ['rollback'], waitForCompletion: [true] } },
				description: 'Stop waiting after this time. The job keeps running on the server.',
			},
			{
				displayName: 'Idempotency Key',
				name: 'idempotencyKey',
				type: 'string',
				default: '',
				displayOptions: only(['rollback']),
				description:
					'Optional. Retrying with the same key returns the same job instead of starting a second rollback.',
			},
		],
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const operation = this.getNodeParameter('operation', 0) as string;
		const out: INodeExecutionData[] = [];

		if (operation === 'predictBatch' || operation === 'learnBatch') {
			try {
				await runBatch(this, operation, items, out);
			} catch (error) {
				if (!this.continueOnFail()) throw asNodeError(this, error);
				out.push({
					json: { error: (error as Error).message },
					pairedItem: items.map((_, i) => ({ item: i })),
				});
			}
			return [out];
		}

		for (let i = 0; i < items.length; i++) {
			try {
				const json = await runSingle(this, operation, i);
				out.push({ json, pairedItem: { item: i } });
			} catch (error) {
				if (this.continueOnFail()) {
					out.push({ json: { error: (error as Error).message }, pairedItem: { item: i } });
					continue;
				}
				throw asNodeError(this, error, i);
			}
		}
		return [out];
	}
}

/** Keeps node errors as they are; wraps anything unexpected so n8n shows a proper node error. */
function asNodeError(ctx: IExecuteFunctions, error: unknown, itemIndex?: number) {
	if (error instanceof NodeApiError || error instanceof NodeOperationError) return error;
	return new NodeOperationError(ctx.getNode(), error as Error, { itemIndex });
}

function withOptional(body: IDataObject, key: string, value: unknown): void {
	if (typeof value === 'string' ? value !== '' : value !== undefined && value !== null) {
		body[key] = value as IDataObject[string];
	}
}

async function runSingle(
	ctx: IExecuteFunctions,
	operation: string,
	i: number,
): Promise<IDataObject> {
	const param = <T>(name: string, fallback?: T) => ctx.getNodeParameter(name, i, fallback) as T;
	switch (operation) {
		case 'predict': {
			const body: IDataObject = {
				fields: parseJsonParam(ctx, param('fields'), 'Fields', i, 'object'),
			};
			withOptional(body, 'text', param<string>('text', ''));
			withOptional(body, 'item_id', param<string>('itemId', ''));
			return await becdaRequest(ctx, 'POST', 'predict', { body });
		}
		case 'learn':
		case 'rollback': {
			const body: IDataObject = {
				fields: parseJsonParam(ctx, param('fields'), 'Fields', i, 'object'),
				code: String(param('code')),
				date: normalizeDate(param<string | number>('date')) as IDataObject[string],
			};
			withOptional(body, 'text', param<string>('text', ''));
			if (operation === 'learn') {
				withOptional(body, 'item_id', param<string>('itemId', ''));
				return await becdaRequest(ctx, 'POST', 'learn', { body });
			}
			return await runRollback(ctx, body, i);
		}
		case 'status':
			return await becdaRequest(ctx, 'GET', 'status');
		case 'feedback': {
			const body: IDataObject = {
				type: param<string>('feedbackType'),
				text: param<string>('feedbackText'),
			};
			withOptional(body, 'item_id', param<string>('itemId', ''));
			return await becdaRequest(ctx, 'POST', 'feedback', { body });
		}
		default:
			throw new NodeOperationError(ctx.getNode(), `Unknown operation "${operation}"`, {
				itemIndex: i,
			});
	}
}

async function runRollback(
	ctx: IExecuteFunctions,
	body: IDataObject,
	i: number,
): Promise<IDataObject> {
	const key = ctx.getNodeParameter('idempotencyKey', i, '') as string;
	const accepted = await becdaRequest(ctx, 'POST', 'rollback', {
		body,
		headers: key ? { 'Idempotency-Key': key } : undefined,
	});
	if (!ctx.getNodeParameter('waitForCompletion', i, true)) return accepted;
	const job = await waitForJob(ctx, String(accepted.job_id), {
		pollIntervalSeconds: ctx.getNodeParameter('pollIntervalSeconds', i, 2) as number,
		timeoutSeconds: ctx.getNodeParameter('timeoutSeconds', i, 120) as number,
	});
	const result = (job.result ?? {}) as IDataObject;
	return { job_id: job.job_id, type: job.type, job_status: job.status, ...result };
}

async function runBatch(
	ctx: IExecuteFunctions,
	operation: string,
	items: INodeExecutionData[],
	out: INodeExecutionData[],
): Promise<void> {
	const source = ctx.getNodeParameter('recordsFrom', 0) as string;
	let records: IDataObject[];
	let paired: Array<{ item: number }>;
	if (source === 'json') {
		records = parseJsonParam(
			ctx,
			ctx.getNodeParameter('records', 0),
			'Records',
			0,
			'array',
		) as IDataObject[];
		paired = records.map(() => ({ item: 0 }));
	} else {
		records = items.map((it) => it.json);
		paired = items.map((_, idx) => ({ item: idx }));
	}
	if (records.length === 0) {
		throw new NodeOperationError(ctx.getNode(), 'There are no records to send.');
	}
	const endpoint = operation === 'learnBatch' ? 'learn-batch' : 'predict-batch';
	let offset = 0;
	for (const part of chunk(records)) {
		const sent =
			operation === 'learnBatch'
				? part.map((r) => (r && 'date' in r ? { ...r, date: normalizeDate(r.date) as IDataObject[string] } : r))
				: part;
		const res = await becdaRequest(ctx, 'POST', endpoint, { body: { records: sent } });
		const results = (res.results ?? []) as IDataObject[];
		results.forEach((r, k) => {
			const row = typeof r.index === 'number' ? { ...r, index: offset + k } : r;
			out.push({ json: row, pairedItem: paired[offset + k] ?? { item: 0 } });
		});
		offset += part.length;
	}
}
