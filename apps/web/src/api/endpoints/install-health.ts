/** Model install health (`/api/pool/install-health*`, owner/admin): what each model worker has on disk, and its self-check. */
import { INSTALL_HEALTH_ROUTES } from '@moonpie/shared';
import type { InstallHealthReport, InstallHealthWorker } from '@moonpie/shared';
import { get, path, post } from './core';
import type { CallOptions } from './core';

export { INSTALL_HEALTH_ROUTES };

export const installHealth = {
  /** Every worker: installed or not, what is missing, the last self-check. Runs nothing. */
  list: (o?: CallOptions) => get<InstallHealthReport>(INSTALL_HEALTH_ROUTES.list, o),
  /** Run one worker's self-check (CPU only, a minute or two at most) and wait for the answer. */
  check: (id: string, o?: CallOptions) => post<InstallHealthWorker>(path(INSTALL_HEALTH_ROUTES.checkOne, { id }), {}, o),
  /** Start the self-check of every installed worker; answers at once (poll `list`). */
  checkAll: () => post<InstallHealthReport>(INSTALL_HEALTH_ROUTES.checkAll, {}),
};
