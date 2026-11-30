import {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	NodeConnectionTypes,
	NodeOperationError,
	UserError,
} from 'n8n-workflow';

import {
	validateConnectKey,
	pagBankConnectRequest,
	pagBankInternalSandboxSplitGet,
	pagBankRawHttpRequest,
	getConnectKey,
	parseOrderItems,
	applyNotificationUrl,
	assertCustomerTaxId,
	formatContinueOnFailJson,
	buildPagBankNodeError,
	buildCustomerAddressPayload,
	defaultItemReferenceId,
	normalizeExpirationDate,
	sanitizeDebugData,
	stripDebugFromOutput,
} from './PagBankUtils';
import {
	assertNoSplitForVindi,
	assertPagBankOnlyOperation,
	getPartner,
	isSandboxConnectKey,
	isVindiKey,
} from './partner';
import { encryptCard } from '../../lib/pagbank/PagBankEncryption';
import {
	buildVindiTokenizeRequest,
	extractGatewayToken,
	formatVindiTokenizeError,
} from '../../lib/vindi/vindiTokenize';

type SplitMethod = 'FIXED' | 'PERCENTAGE';

function buildOrderSplitsPayload(
	splitMethod: SplitMethod,
	receiverRows: any[] | undefined,
	orderTotalCents: number,
	options: { includeLiable: boolean },
): { method: SplitMethod; receivers: any[] } | undefined {
	if (!receiverRows || !Array.isArray(receiverRows) || receiverRows.length === 0) {
		return undefined;
	}

	// Ignore blank UI rows (n8n fixedCollection often leaves an empty entry).
	const filledRows = receiverRows.filter((row) => {
		const accountId = (row?.accountId || '').toString().trim();
		const amountRaw = row?.amountValue;
		const hasAmount =
			amountRaw !== undefined &&
			amountRaw !== null &&
			String(amountRaw).trim() !== '' &&
			Number(amountRaw) !== 0;
		return accountId !== '' || hasAmount;
	});

	if (filledRows.length === 0) {
		return undefined;
	}
	if (filledRows.length < 2) {
		throw new UserError(
			'Payment split requires at least 2 receivers. Add another receiver or clear Split Receivers.',
		);
	}

	const receivers: any[] = [];

	for (const row of filledRows) {
		const accountId = (row.accountId || '').toString().trim();
		if (!accountId) {
			throw new UserError('Each split receiver must have an Account ID.');
		}

		const amountVal = Number(row.amountValue);
		if (!Number.isFinite(amountVal) || amountVal < 0) {
			throw new UserError('Each split receiver must have a valid amount/percentage value.');
		}

		const rec: any = {
			account: { id: accountId },
		};

		if (splitMethod === 'FIXED') {
			rec.amount = { value: Math.round(amountVal) };
		} else {
			rec.amount = { value: Math.round(amountVal) };
		}

		const reason = (row.reason || '').toString().trim();
		if (reason) {
			rec.reason = reason;
		}

		const receiverType = (row.receiverType || '').toString().trim();
		if (receiverType === 'PRIMARY' || receiverType === 'SECONDARY') {
			rec.type = receiverType;
		}

		const custodyApply = row.custodyApply === true || row.custodyApply === 'true';
		const releaseScheduled = (row.custodyReleaseScheduled || '').toString().trim();
		const configurations: any = {};

		if (custodyApply || releaseScheduled) {
			configurations.custody = { apply: custodyApply };
			if (custodyApply && releaseScheduled) {
				configurations.custody.release = { scheduled: releaseScheduled };
			}
		} else {
			configurations.custody = { apply: false };
		}

		const chargebackRaw = row.chargebackPercentage;
		if (
			chargebackRaw !== undefined &&
			chargebackRaw !== null &&
			String(chargebackRaw).trim() !== ''
		) {
			const pct = Number(String(chargebackRaw).trim());
			if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
				throw new UserError('Chargeback percentage must be between 0 and 100.');
			}
			configurations.chargeback = {
				charge_transfer: { percentage: Math.round(pct) },
			};
		}

		if (options.includeLiable && (row.liable === true || row.liable === 'true')) {
			configurations.liable = true;
		}

		if (Object.keys(configurations).length > 0) {
			rec.configurations = configurations;
		}

		receivers.push(rec);
	}

	if (splitMethod === 'FIXED') {
		const sum = receivers.reduce((acc, r) => acc + (r.amount?.value || 0), 0);
		if (sum !== orderTotalCents) {
			throw new UserError(
				`Split amounts (FIXED) must sum to the order total (${orderTotalCents} cents). Current sum: ${sum}.`,
			);
		}
	} else {
		const sum = receivers.reduce((acc, r) => acc + (r.amount?.value || 0), 0);
		if (sum !== 100) {
			throw new UserError(
				`Split percentages must sum to 100. Current sum: ${sum}.`,
			);
		}
	}

	return { method: splitMethod, receivers };
}

/** Public split resource on PagSeguro internal sandbox (no auth). */
const INTERNAL_SANDBOX_SPLITS_BASE = 'https://internal.sandbox.api.pagseguro.com/splits';

/**
 * Returns canonical URL for unauthenticated GET on internal sandbox splits API.
 * Tolerant to n8n expressions (=prefix), quotes, query/hash, and does not rely on URL()
 * alone (avoids failures when the string is almost-but-not-quite a valid URL).
 */
function tryInternalSandboxSplitPublicUrl(raw: string): string | null {
	let s = String(raw ?? '').trim();
	if (!s) {
		return null;
	}
	if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
		s = s.slice(1, -1).trim();
	}
	// Expression mode in n8n may store leading =
	if (s.startsWith('=')) {
		s = s.slice(1).trim();
	}
	// Strip BOM / zero-width (copy-paste from some UIs)
	s = s.replace(/^\uFEFF/, '').replace(/[\u200B-\u200D\uFEFF]/g, '');

	const hostOk = /internal\.sandbox\.api\.pagseguro\.com/i.test(s);
	const idMatch = s.match(/\/splits\/(SPLI_[0-9A-F-]+)/i);
	if (hostOk && idMatch) {
		return `${INTERNAL_SANDBOX_SPLITS_BASE}/${idMatch[1]}`;
	}

	try {
		const u = new URL(s);
		if (u.hostname.toLowerCase() !== 'internal.sandbox.api.pagseguro.com') {
			return null;
		}
		const m = u.pathname.match(/^\/splits\/(SPLI_[0-9A-F-]+)\/?$/i);
		if (!m) {
			return null;
		}
		u.hash = '';
		u.search = '';
		u.pathname = `/splits/${m[1]}`;
		return u.href;
	} catch {
		return null;
	}
}

/** Raw SPLI_… or href from order links; used with Connect GET /connect/ws/splits/:id */
function normalizeSplitId(raw: string): string {
	let s = (raw || '').trim();
	if (!s) {
		return '';
	}
	if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
		s = s.slice(1, -1).trim();
	}
	const pathOnly = s.split('#')[0].split('?')[0].replace(/\/+$/, '');
	const fromUrl = pathOnly.match(/\/splits\/(SPLI_[A-F0-9-]+)/i);
	if (fromUrl) {
		return fromUrl[1];
	}
	const bare = pathOnly.match(/^(SPLI_[A-F0-9-]+)$/i);
	if (bare) {
		return bare[1];
	}
	return pathOnly.trim();
}

/** Resolved target for Get Split Details — routing uses credentials; HTTP runs separately (n8n ESLint). */
type SplitDetailsRoute =
	| { readonly mode: 'internalUnauth'; readonly url: string }
	| { readonly mode: 'connect'; readonly splitId: string };

/**
 * Credential / routing only — must not call `this.helpers.httpRequest` here
 * (@n8n/community-nodes/no-http-request-with-manual-auth). Invoked with execute `this`.
 */
async function resolveSplitDetailsRoute(
	this: IExecuteFunctions,
	itemIndex: number,
): Promise<SplitDetailsRoute> {
	const raw = this.getNodeParameter('splitId', itemIndex) as string;

	const sandboxPublicUrl = tryInternalSandboxSplitPublicUrl(raw);
	if (sandboxPublicUrl) {
		return { mode: 'internalUnauth', url: sandboxPublicUrl };
	}

	const credentials = await this.getCredentials('pagBankConnectApi');
	if (!credentials) {
		throw new NodeOperationError(this.getNode(), 'PagBank credentials not found');
	}
	const connectKey = (credentials as any).connectKey as string;
	if (!connectKey) {
		throw new NodeOperationError(this.getNode(), 'Connect Key not found in credentials');
	}

	const splitId = normalizeSplitId(raw);
	if (!splitId || !/^SPLI_[A-F0-9-]+$/i.test(splitId)) {
		throw new NodeOperationError(
			this.getNode(),
			'Split ID is required (expected SPLI_… or a SPLIT href containing /splits/SPLI_…)',
		);
	}

	if (isSandboxConnectKey(connectKey)) {
		return {
			mode: 'internalUnauth',
			url: `${INTERNAL_SANDBOX_SPLITS_BASE}/${encodeURIComponent(splitId)}`,
		};
	}

	return { mode: 'connect', splitId };
}

/** Resolve PagBank ORDE_… / order id → first charge id (CHAR_…). */
async function resolveChargeIdFromOrder(
	this: IExecuteFunctions,
	orderId: string,
): Promise<string> {
	const order = await pagBankConnectRequest.call(this, 'GET', 'order', undefined, undefined, orderId);
	const chargeId = order?.charges?.[0]?.id;
	if (!chargeId || typeof chargeId !== 'string') {
		throw new NodeOperationError(
			this.getNode(),
			`Could not find a charge id on order ${orderId}. Ensure the order exists and has a charge.`,
		);
	}
	return chargeId;
}

/**
 * Card orders may return HTTP 201 with charges[0].status DECLINED (gateway refuse).
 * Surface that as a node error with payment_response details instead of silent success.
 */
function assertCreditCardNotDeclined(this: IExecuteFunctions, response: any): void {
	const charge = Array.isArray(response?.charges) ? response.charges[0] : undefined;
	const chargeStatus = String(charge?.status || response?.status || '')
		.trim()
		.toUpperCase();
	const paymentResponse = charge?.payment_response || {};
	const code = String(paymentResponse?.code || '');
	const isDeclined =
		chargeStatus === 'DECLINED' ||
		code === '20001' ||
		(chargeStatus === 'CANCELED' && code === '20001');

	if (!isDeclined) {
		return;
	}

	const raw = paymentResponse?.raw_data || {};
	const gatewayMessage =
		(typeof raw.gateway_message === 'string' && raw.gateway_message.trim()) ||
		(typeof paymentResponse.message === 'string' && paymentResponse.message.trim()) ||
		'Card payment declined';

	const descParts: string[] = [];
	if (code) descParts.push(`code: ${code}`);
	if (paymentResponse.reference) descParts.push(`reference: ${paymentResponse.reference}`);
	if (paymentResponse.tid) descParts.push(`tid: ${paymentResponse.tid}`);
	if (raw.authorization_code) descParts.push(`auth: ${raw.authorization_code}`);
	if (raw.nsu) descParts.push(`nsu: ${raw.nsu}`);
	if (response?.id) descParts.push(`order: ${response.id}`);
	if (charge?.id) descParts.push(`charge: ${charge.id}`);

	const debugUpstream = response?.debug?.upstream;
	if (debugUpstream && typeof debugUpstream === 'object') {
		let compact: string | undefined;
		try {
			compact = JSON.stringify(sanitizeDebugData(debugUpstream));
		} catch {
			// The debug echo is optional context. If it cannot be serialized we say so explicitly
			// instead of dropping it silently; the decline message and codes above are unaffected.
			descParts.push('debug.upstream: [unserializable]');
		}
		if (compact && compact !== '{}') {
			descParts.push(
				`debug.upstream: ${compact.length > 280 ? `${compact.slice(0, 280)}…` : compact}`,
			);
		}
	}

	throw buildPagBankNodeError(
		this.getNode(),
		gatewayMessage,
		descParts.filter(Boolean).join(' | ') || 'Gateway declined the card charge',
		{
			apiError: {
				error: 'GATEWAY_DECLINED',
				message: gatewayMessage,
				partner: response?.partner,
				payment_response: paymentResponse,
				order_id: response?.id,
				charge_id: charge?.id,
				status: chargeStatus,
				debug: response?.debug,
			},
		},
	);
}

/**
 * Adds customer.address only when the user filled the optional Customer Address collection.
 * Empty collection = no address key in the body (no placeholders are created by the node).
 */
function applyCustomerAddress(this: IExecuteFunctions, body: any, itemIndex: number): void {
	const raw = this.getNodeParameter('customerAddress', itemIndex, {}) as {
		address?: Record<string, unknown>;
	};
	let address: Record<string, string> | undefined;
	try {
		address = buildCustomerAddressPayload(raw.address);
	} catch (e: any) {
		throw new NodeOperationError(this.getNode(), e.message);
	}
	if (!address) {
		return;
	}
	body.customer = body.customer ?? {};
	body.customer.address = address;
}

export class PagBank implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'PB Integrações (Former PagBank Connect)',
		name: 'pagBank',
		icon: { light: 'file:pagbank.svg', dark: 'file:pagbank.dark.svg' },
		group: ['transform'],
		version: [1, 2],
		defaultVersion: 2,
		subtitle: '={{$parameter["operation"]}}',
		description:
			'PagBank and Vindi payments via PB Integrações (Connect Key CON… or CONVD…)',
		defaults: {
			name: 'PB Integrações',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		credentials: [
			{
				name: 'pagBankConnectApi',
				required: true,
				testedBy: 'pagBankConnectApiTest',
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						'@version': [2],
					},
				},
				options: [
					{
						name: 'Charge',
						value: 'charge',
					},
					{
						name: 'Connect Key',
						value: 'connectKey',
					},
					{
						name: 'Order',
						value: 'order',
					},
					{
						name: 'Payment Link',
						value: 'paymentLink',
					},
					{
						name: 'Split',
						value: 'split',
					},
				],
				default: 'paymentLink',
			},
			// Version 1: flat Operation list (pre-resource layout — keeps 2.x / 5.0.x workflows working)
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						'@version': [1],
					},
				},
				options: [
					{
						name: 'Create Credit Card Charge',
						value: 'createCreditCardCharge',
						description: 'Create a direct credit card charge',
						action: 'Create credit card charge',
					},
					{
						name: 'Create Payment Link',
						value: 'createPaymentLink',
						description: 'Create a payment link',
						action: 'Create payment link',
					},
					{
						name: 'Create PIX Order',
						value: 'createPixOrder',
						description: 'Create an order with PIX payment',
						action: 'Create PIX order',
					},
					{
						name: 'Get Connect Key',
						value: 'validateConnectKey',
						description: 'Retrieve Connect Key information',
						action: 'Get connect key',
					},
					{
						name: 'Get Order Status',
						value: 'getOrderStatus',
						description: 'Retrieve the status of an order',
						action: 'Get order status',
					},
					{
						name: 'Get Split Details',
						value: 'getSplitDetails',
						description:
							'Sandbox Connect key → public GET on internal.sandbox.api.pagseguro.com; production key → Connect API. Full sandbox SPLIT URL also works.',
						action: 'Get split details',
					},
					{
						name: 'Refund / Cancel Charge',
						value: 'refundCharge',
						description:
							'Full or partial refund (PagBank CHAR_… / ORDE_… or Vindi pb_ord_… / charge ID). Optional amount in cents for partial.',
						action: 'Refund or cancel charge',
					},
					{
						name: 'Release Split Custody',
						value: 'releaseSplitCustody',
						description: 'Release custody for one or more receivers before the scheduled date',
						action: 'Release split custody',
					},
				],
				default: 'createPaymentLink',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						'@version': [2],
						resource: ['paymentLink'],
					},
				},
				options: [
					{
						name: 'Create',
						value: 'createPaymentLink',
						description: 'Create a payment link',
						action: 'Create payment link',
					},
					{
						name: 'Get',
						value: 'getPaymentLink',
						description: 'Retrieve a payment link (hosted checkout) by ID — Vindi keys',
						action: 'Get payment link',
					},
				],
				default: 'createPaymentLink',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						'@version': [2],
						resource: ['order'],
					},
				},
				options: [
					{
						name: 'Create PIX Order',
						value: 'createPixOrder',
						description: 'Create an order with PIX payment',
						action: 'Create PIX order',
					},
					{
						name: 'Create Credit Card Charge',
						value: 'createCreditCardCharge',
						description: 'Create a direct credit card charge',
						action: 'Create credit card charge',
					},
					{
						name: 'Get Status',
						value: 'getOrderStatus',
						description: 'Retrieve the status of an order',
						action: 'Get order status',
					},
				],
				default: 'createPixOrder',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						'@version': [2],
						resource: ['charge'],
					},
				},
				options: [
					{
						name: 'Refund / Cancel',
						value: 'refundCharge',
						description:
							'Full or partial refund (PagBank CHAR_… / ORDE_… or Vindi pb_ord_… / charge ID). Optional amount in cents for partial.',
						action: 'Refund or cancel charge',
					},
				],
				default: 'refundCharge',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						'@version': [2],
						resource: ['connectKey'],
					},
				},
				options: [
					{
						name: 'Get Info',
						value: 'validateConnectKey',
						description: 'Retrieve Connect Key information',
						action: 'Get connect key',
					},
				],
				default: 'validateConnectKey',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						'@version': [2],
						resource: ['split'],
					},
				},
				options: [
					{
						name: 'Get Details',
						value: 'getSplitDetails',
						description:
							'Sandbox Connect key → public GET on internal.sandbox.api.pagseguro.com; production key → Connect API. Full sandbox SPLIT URL also works.',
						action: 'Get split details',
					},
					{
						name: 'Release Custody',
						value: 'releaseSplitCustody',
						description: 'Release custody for one or more receivers before the scheduled date',
						action: 'Release split custody',
					},
				],
				default: 'getSplitDetails',
			},
			{
				displayName: 'Customer Name',
				name: 'customerName',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'e.g. John Smith',
				description: 'Full customer name',
				displayOptions: {
					show: {
						operation: ['createPixOrder', 'createCreditCardCharge'],
					},
				},
			},
			{
				displayName: 'Customer Name',
				name: 'customerName',
				type: 'string',
				default: '',
				placeholder: 'e.g. John Smith',
				description: 'Full customer name (optional for payment links)',
				displayOptions: {
					show: {
						operation: ['createPaymentLink'],
					},
				},
			},
			{
				displayName: 'Customer Email',
				name: 'customerEmail',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'e.g. john@example.com',
				displayOptions: {
					show: {
						operation: ['createPixOrder', 'createCreditCardCharge'],
					},
				},
			},
			{
				displayName: 'Customer Email',
				name: 'customerEmail',
				type: 'string',
				default: '',
				placeholder: 'e.g. john@example.com',
				description: 'Customer email (optional for payment links)',
				displayOptions: {
					show: {
						operation: ['createPaymentLink'],
					},
				},
			},
			{
				displayName: 'Customer CPF/CNPJ',
				name: 'customerTaxId',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'e.g. 39053344705 or 12.ABC.345/01DE-35',
				description:
					'Customer CPF (11 digits) or CNPJ (14 alphanumeric characters; punctuation is stripped)',
				displayOptions: {
					show: {
						operation: ['createPixOrder', 'createCreditCardCharge'],
					},
				},
			},
			{
				displayName: 'Customer CPF/CNPJ',
				name: 'customerTaxId',
				type: 'string',
				default: '',
				placeholder: 'e.g. 39053344705 or 12.ABC.345/01DE-35',
				description:
					'Customer CPF (11 digits) or CNPJ (14 alphanumeric; punctuation stripped). Optional for payment links.',
				displayOptions: {
					show: {
						operation: ['createPaymentLink'],
					},
				},
			},
			{
				displayName: 'Customer Address (Optional)',
				name: 'customerAddress',
				type: 'fixedCollection',
				placeholder: 'Add Address',
				default: {},
				description:
					'Billing address (customer.address), sent to the gateway for antifraud. Click Add Address to fill every field at once. Leave it out to send no address. This is not the shipping address.',
				typeOptions: {
					multipleValues: false,
				},
				displayOptions: {
					show: {
						operation: ['createPaymentLink', 'createPixOrder', 'createCreditCardCharge'],
					},
				},
				options: [
					{
						displayName: 'Address',
						name: 'address',
						values: [
							{
								displayName: 'Street',
								name: 'street',
								type: 'string',
								default: '',
								placeholder: 'e.g. Avenida Brigadeiro Faria Lima',
							},
							{
								displayName: 'Number',
								name: 'number',
								type: 'string',
								default: '',
								placeholder: 'e.g. 1384',
							},
							{
								displayName: 'Complement',
								name: 'complement',
								type: 'string',
								default: '',
								placeholder: 'e.g. cj 12',
							},
							{
								displayName: 'Neighborhood',
								name: 'locality',
								type: 'string',
								default: '',
								placeholder: 'e.g. Pinheiros',
							},
							{
								displayName: 'City',
								name: 'city',
								type: 'string',
								default: '',
								placeholder: 'e.g. São Paulo',
							},
							{
								displayName: 'State (UF)',
								name: 'regionCode',
								type: 'string',
								default: '',
								placeholder: 'e.g. SP',
								description: '2-letter state code',
							},
							{
								displayName: 'Postal Code (CEP)',
								name: 'postalCode',
								type: 'string',
								default: '',
								placeholder: 'e.g. 01452002',
								description: '8 digits; punctuation is stripped',
							},
						],
					},
				],
			},
			{
				displayName: 'Order Items',
				name: 'items',
				type: 'fixedCollection',
				default: [],
				placeholder: 'Add Item',
				description: 'List of order items',
				typeOptions: {
					multipleValues: true,
				},
				displayOptions: {
					show: {
						operation: ['createPaymentLink', 'createPixOrder', 'createCreditCardCharge'],
					},
				},
				options: [
					{
						displayName: 'Item Properties',
						name: 'itemProperties',
						values: [
							{
								displayName: 'Product Name',
								name: 'name',
								type: 'string',
								default: '',
								required: true,
								placeholder: 'e.g. Premium Plan',
								description: 'Product/service name',
							},
							{
								displayName: 'Reference',
								name: 'reference_id',
								type: 'string',
								default: '',
								placeholder: 'e.g. item001',
								description: 'Item reference ID (optional)',
							},
							{
								displayName: 'Quantity',
								name: 'quantity',
								type: 'number',
								default: 1,
								required: true,
								description: 'Item quantity',
							},
							{
								displayName: 'Amount (In Cents)',
								name: 'unit_amount',
								type: 'number',
								default: 0,
								required: true,
								description: 'Unit value in cents (e.g.: R$ 10.00 = 1000)',
							},
						],
					},
				],
			},
			{
				displayName: 'Split Method (Optional)',
				name: 'splitMethod',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Fixed Amount (Order Total In Cents, Split Across Receivers)',
						value: 'FIXED',
					},
					{
						name: 'Percentage (Each Receiver Gets A %; Must Sum To 100)',
						value: 'PERCENTAGE',
					},
				],
				default: 'FIXED',
				description:
					'How to divide the payment between receivers. FIXED uses amounts in cents; PERCENTAGE uses integer percent per receiver. Payment split is currently PagBank-only (CON…); Vindi (CONVD…) keys will reject split.',
				displayOptions: {
					show: {
						operation: ['createPixOrder', 'createCreditCardCharge'],
					},
				},
			},
			{
				displayName: 'Split Receivers (Optional)',
				name: 'splitReceivers',
				type: 'fixedCollection',
				default: {},
				placeholder: 'Add Receiver',
				description:
					'Optional. Add 2+ receivers to split the payment. Leave empty if not splitting. Currently PagBank-only (CON…); ignored/rejected for Vindi (CONVD…).',
				typeOptions: {
					multipleValues: true,
				},
				displayOptions: {
					show: {
						operation: ['createPixOrder', 'createCreditCardCharge'],
					},
				},
				options: [
					{
						displayName: 'Receiver',
						name: 'splitReceiverProperties',
						values: [
							{
								displayName: 'Account / Affiliate ID',
								name: 'accountId',
								type: 'string',
								default: '',
								placeholder: 'e.g. ACCO_… (PagBank) or affiliate ID (Vindi)',
								description:
									'Receiver ID: PagBank account ID (ACCO_…) or Vindi affiliate ID, depending on the Connect Key partner. Required only when adding a receiver; leave Split Receivers empty if you are not splitting.',
							},
							{
								displayName: 'Amount or Percentage',
								name: 'amountValue',
								type: 'number',
								default: 0,
								description:
									'For FIXED: value in cents (must sum to order total). For PERCENTAGE: integer percent (must sum to 100).',
							},
							{
								displayName: 'Chargeback %',
								name: 'chargebackPercentage',
								type: 'string',
								default: '',
								placeholder: 'e.g. 0 or 100',
								description:
									'Optional. 0–100 per receiver (chargeback allocation). Leave empty to omit. Only one receiver may be 100. May not be supported by all partners.',
							},
							{
								displayName: 'Custody Apply',
								name: 'custodyApply',
								type: 'boolean',
								default: false,
								description:
									'Whether custody rules apply to this receiver (see release date below). May not be supported by all partners (e.g. Vindi).',
							},
							{
								displayName: 'Custody Release (ISO 8601)',
								name: 'custodyReleaseScheduled',
								type: 'string',
								default: '',
								placeholder: 'e.g. 2026-10-30T07:22:37+00:00',
								description:
									'When money is released to this receiver if custody applies (future date, max 365 days from default policy). May not be supported by all partners (e.g. Vindi).',
							},
							{
								displayName: 'Liable (MCC)',
								name: 'liable',
								type: 'boolean',
								default: false,
								description:
									'Whether to use secondary seller MCC for credit card compliance. Ignored for PIX. May not be supported by all partners (e.g. Vindi).',
							},
							{
								displayName: 'Reason',
								name: 'reason',
								type: 'string',
								default: '',
								placeholder: 'e.g. Marketplace commission',
								description: 'Optional description shown in the split',
							},
							{
								displayName: 'Receiver Type',
								name: 'receiverType',
								type: 'options',
								options: [
									{ name: 'Unspecified', value: '' },
									{ name: 'Primary', value: 'PRIMARY' },
									{ name: 'Secondary', value: 'SECONDARY' },
								],
								default: '',
								description:
									'Optional. Primary vs secondary seller role. May not be supported by all partners (e.g. Vindi).',
							},
						],
					},
				],
			},
			{
				displayName: 'Payment Methods',
				name: 'paymentMethods',
				type: 'multiOptions',
				options: [
					{
						name: 'Credit Card',
						value: 'CREDIT_CARD',
					},
					{
						name: 'PIX',
						value: 'PIX',
					},
					{
						name: 'Bank Slip',
						value: 'BOLETO',
					},
				],
				default: ['CREDIT_CARD', 'PIX'],
				displayOptions: {
					show: {
						operation: ['createPaymentLink'],
					},
				},
			},
			// Card-specific charge fields
			{
				displayName: 'Card Data',
				name: 'cardData',
				type: 'fixedCollection',
				default: {},
				displayOptions: {
					show: {
						operation: ['createCreditCardCharge'],
					},
				},
				options: [
					{
						name: 'card',
							displayName: 'Card',
						values: [
							{
								displayName: 'Card Number',
								name: 'number',
								type: 'string',
								default: '',
								required: true,
								placeholder: 'e.g. 4111111111111111',
								description: 'Credit card number',
								},
							{
								displayName: 'Cardholder Name',
								name: 'holder',
								type: 'string',
								default: '',
								required: true,
								placeholder: 'e.g. John Smith',
								description: 'Name as it appears on the card',
								},
							{
								displayName: 'Expiration Month',
								name: 'expMonth',
								type: 'string',
								default: '',
								required: true,
								placeholder: 'e.g. 12',
								description: 'Expiration month (MM)',
								},
							{
								displayName: 'Expiration Year',
								name: 'expYear',
								type: 'string',
								default: '',
								required: true,
								placeholder: 'e.g. 2025',
								description: 'Expiration year (YYYY)',
								},
							{
								displayName: 'Security Code',
								name: 'securityCode',
								type: 'string',
								default: '',
								required: true,
								placeholder: 'e.g. 123',
								description: 'Card CVV/CVC',
								},
						],
					},
				],
			},
			{
				displayName: 'Payment Link ID',
				name: 'checkoutId',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'e.g. chk_… or https://checkout.pbintegracoes.com/c/chk_…',
				description:
					'Checkout ID returned by Create Payment Link (same Connect Key that created it). You can also paste the checkout page URL.',
				displayOptions: {
					show: {
						operation: ['getPaymentLink'],
					},
				},
			},
			{
				displayName: 'Order ID',
				name: 'orderId',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'e.g. ORDE_… or pb_ord_…',
				description: 'Order ID to query (same Connect Key that created it)',
				displayOptions: {
					show: {
						operation: ['getOrderStatus'],
					},
				},
			},
			{
				displayName: 'Charge / Order ID',
				name: 'refundChargeId',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'e.g. CHAR_…, ORDE_…, pb_ord_…, or numeric charge ID',
				description:
					'PagBank: charge ID (CHAR_…) or order ID (ORDE_… — resolved to charge). Vindi: pb_ord_… or partner charge/bill ID.',
				displayOptions: {
					show: {
						operation: ['refundCharge'],
					},
				},
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: {
					show: {
						operation: ['refundCharge'],
					},
				},
				options: [
					{
						displayName: 'Refund Amount (Cents)',
						name: 'refundAmountCents',
						type: 'number',
						default: 0,
						description:
							'Leave 0 / empty for full refund. Set a value in cents for partial refund (e.g. 100 = R$ 1,00).',
					},
				],
			},
			{
				displayName: 'Split ID',
				name: 'splitId',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'e.g. SPLI_03FF3600-39BB-4873-B31A-0C9EF5912D59 or paste SPLIT href',
				description:
					'Get Split Details: with sandbox Connect key, SPLI_ ID uses unauthenticated GET on internal.sandbox; with production key, Connect API (ws.pbintegracoes.com). Optional: paste full internal sandbox SPLIT URL. Release Custody: always Connect API.',
				displayOptions: {
					show: {
						operation: ['getSplitDetails', 'releaseSplitCustody'],
					},
				},
			},
			{
				displayName: 'Custody Release — Account IDs',
				name: 'custodyReleaseAccounts',
				type: 'fixedCollection',
				default: {},
				placeholder: 'Add account',
				description:
					'Sellers (PagBank account IDs) to release custody for before the scheduled date',
				typeOptions: {
					multipleValues: true,
				},
				displayOptions: {
					show: {
						operation: ['releaseSplitCustody'],
					},
				},
				options: [
					{
						displayName: 'Account',
						name: 'accountProperties',
						values: [
							{
								displayName: 'Account ID',
								name: 'accountId',
								type: 'string',
								default: '',
								required: true,
								placeholder: 'e.g. ACCO_F608816F-8C91-4DAF-B3B8-B8FC251EDCE7',
								description: 'PagBank account ID of the receiver',
							},
						],
					},
				],
			},
			{
				displayName: 'Additional Fields',
				name: 'additionalFields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: {
					show: {
						operation: ['createPaymentLink', 'createPixOrder', 'createCreditCardCharge'],
					},
				},
				options: [
					{
						displayName: 'Expiration Date',
						name: 'expirationDate',
						displayOptions: {
							show: { '/operation': ['createPaymentLink'] },
						},
						type: 'dateTime',
						default: '',
						description:
							'Payment Link only. The link stops accepting payments after this date and its status becomes EXPIRED. Without a time zone offset, the workflow time zone is used. Leave empty for no expiration.',
					},
					{
						displayName: 'Installments',
						name: 'installments',
						displayOptions: {
							show: { '/operation': ['createCreditCardCharge'] },
						},
						type: 'number',
						default: 1,
						description: 'Number of installments (1 to 12)',
					},
					{
						displayName: 'Notification URL',
						name: 'notificationUrl',
						displayOptions: {
							show: { '/operation': ['createPaymentLink', 'createPixOrder', 'createCreditCardCharge'] },
						},
						type: 'string',
						default: '',
						placeholder: 'e.g. https://example.com/webhook',
						description:
							'URL for payment notifications (PagBank Trigger / webhook). URLs over 100 characters automatically use PB Integrações enable_proxy. Vindi always uses the proxy.',
					},
					{
						displayName: 'Redirect URL',
						name: 'redirectUrl',
						displayOptions: {
							show: { '/operation': ['createPaymentLink'] },
						},
						type: 'string',
						default: '',
						placeholder: 'e.g. https://example.com/success',
						description: 'URL where the customer will be redirected after payment',
					},
					{
						displayName: 'Reference ID',
						name: 'referenceId',
						displayOptions: {
							show: { '/operation': ['createPaymentLink', 'createPixOrder', 'createCreditCardCharge'] },
						},
						type: 'string',
						default: '',
						placeholder: 'e.g. order123',
						description: 'Unique ID to identify the order in your system',
					},
					{
						displayName: 'Statement Descriptor',
						name: 'softDescriptor',
						displayOptions: {
							show: { '/operation': ['createCreditCardCharge'] },
						},
						type: 'string',
						default: '',
						placeholder: 'e.g. MyCompany',
						description:
							'Name that will appear on customer statement (maximum 13 characters). Not supported in some providers.',
					},
				],
			},
		],
	};

	methods = {
		credentialTest: {
			async pagBankConnectApiTest(this: any, credential: any): Promise<any> {
				const connectKey = (credential.connectKey as string) || '';
				if (!connectKey) {
					return { status: 'Error', message: 'Connect Key is required' };
				}

				const url = isVindiKey(connectKey)
					? 'https://api.pbintegracoes.com/v1/connectInfo'
					: 'https://ws.pbintegracoes.com/pspro/v7/connect/connectInfo';

				try {
					const response = await this.helpers.httpRequest({
						method: 'GET',
						url,
						headers: {
							Authorization: `Bearer ${connectKey}`,
							Platform: 'n8n',
							Accept: 'application/json',
						},
						json: true,
					});

					const ok =
						response?.status === 'VALID' ||
						!!response?.account_id ||
						!!response?.partner ||
						!!response?.email;

					if (ok) {
						const partner = getPartner(connectKey);
						return {
							status: 'OK',
							message: `Connection successful (${partner}${isSandboxConnectKey(connectKey) ? ', sandbox' : ''})`,
						};
					}

					return {
						status: 'Error',
						message: response?.message || response?.status || 'Invalid Connect Key',
					};
				} catch (error: any) {
					return {
						status: 'Error',
						message: error.message || 'Could not validate Connect Key',
					};
				}
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const operation = this.getNodeParameter('operation', i) as string;
				let responseData: any;

				const nodeInstance = new PagBank();
				
				if (operation === 'createPaymentLink') {
					responseData = await nodeInstance.createPaymentLink.call(this, i);
				} else if (operation === 'getPaymentLink') {
					responseData = await nodeInstance.getPaymentLink.call(this, i);
				} else if (operation === 'createPixOrder') {
					responseData = await nodeInstance.createPixOrder.call(this, i);
				} else if (operation === 'createCreditCardCharge') {
					responseData = await nodeInstance.createCreditCardCharge.call(this, i);
				} else if (operation === 'getOrderStatus') {
					responseData = await nodeInstance.getOrderStatus.call(this, i);
				} else if (operation === 'refundCharge') {
					responseData = await nodeInstance.refundCharge.call(this, i);
				} else if (operation === 'validateConnectKey') {
					responseData = await nodeInstance.validateConnectKey.call(this, i);
				} else if (operation === 'getSplitDetails') {
					responseData = await nodeInstance.getSplitDetails.call(this, i);
				} else if (operation === 'releaseSplitCustody') {
					responseData = await nodeInstance.releaseSplitCustody.call(this, i);
				} else {
					throw new NodeOperationError(this.getNode(), `Unsupported operation: ${operation}`);
				}

				// The PB `debug` envelope is requested only to explain errors; keep it out of the output.
				returnData.push({
					json: stripDebugFromOutput(responseData),
					pairedItem: { item: i },
				});
			} catch (error: any) {
				if (this.continueOnFail()) {
					returnData.push({
						json: formatContinueOnFailJson(error),
						pairedItem: { item: i },
					});
					continue;
				}
				throw new NodeOperationError(
					this.getNode(),
					error?.message || 'Unexpected error',
					{
						itemIndex: i,
						description:
							typeof error?.description === 'string' ? error.description : undefined,
					},
				);
			}
		}

		return [returnData];
	}

	private async createPaymentLink(this: IExecuteFunctions, itemIndex: number): Promise<any> {
		const connectKey = await getConnectKey.call(this);

		const additionalFields = this.getNodeParameter('additionalFields', itemIndex) as any;
		const referenceId = additionalFields?.referenceId as string;
		const customerName = this.getNodeParameter('customerName', itemIndex) as string;
		const customerEmail = this.getNodeParameter('customerEmail', itemIndex) as string;
		const customerTaxId = this.getNodeParameter('customerTaxId', itemIndex) as string;
		const itemsData = this.getNodeParameter('items', itemIndex) as any;
		
		// n8n returns object with itemProperties array for fixedCollection with multipleValues
		let items: any[] = [];
		if (itemsData && itemsData.itemProperties && Array.isArray(itemsData.itemProperties)) {
			items = itemsData.itemProperties.map((item: any) => ({
				name: item.name || '',
				reference_id: item.reference_id || undefined,
				quantity: item.quantity || 1,
				unit_amount: item.unit_amount || 0
			}));
		} else {
			items = [];
		}
		
		const paymentMethods = this.getNodeParameter('paymentMethods', itemIndex) as string[];
		const redirectUrl = additionalFields?.redirectUrl as string;
		const notificationUrl = additionalFields?.notificationUrl as string;

		const body: any = {
			reference_id: referenceId || `PEDIDO-${Date.now()}`,
			items: items.map((item: any, index: number) => ({
				reference_id: item.reference_id || defaultItemReferenceId(connectKey, item, index),
				name: item.name,
				quantity: item.quantity,
				unit_amount: item.unit_amount,
			})),
			payment_methods: paymentMethods.map(method => ({ type: method })),
		};

		// Only include customer for payment link if at least one field is provided
		if (customerName || customerEmail || customerTaxId) {
			body.customer = {};
			if (customerName) {
				body.customer.name = customerName;
			}
			if (customerEmail) {
				body.customer.email = customerEmail;
			}
			if (customerTaxId) {
				try {
					body.customer.tax_id = assertCustomerTaxId(customerTaxId);
				} catch (e: any) {
					throw new NodeOperationError(this.getNode(), e.message);
				}
			}
		}

		applyCustomerAddress.call(this, body, itemIndex);

		if (additionalFields?.expirationDate) {
			try {
				body.expiration_date = normalizeExpirationDate(
					additionalFields.expirationDate,
					this.getTimezone(),
				);
			} catch (e: any) {
				throw new NodeOperationError(this.getNode(), e.message);
			}
		}

		if (redirectUrl) {
			body.redirect_url = redirectUrl;
		}

		applyNotificationUrl(body, notificationUrl, connectKey);

		const response = await pagBankConnectRequest.call(this, 'POST', 'checkouts', body);
		return response;
	}

	private async createPixOrder(this: IExecuteFunctions, itemIndex: number): Promise<any> {
		const connectKey = await getConnectKey.call(this);
		const additionalFields = this.getNodeParameter('additionalFields', itemIndex) as any;
		const referenceId = additionalFields?.referenceId as string;
		const customerName = this.getNodeParameter('customerName', itemIndex) as string;
		const customerEmail = this.getNodeParameter('customerEmail', itemIndex) as string;
		const customerTaxId = this.getNodeParameter('customerTaxId', itemIndex) as string;
		const itemsData = this.getNodeParameter('items', itemIndex) as any;
		const items = parseOrderItems(itemsData);

		if (items.length === 0) {
			throw new NodeOperationError(
				this.getNode(),
				'Add at least one Order Item (Product Name + Amount in cents).',
				{
					description:
						'Click “Add Item” under Order Items. Amount is in cents (100 = R$ 1,00). An empty items list sends value 0 and the API rejects the order.',
				},
			);
		}

		const notificationUrl = additionalFields?.notificationUrl as string;

		const orderTotalCents = items.reduce(
			(total: number, item: any) => total + item.unit_amount * item.quantity,
			0,
		);

		if (orderTotalCents <= 0) {
			throw new NodeOperationError(
				this.getNode(),
				'Order total must be greater than zero (Amount in cents).',
			);
		}

		const splitMethod = this.getNodeParameter('splitMethod', itemIndex) as SplitMethod;
		const splitReceiversData = this.getNodeParameter('splitReceivers', itemIndex) as any;
		const splitRows = splitReceiversData?.splitReceiverProperties as any[] | undefined;

		let splitsPayload: ReturnType<typeof buildOrderSplitsPayload>;
		try {
			splitsPayload = buildOrderSplitsPayload(splitMethod, splitRows, orderTotalCents, {
				includeLiable: false,
			});
		} catch (e: any) {
			throw new NodeOperationError(this.getNode(), e.message || 'Invalid split configuration');
		}

		try {
			assertNoSplitForVindi(connectKey, !!splitsPayload);
		} catch (e: any) {
			throw new NodeOperationError(this.getNode(), e.message);
		}

		let taxId: string;
		try {
			taxId = assertCustomerTaxId(customerTaxId);
		} catch (e: any) {
			throw new NodeOperationError(this.getNode(), e.message);
		}

		const body: any = {
			reference_id: referenceId || `PIX-${Date.now()}`,
			customer: {
				name: customerName,
				email: customerEmail,
				tax_id: taxId,
			},
			items: items.map((item: any, index: number) => ({
				reference_id: item.reference_id || defaultItemReferenceId(connectKey, item, index),
				name: item.name,
				quantity: item.quantity,
				unit_amount: item.unit_amount,
			})),
			qr_codes: [
				{
					amount: {
						value: orderTotalCents,
						currency: 'BRL',
					},
				},
			],
		};

		if (splitsPayload) {
			body.qr_codes[0].splits = splitsPayload;
		}

		applyCustomerAddress.call(this, body, itemIndex);

		// Add reference_id only if provided
		if (referenceId && referenceId.trim()) {
			body.reference_id = referenceId.trim();
		}

		applyNotificationUrl(body, notificationUrl, connectKey);

		const response = await pagBankConnectRequest.call(this, 'POST', 'orders', body);
		return response;
	}

	/** GET /v1/checkouts/{chk_…} — merchant view of a PB hosted checkout (Vindi keys). */
	private async getPaymentLink(this: IExecuteFunctions, itemIndex: number): Promise<any> {
		const connectKey = await getConnectKey.call(this);
		if (!isVindiKey(connectKey)) {
			throw new NodeOperationError(
				this.getNode(),
				'Get Payment Link is only available for Vindi Connect Keys (CONVD…).',
			);
		}

		const raw = ((this.getNodeParameter('checkoutId', itemIndex) as string) || '').trim();
		const match = raw.match(/chk_[A-Za-z0-9]+/);
		if (!match) {
			throw new NodeOperationError(
				this.getNode(),
				'Payment Link ID must look like chk_… (or paste the checkout page URL).',
				{ itemIndex },
			);
		}

		return await pagBankConnectRequest.call(this, 'GET', 'checkout', undefined, undefined, match[0]);
	}

	private async getOrderStatus(this: IExecuteFunctions, itemIndex: number): Promise<any> {
		const orderId = this.getNodeParameter('orderId', itemIndex) as string;

		const response = await pagBankConnectRequest.call(this, 'GET', 'order', undefined, undefined, orderId);
		return response;
	}

	/**
	 * POST …/charges/{id}/cancel — PagBank (v7) and Vindi (v1).
	 * Optional body amount.value in cents for partial refund.
	 */
	private async refundCharge(this: IExecuteFunctions, itemIndex: number): Promise<any> {
		const connectKey = await getConnectKey.call(this);
		const rawId = ((this.getNodeParameter('refundChargeId', itemIndex) as string) || '').trim();
		if (!rawId) {
			throw new NodeOperationError(this.getNode(), 'Charge / Order ID is required for refund');
		}

		let cancelId = rawId;
		if (isVindiKey(connectKey)) {
			// API v1 accepts pb_ord_… or numeric partner charge/bill id
			cancelId = rawId;
		} else if (rawId.startsWith('ORDE_') || rawId.startsWith('pb_ord_')) {
			cancelId = await resolveChargeIdFromOrder.call(this, rawId);
		}
		// else assume CHAR_… or other charge id

		const refundOptions = this.getNodeParameter('options', itemIndex, {}) as {
			refundAmountCents?: number;
		};
		const amountCents = Number(refundOptions.refundAmountCents) || 0;
		const body =
			amountCents > 0
				? {
						amount: {
							value: amountCents,
						},
					}
				: undefined;

		return await pagBankConnectRequest.call(this, 'POST', 'chargeCancel', body, undefined, cancelId);
	}

	private async getSplitDetails(this: IExecuteFunctions, itemIndex: number): Promise<any> {
		const connectKey = await getConnectKey.call(this);
		try {
			assertPagBankOnlyOperation(connectKey, 'Get Split Details');
		} catch (e: any) {
			throw new NodeOperationError(this.getNode(), e.message);
		}

		const resolved = await resolveSplitDetailsRoute.call(this, itemIndex);

		if (resolved.mode === 'internalUnauth') {
			try {
				return await pagBankInternalSandboxSplitGet.call(this, resolved.url);
			} catch (error: any) {
				const msg = error?.message || 'Request failed';
				throw new NodeOperationError(this.getNode(), `Sandbox split GET failed: ${msg}`);
			}
		}

		return await pagBankConnectRequest.call(
			this,
			'GET',
			'split',
			undefined,
			undefined,
			resolved.splitId,
		);
	}

	private async releaseSplitCustody(this: IExecuteFunctions, itemIndex: number): Promise<any> {
		const connectKey = await getConnectKey.call(this);
		try {
			assertPagBankOnlyOperation(connectKey, 'Release Split Custody');
		} catch (e: any) {
			throw new NodeOperationError(this.getNode(), e.message);
		}

		const raw = this.getNodeParameter('splitId', itemIndex) as string;
		const splitId = normalizeSplitId(raw);
		if (!splitId || !/^SPLI_[A-F0-9-]+$/i.test(splitId)) {
			throw new NodeOperationError(
				this.getNode(),
				'Split ID is required (expected SPLI_… or a SPLIT href containing /splits/SPLI_…)',
			);
		}

		const accountsData = this.getNodeParameter('custodyReleaseAccounts', itemIndex) as any;
		const rows = accountsData?.accountProperties as any[] | undefined;
		if (!rows || !Array.isArray(rows) || rows.length === 0) {
			throw new NodeOperationError(
				this.getNode(),
				'Add at least one account under Custody Release — Account IDs',
			);
		}

		const receivers: { account: { id: string } }[] = [];
		for (const row of rows) {
			const id = (row.accountId || '').toString().trim();
			if (!id) {
				throw new NodeOperationError(this.getNode(), 'Each account entry must have an Account ID');
			}
			receivers.push({ account: { id } });
		}

		const body = { receivers };
		return await pagBankConnectRequest.call(
			this,
			'POST',
			'splitCustodyRelease',
			body,
			undefined,
			splitId,
		);
	}

	private async validateConnectKey(this: IExecuteFunctions, itemIndex: number): Promise<any> {
		const connectKey = await getConnectKey.call(this);
		const validation = await validateConnectKey.call(this as any, connectKey);

		return {
			...validation,
			connectKey: connectKey.substring(0, 10) + '...',
			partner: getPartner(connectKey),
			environment: isSandboxConnectKey(connectKey) ? 'Sandbox' : 'Production',
			validatedAt: new Date().toISOString(),
		};
	}

	private async createCreditCardCharge(this: IExecuteFunctions, itemIndex: number): Promise<any> {
		const connectKey = await getConnectKey.call(this);
		const additionalFields = this.getNodeParameter('additionalFields', itemIndex) as any;
		const referenceId = additionalFields?.referenceId as string;
		const customerName = this.getNodeParameter('customerName', itemIndex) as string;
		const customerEmail = this.getNodeParameter('customerEmail', itemIndex) as string;
		const customerTaxId = this.getNodeParameter('customerTaxId', itemIndex) as string;
		const itemsData = this.getNodeParameter('items', itemIndex) as any;
		const items = parseOrderItems(itemsData);

		if (items.length === 0) {
			throw new NodeOperationError(
				this.getNode(),
				'Add at least one Order Item (Product Name + Amount in cents).',
			);
		}

		const notificationUrl = additionalFields?.notificationUrl as string;
		const cardData = this.getNodeParameter('cardData.card', itemIndex) as any;
		const installments = (additionalFields?.installments as number) || 1;
		const softDescriptor = additionalFields?.softDescriptor as string;

		const orderTotalCents = items.reduce(
			(total: number, item: any) => total + item.unit_amount * item.quantity,
			0,
		);

		if (orderTotalCents <= 0) {
			throw new NodeOperationError(
				this.getNode(),
				'Order total must be greater than zero (Amount in cents).',
			);
		}

		const splitMethod = this.getNodeParameter('splitMethod', itemIndex) as SplitMethod;
		const splitReceiversData = this.getNodeParameter('splitReceivers', itemIndex) as any;
		const splitRows = splitReceiversData?.splitReceiverProperties as any[] | undefined;

		let splitsPayload: ReturnType<typeof buildOrderSplitsPayload>;
		try {
			splitsPayload = buildOrderSplitsPayload(splitMethod, splitRows, orderTotalCents, {
				includeLiable: true,
			});
		} catch (e: any) {
			throw new NodeOperationError(this.getNode(), e.message || 'Invalid split configuration');
		}

		try {
			assertNoSplitForVindi(connectKey, !!splitsPayload);
		} catch (e: any) {
			throw new NodeOperationError(this.getNode(), e.message);
		}

		const nodeInstance = new PagBank();
		const vindi = isVindiKey(connectKey);

		let cardPayload: { encrypted?: string; gateway_token?: string; store?: boolean };
		if (vindi) {
			const gatewayToken = await nodeInstance.tokenizeVindiCardData.call(this, cardData);
			cardPayload = { gateway_token: gatewayToken };
		} else {
			const publicKey = await nodeInstance.getEncryptionPublicKey.call(this);
			const cardToken = await nodeInstance.encryptCardData.call(this, cardData, publicKey);
			cardPayload = { encrypted: cardToken, store: false };
		}

		const paymentMethod: any = {
			type: 'CREDIT_CARD',
			installments: installments,
			capture: true,
			card: cardPayload,
		};

		// soft_descriptor is PagBank-only (configured in Vindi admin for CONVD keys)
		if (!vindi) {
			paymentMethod.soft_descriptor = softDescriptor || 'PagBank';
		}

		const charge: any = {
			description: `Card payment - ${items.map((item: any) => item.name).join(', ')}`,
			amount: {
				value: orderTotalCents,
				currency: 'BRL',
			},
			payment_method: paymentMethod,
		};

		if (splitsPayload) {
			charge.splits = splitsPayload;
		}

		let taxId: string;
		try {
			taxId = assertCustomerTaxId(customerTaxId);
		} catch (e: any) {
			throw new NodeOperationError(this.getNode(), e.message);
		}

		const body: any = {
			customer: {
				name: customerName,
				email: customerEmail,
				tax_id: taxId,
			},
			items: items.map((item: any, index: number) => ({
				reference_id: item.reference_id || defaultItemReferenceId(connectKey, item, index),
				name: item.name,
				quantity: item.quantity,
				unit_amount: item.unit_amount,
			})),
			charges: [charge],
		};

		if (referenceId && referenceId.trim()) {
			body.reference_id = referenceId.trim();
		}

		applyCustomerAddress.call(this, body, itemIndex);

		applyNotificationUrl(body, notificationUrl, connectKey);

		const response = await pagBankConnectRequest.call(this, 'POST', 'orders', body);
		assertCreditCardNotDeclined.call(this, response);
		return response;
	}

	private async getEncryptionPublicKey(this: IExecuteFunctions): Promise<string> {
		const response = await pagBankConnectRequest.call(this, 'POST', 'publicKeys', {
			type: 'card',
		});

		return response.public_key;
	}

	/** Vindi: GET tokenize/config → POST public payment_profiles → gateway_token */
	private async tokenizeVindiCardData(this: IExecuteFunctions, cardData: any): Promise<string> {
		const requiredFields = ['number', 'expMonth', 'expYear', 'securityCode', 'holder'];
		const missing = requiredFields.filter(
			(f) => !cardData?.[f] || cardData[f].toString().trim() === '',
		);
		if (missing.length > 0) {
			throw new NodeOperationError(
				this.getNode(),
				`Missing required card data fields: ${missing.join(', ')}`,
			);
		}

		const config = await pagBankConnectRequest.call(this, 'GET', 'tokenizeConfig');
		const publicApiKey = config.public_api_key || config.publicKey;
		const profilesUrl = config.payment_profiles_url || config.paymentProfilesUrl;

		if (!publicApiKey || !profilesUrl) {
			throw new NodeOperationError(
				this.getNode(),
				'Tokenize config incomplete: missing public_api_key or payment_profiles_url',
			);
		}

		let built;
		try {
			built = buildVindiTokenizeRequest({
				publicApiKey,
				profilesUrl,
				holderName: String(cardData.holder).trim(),
				number: String(cardData.number).replace(/\s/g, ''),
				expMonth: cardData.expMonth,
				expYear: cardData.expYear,
				cvv: String(cardData.securityCode),
			});
		} catch (e: any) {
			throw new NodeOperationError(this.getNode(), e.message || 'Invalid card data for tokenization');
		}

		try {
			const body = await pagBankRawHttpRequest.call(this, {
				method: 'POST',
				url: profilesUrl,
				body: built.requestBody,
				headers: {
					Authorization: built.basicAuthHeader,
				},
			});
			return extractGatewayToken(body);
		} catch (error: any) {
			const responseBody = error.response?.body || error.response?.data || error.cause || {};
			const msg = formatVindiTokenizeError(responseBody);
			throw new NodeOperationError(this.getNode(), msg || error.message || 'Failed to tokenize card');
		}
	}

	private async encryptCardData(this: IExecuteFunctions, cardData: any, publicKey: string): Promise<string> {
		// Map the card data fields to match the parameter names
		const cardInfo: any = {
			number: cardData.number,
			exp_month: cardData.expMonth,
			exp_year: cardData.expYear,
			security_code: cardData.securityCode,
			holder: cardData.holder
		};
		
		// Validate required card data fields
		const requiredFields = ['number', 'exp_month', 'exp_year', 'security_code', 'holder'];
		const missingFields = requiredFields.filter(field => !cardInfo[field] || cardInfo[field].toString().trim() === '');
		
		if (missingFields.length > 0) {
			throw new NodeOperationError(
				this.getNode(), 
				`Missing required card data fields: ${missingFields.join(', ')}`,
				{
					description: 'Please fill in all required card information fields to complete the payment.',
				}
			);
		}
		
		// Validate card number format (basic validation)
		const cardNumber = cardInfo.number.toString().replace(/\s/g, '');
		if (!/^\d{13,19}$/.test(cardNumber)) {
			throw new NodeOperationError(
				this.getNode(), 
				'Invalid card number format',
				{
					description: 'Card number must contain 13-19 digits. Please check the card number and try again.',
				}
			);
		}
		
		// Validate expiration month
		const expMonth = parseInt(cardInfo.exp_month.toString());
		if (expMonth < 1 || expMonth > 12) {
			throw new NodeOperationError(
				this.getNode(), 
				'Invalid expiration month',
				{
					description: 'Month must be between 1 and 12. Please check the expiration month and try again.',
				}
			);
		}
		
		// Validate expiration year
		const expYear = parseInt(cardInfo.exp_year.toString());
		const currentYear = new Date().getFullYear();
		if (expYear < currentYear || expYear > currentYear + 20) {
			throw new NodeOperationError(
				this.getNode(), 
				'Invalid expiration year',
				{
					description: `Year must be between ${currentYear} and ${currentYear + 20}. Please check the expiration year and try again.`,
				}
			);
		}
		
		// Validate security code
		const securityCode = cardInfo.security_code.toString();
		if (!/^\d{3,4}$/.test(securityCode)) {
			throw new NodeOperationError(
				this.getNode(), 
				'Invalid security code',
				{
					description: 'Security code must contain 3 or 4 digits. Please check the CVV/CVC and try again.',
				}
			);
		}
		
		// Validate holder name
		const holder = cardInfo.holder.toString().trim();
		if (holder.length < 2) {
			throw new NodeOperationError(
				this.getNode(), 
				'Invalid card holder name',
				{
					description: 'Name must contain at least 2 characters. Please check the cardholder name and try again.',
				}
			);
		}
		
		try {
			// Use the real PagBank encryption library
			// Logger is optional - pass undefined if not available
			const logger = undefined; // Logger not directly available in IExecuteFunctions context
			const encryptedToken = encryptCard({
				publicKey: publicKey,
				holder: holder,
				number: cardNumber,
				expMonth: expMonth.toString().padStart(2, '0'),
				expYear: expYear.toString(),
				securityCode: securityCode
			}, logger);
			
			return encryptedToken;
			
		} catch (error: any) {
			throw new NodeOperationError(
				this.getNode(), 
				`Failed to encrypt card data: ${error.message}`
			);
		}
	}
}


