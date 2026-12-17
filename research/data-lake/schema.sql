CREATE TABLE IF NOT EXISTS lake_meta (
  id INTEGER PRIMARY KEY,
  train_start_ms BIGINT NOT NULL,
  validation_start_ms BIGINT NOT NULL,
  holdout_start_ms BIGINT NOT NULL,
  holdout_end_ms BIGINT NOT NULL,
  holdout_unlocked BOOLEAN NOT NULL,
  manifest_sha256 VARCHAR
);

CREATE TABLE IF NOT EXISTS symbol_asset_epochs (
  symbol VARCHAR NOT NULL,
  effective_from_ms BIGINT NOT NULL,
  effective_to_ms BIGINT NOT NULL,
  asset_id VARCHAR NOT NULL,
  PRIMARY KEY (symbol, effective_from_ms)
);

CREATE TABLE IF NOT EXISTS symbol_perp_map (
  perp_symbol VARCHAR NOT NULL,
  effective_from_ms BIGINT NOT NULL,
  effective_to_ms BIGINT NOT NULL,
  spot_symbol VARCHAR NOT NULL,
  price_divisor DOUBLE NOT NULL,
  PRIMARY KEY (perp_symbol, effective_from_ms)
);

CREATE TABLE IF NOT EXISTS spot_klines (
  symbol VARCHAR NOT NULL,
  interval VARCHAR NOT NULL,
  open_time_ms BIGINT NOT NULL,
  close_time_ms BIGINT NOT NULL,
  open DOUBLE NOT NULL,
  high DOUBLE NOT NULL,
  low DOUBLE NOT NULL,
  close DOUBLE NOT NULL,
  volume DOUBLE NOT NULL,
  quote_volume DOUBLE NOT NULL,
  trade_count BIGINT NOT NULL,
  taker_buy_volume DOUBLE,
  taker_buy_quote_volume DOUBLE,
  source_file VARCHAR NOT NULL,
  PRIMARY KEY (symbol, interval, open_time_ms)
);

CREATE TABLE IF NOT EXISTS perp_klines (
  symbol VARCHAR NOT NULL,
  interval VARCHAR NOT NULL,
  open_time_ms BIGINT NOT NULL,
  close_time_ms BIGINT NOT NULL,
  open DOUBLE NOT NULL,
  high DOUBLE NOT NULL,
  low DOUBLE NOT NULL,
  close DOUBLE NOT NULL,
  volume DOUBLE NOT NULL,
  quote_volume DOUBLE NOT NULL,
  trade_count BIGINT NOT NULL,
  taker_buy_volume DOUBLE,
  taker_buy_quote_volume DOUBLE,
  source_file VARCHAR NOT NULL,
  PRIMARY KEY (symbol, interval, open_time_ms)
);

CREATE TABLE IF NOT EXISTS funding_rates (
  symbol VARCHAR NOT NULL,
  calc_time_ms BIGINT NOT NULL,
  settlement_slot_ms BIGINT NOT NULL,
  funding_interval_hours INTEGER NOT NULL,
  last_funding_rate DOUBLE NOT NULL,
  source_file VARCHAR NOT NULL,
  PRIMARY KEY (symbol, settlement_slot_ms)
);

CREATE TABLE IF NOT EXISTS oi_metrics_raw (
  symbol VARCHAR NOT NULL,
  create_time_ms BIGINT NOT NULL,
  sum_open_interest DOUBLE,
  sum_open_interest_value DOUBLE,
  count_toptrader_long_short_ratio DOUBLE,
  sum_toptrader_long_short_ratio DOUBLE,
  count_long_short_ratio DOUBLE,
  sum_taker_long_short_vol_ratio DOUBLE,
  source_file VARCHAR NOT NULL,
  PRIMARY KEY (symbol, create_time_ms)
);

CREATE TABLE IF NOT EXISTS oi_metrics (
  symbol VARCHAR NOT NULL,
  interval VARCHAR NOT NULL,
  open_time_ms BIGINT NOT NULL,
  close_time_ms BIGINT NOT NULL,
  oi_last_create_time_ms BIGINT NOT NULL,
  sum_open_interest DOUBLE,
  sum_open_interest_value DOUBLE,
  count_toptrader_long_short_ratio DOUBLE,
  sum_toptrader_long_short_ratio DOUBLE,
  count_long_short_ratio DOUBLE,
  sum_taker_long_short_vol_ratio DOUBLE,
  PRIMARY KEY (symbol, interval, open_time_ms, close_time_ms)
);

CREATE TABLE IF NOT EXISTS universe_membership (
  as_of_month VARCHAR NOT NULL,
  symbol VARCHAR NOT NULL,
  effective_from_ms BIGINT NOT NULL,
  effective_to_ms BIGINT NOT NULL,
  asset_id VARCHAR NOT NULL,
  trailing_30d_quote_vol_usdt DOUBLE NOT NULL,
  listed_at_ms BIGINT NOT NULL,
  status VARCHAR NOT NULL,
  alias_of VARCHAR,
  PRIMARY KEY (as_of_month, symbol, effective_from_ms)
);

CREATE TABLE IF NOT EXISTS ingest_anomalies (
  dataset VARCHAR NOT NULL,
  symbol VARCHAR NOT NULL,
  interval VARCHAR,
  event_time_ms BIGINT,
  code VARCHAR NOT NULL,
  detail VARCHAR NOT NULL,
  source_file VARCHAR NOT NULL
);

CREATE OR REPLACE VIEW aligned_4h_panel AS
WITH meta AS (
  SELECT
    COALESCE(MAX(holdout_unlocked), FALSE) AS holdout_unlocked,
    COALESCE(MIN(train_start_ms), 0) AS train_start_ms,
    COALESCE(MIN(validation_start_ms), 0) AS validation_start_ms,
    COALESCE(MIN(holdout_start_ms), 0) AS holdout_start_ms,
    CASE
      WHEN COALESCE(MAX(holdout_unlocked), FALSE)
        THEN COALESCE(MIN(holdout_end_ms), 0)
      ELSE COALESCE(MIN(holdout_start_ms), 0)
    END AS effective_end_ms
  FROM lake_meta
),
p_norm AS (
  SELECT
    COALESCE(pm.spot_symbol, p.symbol) AS symbol,
    p.open_time_ms,
    p.close_time_ms,
    p.open / COALESCE(pm.price_divisor, 1.0) AS open,
    p.high / COALESCE(pm.price_divisor, 1.0) AS high,
    p.low / COALESCE(pm.price_divisor, 1.0) AS low,
    p.close / COALESCE(pm.price_divisor, 1.0) AS close,
    p.volume * COALESCE(pm.price_divisor, 1.0) AS volume,
    p.quote_volume
  FROM perp_klines p
  LEFT JOIN symbol_perp_map pm
    ON pm.perp_symbol = p.symbol
   AND p.open_time_ms >= pm.effective_from_ms
   AND p.open_time_ms < pm.effective_to_ms
  WHERE p.interval = '4h'
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY COALESCE(pm.spot_symbol, p.symbol), p.open_time_ms, p.close_time_ms
    ORDER BY CASE WHEN pm.perp_symbol IS NOT NULL THEN 0 ELSE 1 END, p.symbol
  ) = 1
),
f_norm AS (
  SELECT
    COALESCE(pm.spot_symbol, f.symbol) AS symbol,
    f.calc_time_ms,
    f.settlement_slot_ms,
    f.funding_interval_hours,
    f.last_funding_rate
  FROM funding_rates f
  LEFT JOIN symbol_perp_map pm
    ON pm.perp_symbol = f.symbol
   AND f.settlement_slot_ms >= pm.effective_from_ms
   AND f.settlement_slot_ms < pm.effective_to_ms
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY COALESCE(pm.spot_symbol, f.symbol), f.settlement_slot_ms
    ORDER BY CASE WHEN pm.perp_symbol IS NOT NULL THEN 0 ELSE 1 END, f.symbol
  ) = 1
),
oi_norm AS (
  SELECT
    COALESCE(pm.spot_symbol, oi.symbol) AS symbol,
    oi.open_time_ms,
    oi.close_time_ms,
    oi.oi_last_create_time_ms,
    oi.sum_open_interest * COALESCE(pm.price_divisor, 1.0) AS sum_open_interest,
    oi.sum_open_interest_value,
    oi.count_toptrader_long_short_ratio,
    oi.sum_toptrader_long_short_ratio,
    oi.count_long_short_ratio,
    oi.sum_taker_long_short_vol_ratio
  FROM oi_metrics oi
  LEFT JOIN symbol_perp_map pm
    ON pm.perp_symbol = oi.symbol
   AND oi.open_time_ms >= pm.effective_from_ms
   AND oi.open_time_ms < pm.effective_to_ms
  WHERE oi.interval = '4h'
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY COALESCE(pm.spot_symbol, oi.symbol), oi.open_time_ms, oi.close_time_ms
    ORDER BY CASE WHEN pm.perp_symbol IS NOT NULL THEN 0 ELSE 1 END, oi.symbol
  ) = 1
),
bars AS (
  SELECT
    COALESCE(s.symbol, p.symbol) AS symbol,
    '4h' AS interval,
    COALESCE(s.open_time_ms, p.open_time_ms) AS open_time_ms,
    COALESCE(s.close_time_ms, p.close_time_ms) AS close_time_ms,
    COALESCE(s.close_time_ms, p.close_time_ms) AS event_at_ms,
    s.open AS spot_open,
    s.high AS spot_high,
    s.low AS spot_low,
    s.close AS spot_close,
    s.volume AS spot_volume,
    s.quote_volume AS spot_quote_volume,
    CASE WHEN p.close_time_ms IS NOT NULL AND p.close_time_ms <= COALESCE(s.close_time_ms, p.close_time_ms) THEN p.open ELSE NULL END AS perp_open,
    CASE WHEN p.close_time_ms IS NOT NULL AND p.close_time_ms <= COALESCE(s.close_time_ms, p.close_time_ms) THEN p.high ELSE NULL END AS perp_high,
    CASE WHEN p.close_time_ms IS NOT NULL AND p.close_time_ms <= COALESCE(s.close_time_ms, p.close_time_ms) THEN p.low ELSE NULL END AS perp_low,
    CASE WHEN p.close_time_ms IS NOT NULL AND p.close_time_ms <= COALESCE(s.close_time_ms, p.close_time_ms) THEN p.close ELSE NULL END AS perp_close,
    CASE WHEN p.close_time_ms IS NOT NULL AND p.close_time_ms <= COALESCE(s.close_time_ms, p.close_time_ms) THEN p.volume ELSE NULL END AS perp_volume,
    CASE WHEN p.close_time_ms IS NOT NULL AND p.close_time_ms <= COALESCE(s.close_time_ms, p.close_time_ms) THEN p.quote_volume ELSE NULL END AS perp_quote_volume
  FROM (SELECT * FROM spot_klines WHERE interval = '4h') s
  FULL OUTER JOIN p_norm p
    ON s.symbol = p.symbol
   AND s.open_time_ms = p.open_time_ms
   AND s.close_time_ms = p.close_time_ms
)
SELECT
  b.symbol,
  b.interval,
  b.open_time_ms,
  b.close_time_ms,
  b.event_at_ms,
  b.spot_open,
  b.spot_high,
  b.spot_low,
  b.spot_close,
  b.spot_volume,
  b.spot_quote_volume,
  b.perp_open,
  b.perp_high,
  b.perp_low,
  b.perp_close,
  b.perp_volume,
  b.perp_quote_volume,
  fund.funding_calc_time_ms,
  fund.funding_settlement_slot_ms,
  fund.funding_interval_hours,
  fund.funding_rate,
  fund_bar.funding_settled_in_bar,
  oi.oi_last_create_time_ms,
  oi.sum_open_interest,
  oi.sum_open_interest_value,
  oi.count_toptrader_long_short_ratio,
  oi.sum_toptrader_long_short_ratio,
  oi.count_long_short_ratio,
  oi.sum_taker_long_short_vol_ratio,
  CASE
    WHEN b.spot_close IS NOT NULL AND b.spot_close > 0 AND b.perp_close IS NOT NULL
      THEN (b.perp_close - b.spot_close) / b.spot_close
    ELSE NULL
  END AS basis,
  btc.close AS btc_spot_close,
  CASE
    WHEN b.spot_close IS NOT NULL AND btc.close IS NOT NULL AND btc.close > 0
      THEN b.spot_close / btc.close
    ELSE NULL
  END AS alt_btc_close,
  COALESCE(ae.asset_id, u.asset_id, b.symbol) AS asset_id,
  u.status AS universe_status,
  u.listed_at_ms AS listed_at_ms,
  CASE
    WHEN b.open_time_ms >= m.holdout_start_ms THEN 'LOCKED_HOLDOUT'
    WHEN b.open_time_ms >= m.validation_start_ms THEN 'VALIDATION'
    ELSE 'TRAIN'
  END AS split_name
FROM bars b
CROSS JOIN meta m
LEFT JOIN symbol_asset_epochs ae
  ON ae.symbol = b.symbol
 AND b.close_time_ms >= ae.effective_from_ms
 AND b.close_time_ms < ae.effective_to_ms
LEFT JOIN universe_membership u
  ON u.symbol = b.symbol
 AND b.close_time_ms >= u.effective_from_ms
 AND b.close_time_ms < u.effective_to_ms
LEFT JOIN LATERAL (
  SELECT
    f.calc_time_ms AS funding_calc_time_ms,
    f.settlement_slot_ms AS funding_settlement_slot_ms,
    f.funding_interval_hours,
    f.last_funding_rate AS funding_rate
  FROM f_norm f
  WHERE f.symbol = b.symbol
    AND f.settlement_slot_ms <= b.close_time_ms
    AND f.calc_time_ms <= b.close_time_ms
    AND f.settlement_slot_ms >= b.close_time_ms - 28800000
    AND f.settlement_slot_ms < m.effective_end_ms
    AND f.calc_time_ms < m.effective_end_ms
  ORDER BY f.settlement_slot_ms DESC, f.calc_time_ms DESC
  LIMIT 1
) fund ON TRUE
LEFT JOIN LATERAL (
  WITH in_bar AS (
    SELECT
      f2.settlement_slot_ms,
      f2.funding_interval_hours,
      f2.last_funding_rate,
      LAG(f2.settlement_slot_ms) OVER (ORDER BY f2.settlement_slot_ms) AS prev_slot_ms
    FROM f_norm f2
    WHERE f2.symbol = b.symbol
      AND f2.settlement_slot_ms >= b.open_time_ms
      AND f2.settlement_slot_ms <= b.close_time_ms
      AND f2.calc_time_ms <= b.close_time_ms
      AND f2.settlement_slot_ms < m.effective_end_ms
      AND f2.calc_time_ms < m.effective_end_ms
  )
  SELECT
    CASE
      WHEN COUNT(*) > 0
       AND MIN(settlement_slot_ms) - ARG_MIN(funding_interval_hours, settlement_slot_ms) * 3600000 < b.open_time_ms
       AND MAX(settlement_slot_ms) + ARG_MAX(funding_interval_hours, settlement_slot_ms) * 3600000 > b.close_time_ms
       AND SUM(CASE WHEN prev_slot_ms IS NOT NULL AND settlement_slot_ms - prev_slot_ms > funding_interval_hours * 3600000 THEN 1 ELSE 0 END) = 0
      THEN SUM(last_funding_rate)
      ELSE NULL
    END AS funding_settled_in_bar
  FROM in_bar
) fund_bar ON TRUE
LEFT JOIN oi_norm oi
  ON oi.symbol = b.symbol
 AND oi.open_time_ms = b.open_time_ms
 AND oi.close_time_ms = b.close_time_ms
 AND oi.oi_last_create_time_ms > b.open_time_ms
 AND oi.oi_last_create_time_ms <= b.close_time_ms
 AND oi.oi_last_create_time_ms < m.effective_end_ms
LEFT JOIN spot_klines btc
  ON btc.symbol = 'BTCUSDT'
 AND btc.interval = '4h'
 AND btc.open_time_ms = b.open_time_ms
 AND btc.close_time_ms <= b.close_time_ms
 AND btc.close_time_ms < m.effective_end_ms
WHERE b.open_time_ms >= m.train_start_ms
  AND b.open_time_ms < m.effective_end_ms
  AND b.close_time_ms < m.effective_end_ms;

CREATE OR REPLACE VIEW aligned_1d_warmup_panel AS
WITH meta AS (
  SELECT
    COALESCE(MAX(holdout_unlocked), FALSE) AS holdout_unlocked,
    COALESCE(MIN(train_start_ms), 0) AS train_start_ms,
    COALESCE(MIN(validation_start_ms), 0) AS validation_start_ms,
    COALESCE(MIN(holdout_start_ms), 0) AS holdout_start_ms,
    CASE
      WHEN COALESCE(MAX(holdout_unlocked), FALSE)
        THEN COALESCE(MIN(holdout_end_ms), 0)
      ELSE COALESCE(MIN(holdout_start_ms), 0)
    END AS effective_end_ms
  FROM lake_meta
),
p_norm AS (
  SELECT
    COALESCE(pm.spot_symbol, p.symbol) AS symbol,
    p.open_time_ms,
    p.close_time_ms,
    p.open / COALESCE(pm.price_divisor, 1.0) AS open,
    p.high / COALESCE(pm.price_divisor, 1.0) AS high,
    p.low / COALESCE(pm.price_divisor, 1.0) AS low,
    p.close / COALESCE(pm.price_divisor, 1.0) AS close,
    p.volume * COALESCE(pm.price_divisor, 1.0) AS volume,
    p.quote_volume
  FROM perp_klines p
  LEFT JOIN symbol_perp_map pm
    ON pm.perp_symbol = p.symbol
   AND p.open_time_ms >= pm.effective_from_ms
   AND p.open_time_ms < pm.effective_to_ms
  WHERE p.interval = '1d'
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY COALESCE(pm.spot_symbol, p.symbol), p.open_time_ms, p.close_time_ms
    ORDER BY CASE WHEN pm.perp_symbol IS NOT NULL THEN 0 ELSE 1 END, p.symbol
  ) = 1
),
f_norm AS (
  SELECT
    COALESCE(pm.spot_symbol, f.symbol) AS symbol,
    f.calc_time_ms,
    f.settlement_slot_ms,
    f.funding_interval_hours,
    f.last_funding_rate
  FROM funding_rates f
  LEFT JOIN symbol_perp_map pm
    ON pm.perp_symbol = f.symbol
   AND f.settlement_slot_ms >= pm.effective_from_ms
   AND f.settlement_slot_ms < pm.effective_to_ms
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY COALESCE(pm.spot_symbol, f.symbol), f.settlement_slot_ms
    ORDER BY CASE WHEN pm.perp_symbol IS NOT NULL THEN 0 ELSE 1 END, f.symbol
  ) = 1
),
oi_norm AS (
  SELECT
    COALESCE(pm.spot_symbol, oi.symbol) AS symbol,
    oi.open_time_ms,
    oi.close_time_ms,
    oi.oi_last_create_time_ms,
    oi.sum_open_interest * COALESCE(pm.price_divisor, 1.0) AS sum_open_interest,
    oi.sum_open_interest_value,
    oi.count_toptrader_long_short_ratio,
    oi.sum_toptrader_long_short_ratio,
    oi.count_long_short_ratio,
    oi.sum_taker_long_short_vol_ratio
  FROM oi_metrics oi
  LEFT JOIN symbol_perp_map pm
    ON pm.perp_symbol = oi.symbol
   AND oi.open_time_ms >= pm.effective_from_ms
   AND oi.open_time_ms < pm.effective_to_ms
  WHERE oi.interval = '1d'
  QUALIFY ROW_NUMBER() OVER (
    PARTITION BY COALESCE(pm.spot_symbol, oi.symbol), oi.open_time_ms, oi.close_time_ms
    ORDER BY CASE WHEN pm.perp_symbol IS NOT NULL THEN 0 ELSE 1 END, oi.symbol
  ) = 1
),
bars AS (
  SELECT
    COALESCE(s.symbol, p.symbol) AS symbol,
    '1d' AS interval,
    COALESCE(s.open_time_ms, p.open_time_ms) AS open_time_ms,
    COALESCE(s.close_time_ms, p.close_time_ms) AS close_time_ms,
    COALESCE(s.close_time_ms, p.close_time_ms) AS event_at_ms,
    s.open AS spot_open,
    s.high AS spot_high,
    s.low AS spot_low,
    s.close AS spot_close,
    s.volume AS spot_volume,
    s.quote_volume AS spot_quote_volume,
    CASE WHEN p.close_time_ms IS NOT NULL AND p.close_time_ms <= COALESCE(s.close_time_ms, p.close_time_ms) THEN p.open ELSE NULL END AS perp_open,
    CASE WHEN p.close_time_ms IS NOT NULL AND p.close_time_ms <= COALESCE(s.close_time_ms, p.close_time_ms) THEN p.high ELSE NULL END AS perp_high,
    CASE WHEN p.close_time_ms IS NOT NULL AND p.close_time_ms <= COALESCE(s.close_time_ms, p.close_time_ms) THEN p.low ELSE NULL END AS perp_low,
    CASE WHEN p.close_time_ms IS NOT NULL AND p.close_time_ms <= COALESCE(s.close_time_ms, p.close_time_ms) THEN p.close ELSE NULL END AS perp_close,
    CASE WHEN p.close_time_ms IS NOT NULL AND p.close_time_ms <= COALESCE(s.close_time_ms, p.close_time_ms) THEN p.volume ELSE NULL END AS perp_volume,
    CASE WHEN p.close_time_ms IS NOT NULL AND p.close_time_ms <= COALESCE(s.close_time_ms, p.close_time_ms) THEN p.quote_volume ELSE NULL END AS perp_quote_volume
  FROM (SELECT * FROM spot_klines WHERE interval = '1d') s
  FULL OUTER JOIN p_norm p
    ON s.symbol = p.symbol
   AND s.open_time_ms = p.open_time_ms
   AND s.close_time_ms = p.close_time_ms
)
SELECT
  b.symbol,
  b.interval,
  b.open_time_ms,
  b.close_time_ms,
  b.event_at_ms,
  b.spot_open,
  b.spot_high,
  b.spot_low,
  b.spot_close,
  b.spot_volume,
  b.spot_quote_volume,
  b.perp_open,
  b.perp_high,
  b.perp_low,
  b.perp_close,
  b.perp_volume,
  b.perp_quote_volume,
  fund.funding_calc_time_ms,
  fund.funding_settlement_slot_ms,
  fund.funding_interval_hours,
  fund.funding_rate,
  fund_bar.funding_settled_in_bar,
  oi.oi_last_create_time_ms,
  oi.sum_open_interest,
  oi.sum_open_interest_value,
  oi.count_toptrader_long_short_ratio,
  oi.sum_toptrader_long_short_ratio,
  oi.count_long_short_ratio,
  oi.sum_taker_long_short_vol_ratio,
  CASE
    WHEN b.spot_close IS NOT NULL AND b.spot_close > 0 AND b.perp_close IS NOT NULL
      THEN (b.perp_close - b.spot_close) / b.spot_close
    ELSE NULL
  END AS basis,
  btc.close AS btc_spot_close,
  CASE
    WHEN b.spot_close IS NOT NULL AND btc.close IS NOT NULL AND btc.close > 0
      THEN b.spot_close / btc.close
    ELSE NULL
  END AS alt_btc_close,
  COALESCE(ae.asset_id, u.asset_id, b.symbol) AS asset_id,
  u.status AS universe_status,
  u.listed_at_ms AS listed_at_ms,
  CASE
    WHEN b.open_time_ms < m.train_start_ms THEN 'WARMUP'
    WHEN b.open_time_ms >= m.holdout_start_ms THEN 'LOCKED_HOLDOUT'
    WHEN b.open_time_ms >= m.validation_start_ms THEN 'VALIDATION'
    ELSE 'TRAIN'
  END AS split_name
FROM bars b
CROSS JOIN meta m
LEFT JOIN symbol_asset_epochs ae
  ON ae.symbol = b.symbol
 AND b.close_time_ms >= ae.effective_from_ms
 AND b.close_time_ms < ae.effective_to_ms
LEFT JOIN universe_membership u
  ON u.symbol = b.symbol
 AND b.close_time_ms >= u.effective_from_ms
 AND b.close_time_ms < u.effective_to_ms
LEFT JOIN LATERAL (
  SELECT
    f.calc_time_ms AS funding_calc_time_ms,
    f.settlement_slot_ms AS funding_settlement_slot_ms,
    f.funding_interval_hours,
    f.last_funding_rate AS funding_rate
  FROM f_norm f
  WHERE f.symbol = b.symbol
    AND f.settlement_slot_ms <= b.close_time_ms
    AND f.calc_time_ms <= b.close_time_ms
    AND f.settlement_slot_ms >= b.close_time_ms - 28800000
    AND f.settlement_slot_ms < m.effective_end_ms
    AND f.calc_time_ms < m.effective_end_ms
  ORDER BY f.settlement_slot_ms DESC, f.calc_time_ms DESC
  LIMIT 1
) fund ON TRUE
LEFT JOIN LATERAL (
  WITH in_bar AS (
    SELECT
      f2.settlement_slot_ms,
      f2.funding_interval_hours,
      f2.last_funding_rate,
      LAG(f2.settlement_slot_ms) OVER (ORDER BY f2.settlement_slot_ms) AS prev_slot_ms
    FROM f_norm f2
    WHERE f2.symbol = b.symbol
      AND f2.settlement_slot_ms >= b.open_time_ms
      AND f2.settlement_slot_ms <= b.close_time_ms
      AND f2.calc_time_ms <= b.close_time_ms
      AND f2.settlement_slot_ms < m.effective_end_ms
      AND f2.calc_time_ms < m.effective_end_ms
  )
  SELECT
    CASE
      WHEN COUNT(*) > 0
       AND MIN(settlement_slot_ms) - ARG_MIN(funding_interval_hours, settlement_slot_ms) * 3600000 < b.open_time_ms
       AND MAX(settlement_slot_ms) + ARG_MAX(funding_interval_hours, settlement_slot_ms) * 3600000 > b.close_time_ms
       AND SUM(CASE WHEN prev_slot_ms IS NOT NULL AND settlement_slot_ms - prev_slot_ms > funding_interval_hours * 3600000 THEN 1 ELSE 0 END) = 0
      THEN SUM(last_funding_rate)
      ELSE NULL
    END AS funding_settled_in_bar
  FROM in_bar
) fund_bar ON TRUE
LEFT JOIN oi_norm oi
  ON oi.symbol = b.symbol
 AND oi.open_time_ms = b.open_time_ms
 AND oi.close_time_ms = b.close_time_ms
 AND oi.oi_last_create_time_ms > b.open_time_ms
 AND oi.oi_last_create_time_ms <= b.close_time_ms
 AND oi.oi_last_create_time_ms < m.effective_end_ms
LEFT JOIN spot_klines btc
  ON btc.symbol = 'BTCUSDT'
 AND btc.interval = '1d'
 AND btc.open_time_ms = b.open_time_ms
 AND btc.close_time_ms <= b.close_time_ms
 AND btc.close_time_ms < m.effective_end_ms
WHERE b.open_time_ms < m.effective_end_ms
  AND b.close_time_ms < m.effective_end_ms;

CREATE OR REPLACE VIEW aligned_1d_panel AS
SELECT *
FROM aligned_1d_warmup_panel
WHERE split_name <> 'WARMUP';
