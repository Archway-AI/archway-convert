-- Partial index supporting O(distinct holdout variants) loose index scan in refreshExperimentLift.
create index if not exists idx_convert_exposures_holdout_variants
  on convert.experiment_exposures (tenant_id, experiment_key, variant_key)
  where is_holdout;
