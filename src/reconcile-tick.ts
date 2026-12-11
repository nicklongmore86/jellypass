import type { AccessService } from './access-service.js';
import type { HouseholdRequests } from './household-requests.js';

/** Keep an unavailable Kids policy store from skipping the rest of an ordinary tick. */
export async function reconcileTick(service: Pick<AccessService, 'reconcileKidsPolicies' | 'reconcileAll'>, backfillRequests: (signal: AbortSignal) => Promise<void>, requests: Pick<HouseholdRequests, 'refresh'> | undefined, signal: AbortSignal): Promise<void> {
  await service.reconcileKidsPolicies().catch((error: unknown) => {
    if (signal.aborted) return;
    console.error(JSON.stringify({ level: 'error', message: 'Kids policy reconciliation failed', detail: error instanceof Error ? error.message : String(error) }));
  });
  if (signal.aborted) return;
  await backfillRequests(signal);
  if (signal.aborted) return;
  await requests?.refresh({ signal });
  if (signal.aborted) return;
  await service.reconcileAll({ dueOnly: true, signal }).catch((error: unknown) => {
    if (signal.aborted) return;
    console.error(JSON.stringify({
      level: 'error',
      message: 'scheduled reconciliation failed',
      detail: error instanceof Error ? error.message : String(error),
    }));
  });
}
