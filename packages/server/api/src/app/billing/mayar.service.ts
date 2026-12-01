import axios from 'axios';
import { FastifyRequest } from 'fastify';

export interface MayarPaymentInput {
    name: string;
    email: string;
    amount: number;
    mobile?: string;
    redirectUrl: string;
    description: string;
    expiredAt?: string;
}

export interface MayarPaymentLinkResult {
    id: string;
    transactionId?: string;
    link: string;
}

class MayarService {
    private getConfig() {
        const apiKey = (process.env.MAYAR_API_KEY || '').trim();
        const baseUrl = (process.env.MAYAR_BASE_URL || 'https://api.mayar.id/hl/v1').replace(/\/+$/, '');
        const webhookToken = (process.env.MAYAR_WEBHOOK_TOKEN || '').trim();

        return {
            apiKey,
            baseUrl,
            webhookToken,
            isConfigured: apiKey.length > 0,
        };
    }

    isConfigured(): boolean {
        return this.getConfig().isConfigured;
    }

    async createPaymentLink(input: MayarPaymentInput): Promise<MayarPaymentLinkResult> {
        const config = this.getConfig();
        if (!config.isConfigured) {
            throw new Error('Mayar API key is not configured');
        }

        const expiredAt =
            input.expiredAt ||
            new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

        const response = await axios.post(
            `${config.baseUrl}/payment/create`,
            {
                name: input.name,
                email: input.email,
                amount: Math.round(input.amount),
                mobile: input.mobile || '080000000000',
                redirectUrl: input.redirectUrl,
                description: input.description,
                expiredAt,
            },
            {
                headers: {
                    Authorization: `Bearer ${config.apiKey}`,
                    'Content-Type': 'application/json',
                },
                timeout: 15000,
            }
        );

        const data = response.data?.data ?? response.data;
        const id = data?.id || data?.paymentLinkId;
        const link = data?.link || data?.paymentUrl;

        if (!id || !link) {
            throw new Error('Invalid response from Mayar payment/create');
        }

        return {
            id: String(id),
            transactionId: data?.transactionId ? String(data.transactionId) : undefined,
            link: String(link),
        };
    }

    async getPaymentStatus(paymentId: string): Promise<{ status: string; isPaid: boolean; raw: any }> {
        const config = this.getConfig();
        if (!config.isConfigured) {
            throw new Error('Mayar API key is not configured');
        }

        const response = await axios.get(`${config.baseUrl}/payment/${encodeURIComponent(paymentId)}`, {
            headers: {
                Authorization: `Bearer ${config.apiKey}`,
            },
            timeout: 15000,
        });

        const data = response.data?.data ?? response.data;
        const status = String(data?.status || '').toLowerCase();
        const isPaid = status === 'paid' || status === 'settled' || status === 'success';

        return { status, isPaid, raw: data };
    }

    verifyWebhookToken(req: FastifyRequest): boolean {
        const { webhookToken } = this.getConfig();
        if (!webhookToken) {
            return true;
        }
        const headerToken =
            (req.headers['x-callback-token'] as string | undefined) ||
            (req.headers['x-mayar-token'] as string | undefined) ||
            (req.headers['authorization'] as string | undefined)?.replace(/^Bearer\s+/i, '');
        return headerToken === webhookToken;
    }
}

export const mayarService = new MayarService();
