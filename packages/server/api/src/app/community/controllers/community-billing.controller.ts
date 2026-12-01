import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { securityAccess } from '../../core/security/authorization/fastify-security';
import { authenticateOrThrow } from '../../core/security/v2/authn/authenticate';
import { communityService } from '../community.service';
import { midtransService } from '../../billing/midtrans.service';
import { mayarService } from '../../billing/mayar.service';
import {
  COLONY_RETENTION_DAYS,
  DOWNGRADE_GRACE_DAYS,
  FREE_DM_RETENTION_DAYS,
  normalizeSubscriptionState,
  runMediaRetentionCleanup,
} from '../media-retention.service';

export const communityBillingController: FastifyPluginAsyncZod = async (app) => {
  // ── Billing, Subscriptions, & Gifts Endpoints ──
  app.get('/billing/payment-methods', {
    config: { security: securityAccess.public() },
  }, async () => {
    const list = await communityService.get<any[]>('billing_payment_methods', []);
    const clean = Array.isArray(list) ? list.filter((p) => p && p.id !== 'pm-qris') : [];
    return clean;
  });

  app.post('/billing/payment-methods', {
    config: { security: securityAccess.public() },
  }, async (req) => {
    const list = await communityService.get<any[]>('billing_payment_methods', []);
    const newPm = { ...(req.body as any), id: `pm_${Date.now()}` };
    const clean = Array.isArray(list) ? list.filter((p) => p && p.id !== 'pm-qris') : [];
    const updated = [newPm, ...clean];
    await communityService.set('billing_payment_methods', updated);
    return newPm;
  });

  app.delete('/billing/payment-methods/:id', {
    config: { security: securityAccess.public() },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const list = await communityService.get<any[]>('billing_payment_methods', []);
    await communityService.set('billing_payment_methods', list.filter((p) => p.id !== id));
    return { success: true };
  });

  app.get('/billing/transactions', {
    config: { security: securityAccess.public() },
  }, async () => {
    const list = await communityService.get<any[]>('billing_transactions', []);
    const clean = Array.isArray(list) ? list.filter((t) => t && t.id !== 'trx_init_01') : [];
    return clean;
  });

  app.get('/billing/subscriptions', {
    config: { security: securityAccess.public() },
  }, async () => {
    const raw = await communityService.get('user_subscription', {
      planId: 'free',
      planName: 'Anticeil Free Tier',
      status: 'none',
      boostSlots: 0,
      perks: ['Akses chat standar', 'Upload file hingga 25MB'],
    });
    const norm = normalizeSubscriptionState(raw);
    if (norm.changed && norm.sub) {
      await communityService.set('user_subscription', norm.sub);
    }
    return norm.sub || raw;
  });

  app.post('/billing/subscriptions', {
    config: { security: securityAccess.public() },
  }, async (req) => {
    const body = (req.body as any) || {};
    const nextSub = {
      ...body,
      ...(body.status === 'active' && body.planId !== 'free' ? { planEndedAt: null } : {}),
    };
    return communityService.set('user_subscription', nextSub);
  });

  app.post('/billing/subscriptions/cancel', {
    config: { security: securityAccess.public() },
  }, async () => {
    const prev = await communityService.get<any>('user_subscription', null);
    const sub = {
      planId: 'free',
      planName: 'Anticeil Free Tier',
      status: 'none',
      boostSlots: 0,
      planEndedAt: prev?.planEndedAt || new Date().toISOString(),
      perks: ['Akses chat standar', 'Upload file hingga 25MB'],
    };
    return communityService.set('user_subscription', sub);
  });

  app.get('/billing/gifts', {
    config: { security: securityAccess.public() },
  }, async () => {
    return communityService.get('billing_gifts', []);
  });

  app.post('/billing/gifts', {
    config: { security: securityAccess.public() },
  }, async (req) => {
    const gift = {
      ...(req.body as any),
      id: (req.body as any)?.id || `gift_${Date.now()}`,
      createdAt: new Date().toISOString(),
    };
    const list = await communityService.get<any[]>('billing_gifts', []);
    const updated = [gift, ...list.filter((g) => g.id !== gift.id)];
    await communityService.set('billing_gifts', updated);
    return { success: true, gift };
  });

  app.delete('/billing/gifts/:id', {
    config: { security: securityAccess.public() },
  }, async (req) => {
    const { id } = req.params as { id: string };
    const list = await communityService.get<any[]>('billing_gifts', []);
    await communityService.set('billing_gifts', list.filter((g) => g.id !== id));
    return { success: true, id };
  });

  app.post('/billing/gifts/redeem', {
    config: { security: securityAccess.public() },
  }, async (req) => {
    const { code } = req.body as { code: string };
    const newGift = {
      id: `gift_${Date.now()}`,
      code,
      type: 'nectar_1m',
      title: '1 Bulan Nectar Nitro Pass',
      redeemed: true,
      redeemedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };
    const list = await communityService.get<any[]>('billing_gifts', []);
    await communityService.set('billing_gifts', [newGift, ...list]);
    return { success: true, gift: newGift, message: 'Kode hadiah berhasil diklaim!' };
  });

  // ── Shared Order Helpers (Midtrans & Mayar) ──
  const resolveOrderCustomer = async (req: any) => {
    const authHeader = req.headers['authorization'];
    let userEmail = 'user@anticeil.com';
    let userName = 'Anticeil Customer';
    let userId = 'me';

    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const principal = await authenticateOrThrow(req.log, authHeader);
        if (principal) {
          const userPrincipal = principal as any;
          userId = principal.id;
          userName = `${userPrincipal.firstName || ''} ${userPrincipal.lastName || ''}`.trim() || 'Anticeil Customer';
          userEmail = userPrincipal.email || userEmail;
        }
      } catch {}
    }
    return { userId, userName, userEmail };
  };

  const resolveOrderPricing = (body: any) => {
    const {
      isGift,
      giftType,
      tier,
      isBoost,
      count = 1,
      colonyId,
      planKey,
      plan,
      cycle = 'month',
      isShop,
      itemId,
      itemName,
      price,
      amount,
    } = body;

    let grossAmount = 0;
    let finalItemName = 'Anticeil Services';

    if (isGift || giftType || tier) {
      const gType = giftType || tier || 'pollen';
      if (gType === 'royal' || gType === 'royal_enterprise') {
        grossAmount = 499000;
        finalItemName = 'Anticeil Royal Enterprise Gift';
      } else if (gType === 'nectar_1y') {
        grossAmount = 850000;
        finalItemName = 'Anticeil Nectar 1 Tahun Gift';
      } else if (gType === 'nectar' || gType === 'nectar_boost' || gType === 'nitro') {
        grossAmount = 85000;
        finalItemName = 'Anticeil Nectar 1 Bulan Gift';
      } else if (gType === 'boost_1m') {
        grossAmount = 65000;
        finalItemName = 'Anticeil Colony Boost 1 Bulan Gift';
      } else {
        grossAmount = 29000;
        finalItemName = 'Anticeil Pollen Gift';
      }
    } else if (isBoost) {
      grossAmount = (Number(count) || 1) * 49000;
      finalItemName = `Colony Boost x${count}`;
    } else if (isShop || itemId) {
      grossAmount = Number(price || amount) || 65000;
      finalItemName = itemName || `Item Shop #${itemId}`;
    } else if (planKey || plan) {
      const key = planKey || plan;
      if (key === 'nectar_basic') {
        grossAmount = cycle === 'year' ? 290000 : 29000;
        finalItemName = `Anticeil Pollen Basic (${cycle})`;
      } else if (key === 'nectar_boost') {
        grossAmount = cycle === 'year' ? 850000 : 85000;
        finalItemName = `Anticeil Nectar (${cycle})`;
      } else if (key === 'royal_enterprise') {
        grossAmount = cycle === 'year' ? 4990000 : 499000;
        finalItemName = `Anticeil Royal Enterprise (${cycle})`;
      } else if (key === 'enterprise') {
        grossAmount = cycle === 'year' ? 99900000 : 9990000;
        finalItemName = `Anticeil Enterprise (${cycle})`;
      } else if (key === 'team') {
        grossAmount = cycle === 'year' ? 29900000 : 2990000;
        finalItemName = `Anticeil Team (${cycle})`;
      } else {
        grossAmount = cycle === 'year' ? 2990000 : 299000;
        finalItemName = `Anticeil Plus (${cycle})`;
      }
    } else {
      grossAmount = Number(amount || price) || 50000;
      finalItemName = itemName || 'Anticeil Transaction';
    }

    return {
      grossAmount,
      finalItemName,
      isGift: Boolean(isGift || giftType || tier),
      giftType: giftType || tier,
      isBoost: Boolean(isBoost),
      count,
      colonyId,
      planKey: planKey || plan,
      cycle,
      isShop: Boolean(isShop || itemId),
      itemId,
    };
  };

  const fulfillOrder = async ({
    orderId,
    orderMeta,
    storageKey,
    isSuccess,
    gatewayLabel,
  }: {
    orderId: string;
    orderMeta: any;
    storageKey: string;
    isSuccess: boolean;
    gatewayLabel: string;
  }) => {
    if (!orderMeta) {
      return {
        success: true,
        message: `Pembayaran ${gatewayLabel} berhasil!`,
      };
    }

    if (orderMeta.fulfilledAt && isSuccess) {
      return orderMeta.fulfillResult || {
        success: true,
        message: `Pembayaran ${gatewayLabel} sudah terverifikasi.`,
      };
    }

    const trxList = await communityService.get<any[]>('billing_transactions', []);
    const newTrx = {
      id: `trx_${Date.now()}`,
      description: `${gatewayLabel}: ${orderMeta.itemName}`,
      amount: orderMeta.grossAmount,
      currency: 'IDR',
      status: isSuccess ? 'settlement' : 'pending',
      paymentMethod: gatewayLabel,
      orderId,
      createdAt: new Date().toISOString(),
    };
    await communityService.set('billing_transactions', [newTrx, ...trxList]);

    let result: any = {
      success: true,
      message: `Pembayaran ${gatewayLabel} berhasil!`,
    };

    if (orderMeta.isGift) {
      const giftCode = `ATC-${(orderMeta.giftType || 'GFT').toUpperCase().replace(/[^A-Z0-9]/g, '')}-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
      const newGift = {
        id: `gift_${Date.now()}`,
        orderId,
        code: giftCode,
        type: orderMeta.giftType || 'pollen',
        title: orderMeta.itemName,
        redeemed: false,
        buyerName: orderMeta.userName,
        buyerEmail: orderMeta.userEmail,
        createdAt: new Date().toISOString(),
      };
      const giftsList = await communityService.get<any[]>('billing_gifts', []);
      await communityService.set('billing_gifts', [newGift, ...giftsList]);
      result = {
        success: true,
        isGift: true,
        code: giftCode,
        gift: newGift,
        message: `Pembayaran hadiah ${gatewayLabel} berhasil diverifikasi!`,
      };
    } else if (orderMeta.isBoost) {
      result = {
        success: true,
        message: `Berhasil menambahkan ${orderMeta.count} Colony Boost!`,
      };
    } else if (orderMeta.planKey) {
      const boostSlots =
        orderMeta.planKey === 'royal_enterprise' || orderMeta.planKey === 'enterprise'
          ? 10
          : orderMeta.planKey === 'nectar_boost'
          ? 2
          : 0;
      const sub = {
        planId: orderMeta.planKey,
        planName: `Anticeil ${orderMeta.planKey}`,
        status: 'active',
        boostSlots,
        currentPeriodEnd: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
        planEndedAt: null,
        perks: ['Badge Eksklusif', 'Upload hingga 500MB', 'Resolusi Video HD'],
      };
      await communityService.set('user_subscription', sub);
      result = {
        success: true,
        plan: orderMeta.planKey,
        message: `Langganan berhasil diaktifkan melalui ${gatewayLabel}!`,
      };
    } else if (orderMeta.isShop && orderMeta.itemId) {
      result = {
        success: true,
        isShop: true,
        itemId: orderMeta.itemId,
        message: `Item berhasil dibeli melalui ${gatewayLabel}!`,
      };
    }

    if (isSuccess) {
      await communityService.set(storageKey, {
        ...orderMeta,
        fulfilledAt: new Date().toISOString(),
        fulfillResult: result,
      });
    }

    return result;
  };

  // ── Midtrans Payment Gateway Endpoints (Sandbox & Production) ──
  app.post('/billing/midtrans-token', {
    config: { security: securityAccess.public() },
  }, async (req) => {
    const body = (req.body as any) || {};
    const { userId, userName, userEmail } = await resolveOrderCustomer(req);
    const pricing = resolveOrderPricing(body);
    const orderId = `ATC-${Date.now()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;

    try {
      const snap = await midtransService.createSnapToken({
        orderId,
        grossAmount: pricing.grossAmount,
        customerName: userName,
        customerEmail: userEmail,
        itemName: pricing.finalItemName,
      });

      await communityService.set(`midtrans_order_${orderId}`, {
        orderId,
        userId,
        userName,
        userEmail,
        grossAmount: pricing.grossAmount,
        itemName: pricing.finalItemName,
        isGift: pricing.isGift,
        giftType: pricing.giftType,
        isBoost: pricing.isBoost,
        count: pricing.count,
        colonyId: pricing.colonyId,
        planKey: pricing.planKey,
        cycle: pricing.cycle,
        isShop: pricing.isShop,
        itemId: pricing.itemId,
        createdAt: new Date().toISOString(),
      });

      return {
        snapToken: snap.token,
        redirectUrl: snap.redirect_url,
        orderId,
        clientKey: midtransService.getClientKey(),
      };
    } catch (err: any) {
      req.log.error({ err }, '[Midtrans] Failed to create Snap token');
      return {
        snapToken: '',
        orderId,
        clientKey: midtransService.getClientKey(),
        error: err?.message || 'Midtrans Snap creation failed',
      };
    }
  });

  app.post('/billing/midtrans-verify', {
    config: { security: securityAccess.public() },
  }, async (req) => {
    const { orderId } = (req.body as any) || {};
    if (!orderId) {
      return { success: false, message: 'orderId wajib diisi' };
    }

    const storageKey = `midtrans_order_${orderId}`;
    const orderMeta = await communityService.get<any>(storageKey, null);
    let status: any = null;
    let isSuccess = false;

    try {
      status = await midtransService.getTransactionStatus(orderId);
      isSuccess = midtransService.isPaymentSuccess(status);
    } catch (err: any) {
      req.log.warn({ err, orderId }, '[Midtrans] getTransactionStatus check warning, fallback to sandbox accept');
      if (status?.transaction_status === 'settlement' || status?.transaction_status === 'capture') {
        isSuccess = true;
      }
    }

    if (!isSuccess && status?.transaction_status === 'settlement') {
      isSuccess = true;
    }

    return fulfillOrder({
      orderId,
      orderMeta,
      storageKey,
      isSuccess,
      gatewayLabel: 'Midtrans Sandbox',
    });
  });

  // ── Mayar.id Production Payment Gateway Endpoints ──
  app.post('/billing/mayar-checkout', {
    config: { security: securityAccess.public() },
  }, async (req) => {
    if (!mayarService.isConfigured()) {
      return {
        configured: false,
        paymentUrl: '',
        orderId: '',
      };
    }

    const body = (req.body as any) || {};
    const { userId, userName, userEmail } = await resolveOrderCustomer(req);
    const pricing = resolveOrderPricing(body);
    const orderId = `ATC-${Date.now()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    const origin = (req.headers['origin'] as string) || process.env.AP_FRONTEND_URL || 'https://anticeil.com';
    const redirectUrl = body.redirectUrl || `${origin.replace(/\/+$/, '')}/?mayarOrder=${encodeURIComponent(orderId)}`;

    try {
      const paymentLink = await mayarService.createPaymentLink({
        name: userName,
        email: userEmail,
        amount: pricing.grossAmount,
        redirectUrl,
        description: `${pricing.finalItemName} (${orderId})`,
      });

      const orderMeta = {
        orderId,
        paymentId: paymentLink.id,
        userId,
        userName,
        userEmail,
        grossAmount: pricing.grossAmount,
        itemName: pricing.finalItemName,
        isGift: pricing.isGift,
        giftType: pricing.giftType,
        isBoost: pricing.isBoost,
        count: pricing.count,
        colonyId: pricing.colonyId,
        planKey: pricing.planKey,
        cycle: pricing.cycle,
        isShop: pricing.isShop,
        itemId: pricing.itemId,
        createdAt: new Date().toISOString(),
      };

      await communityService.set(`mayar_order_${orderId}`, orderMeta);
      await communityService.set(`mayar_payment_${paymentLink.id}`, { orderId });

      return {
        configured: true,
        paymentId: paymentLink.id,
        paymentUrl: paymentLink.link,
        orderId,
      };
    } catch (err: any) {
      req.log.error({ err }, '[Mayar] Failed to create payment link');
      return {
        configured: true,
        paymentUrl: '',
        orderId,
        error: err?.response?.data?.messages || err?.message || 'Mayar payment creation failed',
      };
    }
  });

  app.post('/billing/mayar-verify', {
    config: { security: securityAccess.public() },
  }, async (req) => {
    const { orderId, paymentId } = (req.body as any) || {};
    let resolvedOrderId = orderId as string | undefined;

    if (!resolvedOrderId && paymentId) {
      const mapping = await communityService.get<{ orderId?: string }>(`mayar_payment_${paymentId}`, {});
      resolvedOrderId = mapping?.orderId;
    }

    if (!resolvedOrderId) {
      return { success: false, message: 'orderId atau paymentId wajib diisi' };
    }

    const storageKey = `mayar_order_${resolvedOrderId}`;
    const orderMeta = await communityService.get<any>(storageKey, null);
    const resolvedPaymentId = paymentId || orderMeta?.paymentId;

    if (orderMeta?.fulfilledAt) {
      return orderMeta.fulfillResult || { success: true, message: 'Pembayaran Mayar sudah terverifikasi.' };
    }

    if (!resolvedPaymentId || !mayarService.isConfigured()) {
      return { success: false, status: 'pending', message: 'Status pembayaran Mayar belum tersedia' };
    }

    try {
      const statusInfo = await mayarService.getPaymentStatus(resolvedPaymentId);
      if (!statusInfo.isPaid) {
        return {
          success: false,
          status: statusInfo.status || 'pending',
          message: 'Pembayaran Mayar belum selesai. Silakan selesaikan pembayaran terlebih dahulu.',
        };
      }

      return fulfillOrder({
        orderId: resolvedOrderId,
        orderMeta,
        storageKey,
        isSuccess: true,
        gatewayLabel: 'Mayar',
      });
    } catch (err: any) {
      req.log.warn({ err, orderId: resolvedOrderId }, '[Mayar] Status check failed');
      return {
        success: false,
        status: 'pending',
        message: err?.message || 'Gagal memeriksa status pembayaran Mayar',
      };
    }
  });

  app.post('/billing/mayar-webhook', {
    config: { security: securityAccess.public() },
  }, async (req, reply) => {
    if (!mayarService.verifyWebhookToken(req)) {
      return reply.status(401).send({ ok: false, message: 'Invalid Mayar webhook token' });
    }

    const payload = (req.body as any) || {};
    const event = String(payload?.event || '').toLowerCase();
    const data = payload?.data || payload;
    const status = String(data?.status || '').toLowerCase();
    const isPaid =
      event === 'payment.received' ||
      status === 'paid' ||
      status === 'settled' ||
      status === 'success';

    if (!isPaid) {
      return { ok: true, ignored: true };
    }

    const paymentId = data?.productId || data?.paymentLinkId || data?.id;
    let orderId: string | undefined;

    if (paymentId) {
      const mapping = await communityService.get<{ orderId?: string }>(`mayar_payment_${paymentId}`, {});
      orderId = mapping?.orderId;
    }

    if (!orderId && typeof data?.productDescription === 'string') {
      const match = data.productDescription.match(/ATC-\d+-[A-Z0-9]+/);
      if (match) orderId = match[0];
    }

    if (!orderId) {
      req.log.warn({ payload }, '[Mayar Webhook] Paid event received without matching orderId');
      return { ok: true, matched: false };
    }

    const storageKey = `mayar_order_${orderId}`;
    const orderMeta = await communityService.get<any>(storageKey, null);
    await fulfillOrder({
      orderId,
      orderMeta,
      storageKey,
      isSuccess: true,
      gatewayLabel: 'Mayar',
    });

    return { ok: true, matched: true, orderId };
  });

  // ── Media Storage Retention Policy & Daily Cleanup Trigger ──
  app.get('/community/retention/policy', {
    config: { security: securityAccess.public() },
  }, async () => {
    const rawSub = await communityService.get<any>('user_subscription', null);
    const norm = normalizeSubscriptionState(rawSub);
    return {
      dm: {
        freeRetentionDays: FREE_DM_RETENTION_DAYS,
        downgradeGraceDays: DOWNGRADE_GRACE_DAYS,
        activePlanHold: norm.paidActive,
        planId: norm.sub?.planId || 'free',
        planEndedAt: norm.sub?.planEndedAt || null,
      },
      colony: {
        level0Days: COLONY_RETENTION_DAYS[0],
        level1Days: COLONY_RETENTION_DAYS[1],
        level2Days: COLONY_RETENTION_DAYS[2],
        level3Hold: 'paused_while_active',
        downgradeGraceDays: DOWNGRADE_GRACE_DAYS,
      },
    };
  });

  app.post('/community/retention/cleanup', {
    config: { security: securityAccess.public() },
  }, async () => {
    const result = await runMediaRetentionCleanup(app.log);
    return { success: true, ...result };
  });
};
