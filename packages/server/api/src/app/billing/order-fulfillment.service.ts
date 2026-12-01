import { communityService } from '../community/community.service';

export function resolveOrderPricing(body: any) {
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
}

export async function fulfillBillingOrder({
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
}) {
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
}
