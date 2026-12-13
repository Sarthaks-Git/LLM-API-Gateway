// Two kinds of health check, a standard pattern in deployments:
//
//   GET /health  → liveness:  "is the process alive?" Always 200 if we can answer.
//                  If this fails, the platform should RESTART the server.
//   GET /ready   → readiness: "can we serve real traffic right now?"
//                  Checks MongoDB and Redis. 503 if either is down, so a load
//                  balancer stops sending traffic here, but no restart is needed:
//                  the databases may come back on their own.
import { Router } from 'express';

/**
 * @param {Record<string, () => boolean>} checks e.g. { mongo: isMongoReady, redis: isRedisReady }
 */
export function healthRouter(checks) {
  const router = Router();

  router.get('/health', (req, res) => {
    res.json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()) });
  });

  router.get('/ready', (req, res) => {
    const results = Object.fromEntries(
      Object.entries(checks).map(([name, check]) => [name, check() ? 'up' : 'down']),
    );
    const allUp = Object.values(results).every((s) => s === 'up');
    res.status(allUp ? 200 : 503).json({ status: allUp ? 'ready' : 'not_ready', checks: results });
  });

  return router;
}
