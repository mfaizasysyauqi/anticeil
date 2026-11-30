import { FastifyPluginAsync } from 'fastify';
import { communityController } from './community.controller';
import { DAY_MS, runMediaRetentionCleanup } from './media-retention.service';

export const communityModule: FastifyPluginAsync = async (app) => {
  await app.register(communityController, { prefix: '/v1' });

  // Daily media retention cleanup (Active-Plan Hold & Colony Boost tiers)
  const runCleanup = () => {
    void runMediaRetentionCleanup(app.log).catch((err) => {
      app.log.warn({ err }, 'Daily community media retention cleanup failed');
    });
  };

  const initialTimer = setTimeout(runCleanup, 60_000);
  initialTimer.unref();

  const dailyTimer = setInterval(runCleanup, DAY_MS);
  dailyTimer.unref();

  app.addHook('onClose', async () => {
    clearTimeout(initialTimer);
    clearInterval(dailyTimer);
  });
};
