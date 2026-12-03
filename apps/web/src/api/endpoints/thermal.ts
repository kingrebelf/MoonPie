/** Thermals, fans and quiet hours (`/api/thermal*`): the governor's live state, the profile override and the BIOS fan profile. */
import { THERMAL_ROUTES } from '@moonpie/shared';
import type { BiosThermalValue, ThermalOverrideRequest, ThermalStatus } from '@moonpie/shared';
import { del, get, post, put } from './core';
import type { CallOptions } from './core';

export { THERMAL_ROUTES };

export const thermal = {
  /** GPU temperatures and limits, fans, BMC temperatures, the active profile and the BIOS fan profile (`monitor:read`). */
  status: (o?: CallOptions) => get<ThermalStatus>(THERMAL_ROUTES.status, o),
  /** Use a profile now (for `minutes`, or until the next quiet-hours change), or `profile: null` to drop the override. Owner only. */
  override: (body: ThermalOverrideRequest) => put<ThermalStatus>(THERMAL_ROUTES.override, body),
  /** Ask the helper to read the BIOS fan profile again. Owner only. */
  biosRefresh: () => post<ThermalStatus>(THERMAL_ROUTES.biosRefresh, {}),
  /** Stage a BIOS fan profile; it applies at the next reboot. Owner only. */
  biosStage: (value: BiosThermalValue) => post<ThermalStatus>(THERMAL_ROUTES.biosStage, { value, acknowledge: true }),
  /** Withdraw a staged BIOS fan profile. Owner only. */
  biosWithdraw: () => del<ThermalStatus>(THERMAL_ROUTES.biosStage),
  /** Reboot the machine to apply a staged profile. `confirm` must be `THERMAL_REBOOT_PHRASE`. Owner only, and only when allowed. */
  reboot: (confirm: string) => post<{ accepted: boolean }>(THERMAL_ROUTES.reboot, { confirm }),
};
