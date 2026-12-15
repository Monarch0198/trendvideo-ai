// Offline only: print one guarded statement for an authorized human to review.
// Never connect to D1, fetch from the provider, accept a secret or create a task.
import { epochSeconds } from '../src/sql-time.mjs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const identifier = /^[a-zA-Z0-9_-]{1,128}$/;
export function reconciliationSql({ action, order, attempt, task, ticket, verified }) {
  if (!verified || ![order, attempt, ticket].every(v => typeof v === 'string' && identifier.test(v))) {
    throw new Error('Provide verified order, attempt and internal ticket identifiers.');
  }
  const base = `id = '${order}' AND status = 'generating'
    AND payment_provider = 'robokassa' AND generation_task_id IS NULL`;
  const audit = `reconciled_at = datetime('now'), reconciliation_ref = '${ticket}',
    updated_at = datetime('now')`;
  if (action === 'attach' && typeof task === 'string' && identifier.test(task)) {
    const guard = attempt === 'legacy'
      ? `generation_attempt_id IS NULL AND generation_phase IS NULL
    AND ${epochSeconds('updated_at')} <= unixepoch() - 900`
      : `generation_attempt_id = '${attempt}' AND generation_phase = 'submitting'
    AND ${epochSeconds('submission_started_at')} <= unixepoch() - 900`;
    return `UPDATE orders SET generation_task_id = '${task}', generation_phase = 'reconciled',
    photo_key_until = NULL, ${audit}
  WHERE ${base} AND ${guard}
    AND NOT EXISTS (SELECT 1 FROM orders WHERE generation_task_id = '${task}')
  RETURNING id, status, generation_phase, reconciliation_ref;`;
  }
  if (action === 'release-preparing' && attempt !== 'legacy' && task === undefined) {
    // Invalidates the previous worker's conditional preparing -> submitting write.
    return `UPDATE orders SET status = 'paid', generation_phase = NULL,
    generation_attempt_id = NULL, generation_started_at = NULL, ${audit}
  WHERE ${base} AND generation_attempt_id = '${attempt}'
    AND generation_phase = 'preparing' AND submission_started_at IS NULL
    AND ${epochSeconds('generation_started_at')} <= unixepoch() - 900
  RETURNING id, status, generation_phase, reconciliation_ref;`;
  }
  throw new Error('Only attach with a confirmed task or release-preparing is permitted.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    action: { type: 'string' }, order: { type: 'string' }, attempt: { type: 'string' },
    task: { type: 'string' }, ticket: { type: 'string' }, verified: { type: 'boolean' }
  } });
  console.log(reconciliationSql(values));
}
