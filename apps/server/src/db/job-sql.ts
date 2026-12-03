/**
 * SQL expressions over `jobs.params` that have an index (migration 15, OPT-11). SQLite uses an expression index only
 * when the query names the same expression, so the migration and every query take them from here.
 */

/** The job a helper job (thumbnail, conversion, bake, cover, ...) was made from. */
export const JOB_PARENT_ID = "json_extract(params, '$.meta.parent_id')";

/** The job is shown in lists (not a hidden helper job). */
export const JOB_NOT_HIDDEN = "COALESCE(json_extract(params, '$.meta.hidden'), 0) != 1";
