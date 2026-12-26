# Historical options snapshot archive

The offline research tools need point-in-time option quotes, not reconstructed or
forward-filled marks. `options_dataset.py` provides the first ingestion boundary:
it validates a supplied CSV, writes a normalized CSV, and writes a SHA-256 manifest.

## Required columns

| Column | Meaning |
| --- | --- |
| `timestamp` | UTC time the snapshot represents |
| `source_timestamp` | UTC timestamp supplied by the data provider |
| `source`, `exchange` | Provenance and exchange identifier |
| `underlying`, `contract_id` | Stable underlying and point-in-time contract identity |
| `expiry`, `strike`, `option_type` | Contract terms; option type is CE or PE |
| `lot_size` | Lot size effective for this contract at this time |
| `underlying_close` | Synchronized underlying mark |
| `bid`, `ask`, `volume`, `oi`, `iv`, `delta` | Observed option quote and market fields |

Optional `gamma`, `theta`, and `vega` columns are retained when supplied.
Missing optional Greeks are not synthesized.

## Run

```sh
python research/options_dataset.py \
  --csv data/raw/options.csv \
  --output data/archive/options-normalized.csv \
  --max-source-lag-seconds 60
```

The command emits a manifest beside the archive with schema version, row counts,
rejection diagnostics, instrument/source coverage, timestamp range, file size,
and SHA-256 digest. Rejection counts are non-exclusive because one row can violate
multiple checks.

## Collection requirements before production research

- Obtain data through an appropriately licensed provider; this tool is not a collector.
- Preserve raw provider payloads, provider timestamps, ingestion timestamps, and
  immutable source identifiers separately from normalized data.
- Maintain effective-dated contract masters and lot sizes; never apply today's lot
  size to historical contracts.
- Capture synchronized bid/ask, volume, OI, IV, Greeks, underlying marks, and
  expiry/settlement records. Track gaps and provider outages explicitly.
- Configure exchange-specific expiry and settlement rules before expiry backtests.
- Keep separate datasets and reports for each underlying family and instrument.
- Do not promote results from underlying-price labels as evidence of option-premium
  profitability.

This archive validator is research-only. It does not fetch data, call Upstox, alter
Quantum Core, create paper positions, authorize a broker, or submit orders.
