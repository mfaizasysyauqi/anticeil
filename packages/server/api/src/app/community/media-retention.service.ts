import fs from 'node:fs';
import path from 'node:path';
import { FastifyBaseLogger } from 'fastify';
import { s3Helper } from '../file/s3-helper';
import { communityService } from './community.service';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const FREE_DM_RETENTION_DAYS = 90;
export const DOWNGRADE_GRACE_DAYS = 90;

export const COLONY_RETENTION_DAYS: Record<number, number> = {
  0: 90,
  1: 180,
  2: 365,
};

const MEDIA_ATTACHMENT_TYPES = new Set([
  'image',
  'video',
  'audio',
  'voice-note',
  'file',
]);

const PAID_DM_PLANS = new Set([
  'pollen',
  'nectar',
  'royal',
  'nitro',
  'nitro_basic',
  'pro',
  'enterprise',
]);

export interface RetentionAttachment {
  type: string;
  url: string;
  name?: string;
  size?: string;
  s3Key?: string;
  uploadedAt?: string;
  retentionPaused?: boolean;
  expiresAt?: string | null;
  expired?: boolean;
  expiredAt?: string;
  [key: string]: any;
}

export interface RetentionContext {
  isDm: boolean;
  dmPaidActive: boolean;
  dmPlanEndedAt?: string | null;
  boostTier: number;
  boostDowngradedAt?: string | null;
  nowMs: number;
}

export function extractS3KeyFromAttachment(att: RetentionAttachment): string | null {
  if (att.s3Key) return att.s3Key;
  if (!att.url || typeof att.url !== 'string') return null;

  const marker = '/api/v1/community/media/';
  const idx = att.url.indexOf(marker);
  if (idx !== -1) {
    try {
      return decodeURIComponent(att.url.slice(idx + marker.length));
    } catch {
      return att.url.slice(idx + marker.length);
    }
  }

  const cdnIdx = att.url.indexOf('community/media/');
  if (cdnIdx !== -1) {
    return att.url.slice(cdnIdx);
  }

  return null;
}

export function isDmPaidPlanActive(sub: any, nowMs = Date.now()): boolean {
  if (!sub || sub.status !== 'active') return false;
  const planId = String(sub.planId || '').toLowerCase();
  if (!PAID_DM_PLANS.has(planId)) return false;
  if (sub.currentPeriodEnd) {
    const endMs = new Date(sub.currentPeriodEnd).getTime();
    if (!Number.isNaN(endMs) && endMs <= nowMs) {
      return false;
    }
  }
  return true;
}

export function normalizeSubscriptionState(sub: any, nowMs = Date.now()): {
  sub: any;
  changed: boolean;
  paidActive: boolean;
} {
  if (!sub) {
    return { sub: null, changed: false, paidActive: false };
  }
  const planId = String(sub.planId || 'free').toLowerCase();
  if (sub.status === 'active' && PAID_DM_PLANS.has(planId) && sub.currentPeriodEnd) {
    const endMs = new Date(sub.currentPeriodEnd).getTime();
    if (!Number.isNaN(endMs) && endMs <= nowMs) {
      const downgraded = {
        ...sub,
        planId: 'free',
        planName: 'Anticeil Free Tier',
        status: 'expired',
        boostSlots: 0,
        planEndedAt: sub.planEndedAt || sub.currentPeriodEnd,
        perks: ['Akses chat standar', 'Upload file hingga 25MB'],
      };
      return { sub: downgraded, changed: true, paidActive: false };
    }
  }

  return {
    sub,
    changed: false,
    paidActive: isDmPaidPlanActive(sub, nowMs),
  };
}

export function reconcileAttachmentRetention(
  att: RetentionAttachment,
  ctx: RetentionContext,
): { attachment: RetentionAttachment; changed: boolean; shouldDelete: boolean } {
  if (!att || !MEDIA_ATTACHMENT_TYPES.has(att.type) || att.expired) {
    return { attachment: att, changed: false, shouldDelete: false };
  }

  const { isDm, dmPaidActive, dmPlanEndedAt, boostTier, boostDowngradedAt, nowMs } = ctx;
  const uploadedAtIso = att.uploadedAt || new Date(nowMs).toISOString();
  const parsedUpload = new Date(uploadedAtIso).getTime();
  const uploadedAtMs = Number.isNaN(parsedUpload) ? nowMs : parsedUpload;
  const s3Key = extractS3KeyFromAttachment(att);

  let nextPaused = Boolean(att.retentionPaused);
  let nextExpiresAt: string | null = att.expiresAt ?? null;

  if (isDm) {
    if (dmPaidActive) {
      nextPaused = true;
      nextExpiresAt = null;
    } else {
      if (att.retentionPaused) {
        const endMs = dmPlanEndedAt ? new Date(dmPlanEndedAt).getTime() : nowMs;
        const baseMs = Number.isNaN(endMs) ? nowMs : endMs;
        nextExpiresAt = new Date(baseMs + DOWNGRADE_GRACE_DAYS * DAY_MS).toISOString();
      } else if (!nextExpiresAt) {
        nextExpiresAt = new Date(uploadedAtMs + FREE_DM_RETENTION_DAYS * DAY_MS).toISOString();
      }
      nextPaused = false;
    }
  } else {
    if (boostTier >= 3) {
      nextPaused = true;
      nextExpiresAt = null;
    } else {
      const tierDays = COLONY_RETENTION_DAYS[boostTier] ?? FREE_DM_RETENTION_DAYS;
      const tierExpiresMs = uploadedAtMs + tierDays * DAY_MS;

      if (att.retentionPaused || boostDowngradedAt) {
        const downgradeMs = boostDowngradedAt ? new Date(boostDowngradedAt).getTime() : nowMs;
        const graceMs = (Number.isNaN(downgradeMs) ? nowMs : downgradeMs) + DOWNGRADE_GRACE_DAYS * DAY_MS;
        nextExpiresAt = new Date(Math.max(tierExpiresMs, graceMs)).toISOString();
      } else if (!nextExpiresAt) {
        nextExpiresAt = new Date(tierExpiresMs).toISOString();
      } else {
        const existingMs = new Date(nextExpiresAt).getTime();
        if (Number.isNaN(existingMs) || tierExpiresMs > existingMs) {
          nextExpiresAt = new Date(tierExpiresMs).toISOString();
        }
      }
      nextPaused = false;
    }
  }

  const expiresMs = nextExpiresAt ? new Date(nextExpiresAt).getTime() : null;
  const shouldDelete = !nextPaused && expiresMs !== null && !Number.isNaN(expiresMs) && nowMs >= expiresMs;

  const updated: RetentionAttachment = {
    ...att,
    ...(s3Key ? { s3Key } : {}),
    uploadedAt: uploadedAtIso,
    retentionPaused: nextPaused,
    expiresAt: nextExpiresAt,
  };

  const changed =
    updated.s3Key !== att.s3Key ||
    updated.uploadedAt !== att.uploadedAt ||
    updated.retentionPaused !== att.retentionPaused ||
    updated.expiresAt !== att.expiresAt;

  return { attachment: updated, changed, shouldDelete };
}

export async function stampAttachmentsOnCreate(
  channelId: string,
  attachments: RetentionAttachment[],
  nowMs = Date.now(),
): Promise<RetentionAttachment[]> {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];

  const isDm = channelId.startsWith('dm-');
  let dmPaidActive = false;
  let dmPlanEndedAt: string | null = null;
  let boostTier = 0;
  let boostDowngradedAt: string | null = null;

  if (isDm) {
    const rawSub = await communityService.get<any>('user_subscription', null);
    const norm = normalizeSubscriptionState(rawSub, nowMs);
    if (norm.changed && norm.sub) {
      await communityService.set('user_subscription', norm.sub);
    }
    dmPaidActive = norm.paidActive;
    dmPlanEndedAt = norm.sub?.planEndedAt ?? null;
  } else {
    const colony = await findColonyForChannel(channelId);
    if (colony) {
      boostTier = Number(colony.boostTier || 0);
      boostDowngradedAt = colony.boostDowngradedAt ?? null;
    }
  }

  return attachments.map((att) =>
    reconcileAttachmentRetention(att, {
      isDm,
      dmPaidActive,
      dmPlanEndedAt,
      boostTier,
      boostDowngradedAt,
      nowMs,
    }).attachment,
  );
}

async function findColonyForChannel(channelId: string): Promise<any | null> {
  const colonies = await communityService.get<any[]>('community_colonies', []);
  for (const colony of colonies) {
    const channels = await communityService.get<any[]>(`colony_channels_${colony.id}`, []);
    if (channels.some((ch) => ch.id === channelId)) {
      return colony;
    }
  }
  return null;
}

async function deleteStoredMediaObject(s3Key: string, log: FastifyBaseLogger): Promise<void> {
  try {
    await s3Helper(log).deleteFiles([s3Key]);
  } catch (err) {
    log.warn({ err, s3Key }, 'R2 deleteFiles failed during retention cleanup');
  }

  // Also remove local fallback file if present
  try {
    const mediaDir = path.resolve(process.cwd(), 'cache', 'media');
    const localFileName = s3Key.replace(/[\/\\]/g, '_');
    const localPath = path.join(mediaDir, localFileName);
    if (fs.existsSync(localPath)) {
      fs.unlinkSync(localPath);
    }
  } catch (err) {
    log.warn({ err, s3Key }, 'Local fallback file unlink failed during retention cleanup');
  }
}

export interface RetentionCleanupResult {
  channelsScanned: number;
  messagesUpdated: number;
  attachmentsUpdated: number;
  filesExpiredAndDeleted: number;
  dmPaidActive: boolean;
}

export async function runMediaRetentionCleanup(
  log: FastifyBaseLogger,
  nowMs = Date.now(),
): Promise<RetentionCleanupResult> {
  const rawSub = await communityService.get<any>('user_subscription', null);
  const norm = normalizeSubscriptionState(rawSub, nowMs);
  if (norm.changed && norm.sub) {
    await communityService.set('user_subscription', norm.sub);
  }
  const dmPaidActive = norm.paidActive;
  const dmPlanEndedAt: string | null = norm.sub?.planEndedAt ?? null;

  // Map channelId -> colony
  const channelToColony = new Map<string, any>();
  const colonies = await communityService.get<any[]>('community_colonies', []);
  for (const colony of colonies) {
    const channels = await communityService.get<any[]>(`colony_channels_${colony.id}`, []);
    for (const ch of channels) {
      if (ch?.id) channelToColony.set(ch.id, colony);
    }
  }

  const messageKeys = await communityService.listKeysByPrefix('colony_messages_');
  const nowIso = new Date(nowMs).toISOString();

  let channelsScanned = 0;
  let messagesUpdated = 0;
  let attachmentsUpdated = 0;
  let filesExpiredAndDeleted = 0;

  for (const key of messageKeys) {
    const channelId = key.slice('colony_messages_'.length);
    const messages = await communityService.get<any[]>(key, []);
    if (!Array.isArray(messages) || messages.length === 0) continue;

    channelsScanned += 1;
    const isDm = channelId.startsWith('dm-');
    const colony = isDm ? null : channelToColony.get(channelId);
    const boostTier = colony ? Number(colony.boostTier || 0) : 0;
    const boostDowngradedAt = colony?.boostDowngradedAt ?? null;

    let channelChanged = false;
    const nextMessages = [];

    for (const msg of messages) {
      if (!msg?.attachments || !Array.isArray(msg.attachments) || msg.attachments.length === 0) {
        nextMessages.push(msg);
        continue;
      }

      let msgChanged = false;
      const nextAttachments: RetentionAttachment[] = [];

      for (const att of msg.attachments) {
        const res = reconcileAttachmentRetention(att, {
          isDm,
          dmPaidActive,
          dmPlanEndedAt,
          boostTier,
          boostDowngradedAt,
          nowMs,
        });

        if (res.shouldDelete) {
          const s3Key = extractS3KeyFromAttachment(res.attachment);
          if (s3Key) {
            await deleteStoredMediaObject(s3Key, log);
          }
          nextAttachments.push({
            ...res.attachment,
            url: '',
            expired: true,
            expiredAt: nowIso,
            retentionPaused: false,
          });
          msgChanged = true;
          filesExpiredAndDeleted += 1;
        } else {
          nextAttachments.push(res.attachment);
          if (res.changed) {
            msgChanged = true;
            attachmentsUpdated += 1;
          }
        }
      }

      if (msgChanged) {
        channelChanged = true;
        messagesUpdated += 1;
        nextMessages.push({ ...msg, attachments: nextAttachments });
      } else {
        nextMessages.push(msg);
      }
    }

    if (channelChanged) {
      await communityService.set(key, nextMessages);
    }
  }

  log.info(
    {
      channelsScanned,
      messagesUpdated,
      attachmentsUpdated,
      filesExpiredAndDeleted,
      dmPaidActive,
    },
    'Completed community media retention cleanup',
  );

  return {
    channelsScanned,
    messagesUpdated,
    attachmentsUpdated,
    filesExpiredAndDeleted,
    dmPaidActive,
  };
}
