import { Router } from 'express';
import { asyncHandler } from '../util.js';
import { checkRelayKey, completeJob, relayConfigured, takeNextJob } from '../relay.js';

/**
 * Endpoints for the receipt relay phone (deploy/relay/relay.mjs). Every call
 * carries the shared secret in the x-relay-key header.
 */
const router = Router();

router.use((req, res, next) => {
  if (!relayConfigured()) return res.status(404).json({ error: 'Relay is not enabled on this server.' });
  if (!checkRelayKey(req.get('x-relay-key'))) return res.status(401).json({ error: 'Bad relay key.' });
  return next();
});

// Long-poll: answers with the next receipt link, or 204 after ~25s without one.
router.get(
  '/next',
  asyncHandler(async (req, res) => {
    let gone = false;
    req.on('close', () => {
      gone = true;
    });
    const job = await takeNextJob(Number(req.query.wait) || 25_000);
    if (!job) return res.status(204).end();
    if (gone) return undefined; // the job times out and the deposit is re-checked
    return res.json(job);
  }),
);

router.post(
  '/result/:id',
  asyncHandler(async (req, res) => {
    const { ok, status, body, error } = req.body || {};
    const accepted = completeJob(req.params.id, { ok: Boolean(ok), status, body, error });
    res.json({ accepted });
  }),
);

export default router;
