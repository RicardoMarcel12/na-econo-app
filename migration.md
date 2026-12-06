# NA Econo — Initial data load migration log

This file is maintained by `scripts/load_initial_data.sh`.
Use `sh scripts/load_initial_data.sh --status` to inspect, plain run to resume,
and `--restart` to truncate and load from scratch.

<!-- RUN-STATE:BEGIN -->
- status: completed
- mode: restart
- csv: 20261120-initial-dataload.csv
- csv_sha256: 59270ab13f540a788e85a756b20bd63a72dd6528e5a2c3c4feeafb25f1797669
- started_at: 2026-11-21T01:25:23.250Z
- updated_at: 2026-11-21T01:25:55.826Z
- current_phase: done
- last_data_row: 57
- note: Restart requested: tables truncated.
<!-- RUN-STATE:END -->

<!-- PHASES:BEGIN -->
| # | Phase | Target | Status | Rows | Last row | Updated |
|---:|---|---|---|---:|---:|---|
| 1 | catalogo_estatus | catalogo_estatus | done | 7 | 0 | 2026-11-21T01:25:23.304Z |
| 2 | horarios | horarios | done | 6 | 0 | 2026-11-21T01:25:23.306Z |
| 3 | instructores | instructores | done | 5 | 0 | 2026-11-21T01:25:23.309Z |
| 4 | grupos | grupos | done | 12 | 0 | 2026-11-21T01:25:23.312Z |
| 5 | miembros | miembros | done | 57 | 57 | 2026-11-21T01:25:23.330Z |
| 6 | cuotas_membresia | cuotas_membresia | done | 114 | 114 | 2026-11-21T01:25:55.807Z |
| 7 | reporte_mora | reporte_mora | done | 46 | 46 | 2026-11-21T01:25:55.820Z |
| 8 | finalize | sequences + verification | done | 10 | 0 | 2026-11-21T01:25:55.826Z |
<!-- PHASES:END -->

<!-- DUI-MAP:BEGIN -->
| Data row | Original DUI | Stored DUI (surrogate) |
|---:|---|---|
| 4 | (vacío) | 99000004-4 |
| 11 | (vacío) | 99000011-1 |
| 12 | (vacío) | 99000012-2 |
| 22 | sin documento | 99000022-2 |
| 50 | (vacío) | 99000050-0 |
| 51 | (vacío) | 99000051-1 |
| 53 | 9411-290301-101-8 | 99000053-3 |
<!-- DUI-MAP:END -->

<!-- WARNINGS:BEGIN -->
- Fila 48: Cuota "" no válida; se usa 25.00.
- Fila 55: Agosto="adelantado" no numérico; se omite.
- Fila 25: Cuotas pendientes "3.2" se redondea a 3.
<!-- WARNINGS:END -->

<!-- VERIFICATION:BEGIN -->
| Table | Rows |
|---|---:|
| catalogo_estatus | 7 |
| horarios | 6 |
| instructores | 5 |
| grupos | 12 |
| miembros | 57 |
| cuotas_membresia | 114 |
| materiales_clase | 0 |
| transacciones_otros | 0 |
| archivos_adjuntos | 0 |
| reporte_mora | 46 |
<!-- VERIFICATION:END -->

## Load rules / assumptions

- Data rows are numbered in file order, excluding the header row.
- Tables are loaded in dependency order: catalogo_estatus → horarios →
  instructores → grupos → miembros → cuotas_membresia → reporte_mora.
- Every write is an idempotent `INSERT ... ON CONFLICT DO UPDATE` keyed by the
  business id, so an interrupted phase can simply be rerun.
- Progress is checkpointed to this file after every batch of 10 rows.
- Invalid/missing DUIs cannot satisfy `ck_miembros_dui`; a deterministic surrogate
  `99NNNNNN-N` is stored instead, with the original value listed above.
- `Fecha Referencia` maps to `fecha_ingreso`; `Ultima fecha de pago` (day-Mon,
  year 2026) is used for a cuota's `fecha_pago` when its month matches,
  otherwise the first day of that month in 2026 is used.
- `Grupo y horario` is parsed into grupos/horarios; times without an explicit AM/PM
  range default to 19:00–21:00 on weekdays and 16:00–18:00 on Saturdays.
- CSV has no collection-management field, so `reporte_mora.estado_gestion` is set
  to `Sin Respuesta` and `ultima_contacto` is left NULL.
- `Cuotas pendientes = 3.2` is rounded to the nearest integer (3).
- One row has an empty `Cuota`; the modal value 25.00 is used and noted above.
- Non-numeric month values (e.g. `adelantado`) are skipped and noted above.
