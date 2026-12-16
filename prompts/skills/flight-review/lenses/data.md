# Lens: data

dbt models, SQL, and warehouse schemas. Follow every `ref()` and `source()` of each changed model upstream and find its downstream consumers; the files are the source of truth (`target/manifest.json` may be stale). Check:
- grain across models: matches the model's name and purpose; joins neither fan out nor silently deduplicate; `UNNEST` joins don't drop rows with empty arrays; counts are of the entity the metric counts, not of rows; the declared key is unique at that grain;
- lineage and contracts: column drops, renames, type or grain changes that break consumers; `schema.yml` or contract columns drifting from the SQL output; orphaned `ref()`s; hardcoded tables where a source belongs; layer-inverting dependencies;
- materialization: fits role and scale; incremental models have a correct strategy, `unique_key`, and incremental filter; large facts partition or cluster on common filters;
- cost: filters that prevent partition pruning (bounds from a join or subquery instead of literals or parameters), scans repeated per item, rows pulled into application memory to filter there;
- tests: every new or changed model tests its key at its grain: `unique` + `not_null` on a single key, or `unique_combination_of_columns` plus `not_null` on every component of a composite key (combination uniqueness alone accepts NULL components); relationships to parents; business rules where they guard correctness;
- dimensional modelling: facts hold measures and keys, dimensions are denormalized, surrogate keys use the repository's generator, SCD handling where history matters, conformed dimensions reused;
- nulls: filters, joins, and `NOT IN`/`<>` predicates that drop NULL rows, deliberately or not; `COALESCE` or default values that hide missing data; fallbacks keyed on nullability that treat a legitimate NULL or sentinel as a missing lookup (key them on row presence); `CASE` over values that can grow with no `ELSE`; aggregates whose result changes when NULLs are present;
- time semantics: current vs historical vs cumulative vs point-in-time logic matches the model's purpose; history resolved through a current-state dimension or a mutable identifier instead of stable keys or the effective-dated record; window and effective-date boundaries (inclusive/exclusive, gaps, overlaps); time zones and date truncation consistent across joined models;
- documentation: model and key column descriptions present and consistent across models.
NEVER run dbt or warehouse queries.
