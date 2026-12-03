/**
 * The fit estimator lives in `@moonpie/shared` (`packages/shared/src/fit.ts`, with the formula and its calibration),
 * so the web UI and its mock judge exactly as the server does. Re-exported here for the server's modules.
 */
export { KV_BYTES, classifyFit, estimateVram, fitHardwareOf, fitModelOf, judgeFit, maxContextFor, vramMbFor } from '@moonpie/shared';
export type { FitEstimate, FitGpu, FitHardware, FitModel, FitOptions, FitVerdict, FitVerdictKind, KvCacheType } from '@moonpie/shared';
