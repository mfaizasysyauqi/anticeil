import jwt from 'jsonwebtoken';

export interface LiveKitTokenOptions {
  roomName: string;
  identity: string;
  name: string;
  metadata?: string;
  canPublish?: boolean;
  canSubscribe?: boolean;
  canPublishData?: boolean;
  ttlSeconds?: number;
}

class LiveKitService {
  private getConfig() {
    const url = (process.env.LIVEKIT_URL || '').trim();
    const apiKey = (process.env.LIVEKIT_API_KEY || '').trim();
    const apiSecret = (process.env.LIVEKIT_API_SECRET || '').trim();

    return {
      url,
      apiKey,
      apiSecret,
      isConfigured: Boolean(url && apiKey && apiSecret),
    };
  }

  isConfigured(): boolean {
    return this.getConfig().isConfigured;
  }

  getPublicUrl(): string {
    return this.getConfig().url;
  }

  createRoomToken(options: LiveKitTokenOptions): string {
    const { apiKey, apiSecret, isConfigured } = this.getConfig();
    if (!isConfigured) {
      throw new Error('LiveKit is not configured');
    }

    const now = Math.floor(Date.now() / 1000);
    const ttl = options.ttlSeconds ?? 6 * 3600;

    return jwt.sign(
      {
        iss: apiKey,
        sub: options.identity,
        nbf: now - 5,
        exp: now + ttl,
        name: options.name,
        ...(options.metadata ? { metadata: options.metadata } : {}),
        video: {
          roomJoin: true,
          room: options.roomName,
          canPublish: options.canPublish ?? true,
          canSubscribe: options.canSubscribe ?? true,
          canPublishData: options.canPublishData ?? true,
        },
      },
      apiSecret,
      { algorithm: 'HS256' }
    );
  }
}

export const livekitService = new LiveKitService();
