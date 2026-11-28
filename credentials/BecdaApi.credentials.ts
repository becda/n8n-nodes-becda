import type {
	IAuthenticateGeneric,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class BecdaApi implements ICredentialType {
	name = 'becdaApi';

	displayName = 'Becda API';

	documentationUrl = 'https://becda.com/belgeler';

	icon = {
		light: 'file:../nodes/Becda/becda.svg',
		dark: 'file:../nodes/Becda/becda.dark.svg',
	} as const;

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description: 'The Becda API key. A read-only key can Predict, read Status and send Feedback only.',
		},
		{
			displayName: 'Tenant ID',
			name: 'tenantId',
			type: 'string',
			default: '',
			required: true,
			description: 'The tenant (company) ID the key belongs to. Every operation uses this tenant.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://api.becda.com',
			required: true,
			description: 'Only change this for a self-hosted or test Becda server',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl.replace(/[/]+$/, "")}}',
			url: '=/v2/tenants/{{encodeURIComponent($credentials.tenantId)}}/whoami',
		},
	};
}
