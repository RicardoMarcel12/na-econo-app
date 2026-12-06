#!/usr/bin/env node
/*
 * NA Econo initial data load.
 * Called by scripts/load_initial_data.sh; keeps resumable state in migration.md.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SNAPSHOT_YEAR = 2026;
const MONTH_COLS = ['Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre'];
const BATCH_SIZE = 10;

const STATE_RE = /<!-- RUN-STATE:BEGIN -->([\s\S]*?)<!-- RUN-STATE:END -->/;
const PHASES_RE = /<!-- PHASES:BEGIN -->([\s\S]*?)<!-- PHASES:END -->/;
const DUI_RE = /<!-- DUI-MAP:BEGIN -->([\s\S]*?)<!-- DUI-MAP:END -->/;
const WARN_RE = /<!-- WARNINGS:BEGIN -->([\s\S]*?)<!-- WARNINGS:END -->/;
const VERIFY_RE = /<!-- VERIFICATION:BEGIN -->([\s\S]*?)<!-- VERIFICATION:END -->/;

const TEMPLATE = `# NA Econo — Initial data load migration log

This file is maintained by \`scripts/load_initial_data.sh\`.
Use \`sh scripts/load_initial_data.sh --status\` to inspect, plain run to resume,
and \`--restart\` to truncate and load from scratch.

<!-- RUN-STATE:BEGIN -->
- status: not_started
<!-- RUN-STATE:END -->

<!-- PHASES:BEGIN -->
| # | Phase | Target | Status | Rows | Last row | Updated |
|---:|---|---|---|---:|---:|---|
<!-- PHASES:END -->

<!-- DUI-MAP:BEGIN -->
| Data row | Original DUI | Stored DUI (surrogate) |
|---:|---|---|
<!-- DUI-MAP:END -->

<!-- WARNINGS:BEGIN -->
_No parse warnings._
<!-- WARNINGS:END -->

<!-- VERIFICATION:BEGIN -->
_Tables not verified yet._
<!-- VERIFICATION:END -->

## Load rules / assumptions

- Data rows are numbered in file order, excluding the header row.
- Tables are loaded in dependency order: catalogo_estatus → horarios →
  instructores → grupos → miembros → cuotas_membresia → reporte_mora.
- Every write is an idempotent \`INSERT ... ON CONFLICT DO UPDATE\` keyed by the
  business id, so an interrupted phase can simply be rerun.
- Progress is checkpointed to this file after every batch of ${BATCH_SIZE} rows.
- Invalid/missing DUIs cannot satisfy \`ck_miembros_dui\`; a deterministic surrogate
  \`99NNNNNN-N\` is stored instead, with the original value listed above.
- \`Fecha Referencia\` maps to \`fecha_ingreso\`; \`Ultima fecha de pago\` (day-Mon,
  year ${SNAPSHOT_YEAR}) is used for a cuota's \`fecha_pago\` when its month matches,
  otherwise the first day of that month in ${SNAPSHOT_YEAR} is used.
- \`Grupo y horario\` is parsed into grupos/horarios; times without an explicit AM/PM
  range default to 19:00–21:00 on weekdays and 16:00–18:00 on Saturdays.
- CSV has no collection-management field, so \`reporte_mora.estado_gestion\` is set
  to \`Sin Respuesta\` and \`ultima_contacto\` is left NULL.
- \`Cuotas pendientes = 3.2\` is rounded to the nearest integer (3).
- One row has an empty \`Cuota\`; the modal value 25.00 is used and noted above.
- Non-numeric month values (e.g. \`adelantado\`) are skipped and noted above.
`;

const PHASES = [
  { name: 'catalogo_estatus', target: 'catalogo_estatus', rowBased: false },
  { name: 'horarios', target: 'horarios', rowBased: false },
  { name: 'instructores', target: 'instructores', rowBased: false },
  { name: 'grupos', target: 'grupos', rowBased: false },
  { name: 'miembros', target: 'miembros', rowBased: true },
  { name: 'cuotas_membresia', target: 'cuotas_membresia', rowBased: true },
  { name: 'reporte_mora', target: 'reporte_mora', rowBased: true },
  { name: 'finalize', target: 'sequences + verification', rowBased: false },
];

const TABLES = [
  'catalogo_estatus', 'horarios', 'instructores', 'grupos', 'miembros',
  'cuotas_membresia', 'materiales_clase', 'transacciones_otros',
  'archivos_adjuntos', 'reporte_mora',
];

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const csvPath = args.csv;
const statePath = args.state;
let mode = args.mode || 'resume';

if (!csvPath || !statePath) {
  console.error('Usage: load_initial_data.cjs --csv <path> --state <path> [--mode resume|restart|status]');
  process.exit(2);
}

const now = () => new Date().toISOString();
const s = (v) => (v === undefined || v === null ? '' : String(v).trim());

function parseCSV(text) {
  text = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n') {
      row.push(field);
      if (row.some((v) => s(v))) rows.push(row);
      row = []; field = '';
    } else if (c !== '\r') {
      field += c;
    }
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function money(v) {
  const t = s(v).replace(/[$,\s]/g, '');
  if (!t || /^-+$/.test(t)) return 0;
  const n = Number(t);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function parseISODate(v) {
  const t = s(v);
  return /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : null;
}

function parseDayMonth(v) {
  const m = s(v).match(/^(\d{1,2})[-/](\w+)$/);
  if (!m) return null;
  const months = { ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, aug: 8, sep: 9, oct: 10, nov: 11, dic: 12, dec: 12 };
  const mm = months[m[2].slice(0, 3).toLowerCase()];
  if (!mm) return null;
  const dd = Number(m[1]);
  if (dd < 1 || dd > 31) return null;
  return `${SNAPSHOT_YEAR}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

function to24(h, min, period) {
  const pm = /^p/i.test(period);
  const am = /^a/i.test(period);
  if (pm && h < 12) h += 12;
  if (am && h === 12) h = 0;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function parseGroup(raw) {
  const t = s(raw);
  const numbered = t.match(/^(\d{1,2})\s*[-–]\s*(.*)$/);
  const rest = numbered ? numbered[2] : t;
  const dia = /mi[eé]rcoles|miercoles/i.test(rest) ? 'Miércoles'
    : /martes/i.test(rest) ? 'Martes'
      : /s[aá]bado|sabado/i.test(rest) ? 'Sábado' : null;
  const day = dia || 'Miércoles';
  const tm = rest.match(/(\d{1,2})(?::(\d{2}))?\s*(?:a|[-–])\s*(\d{1,2})(?::(\d{2}))?\s*(p\.?\s*\.?m\.?|a\.?\s*\.?m\.?)/i);
  let inicio;
  let fin;
  if (tm) {
    inicio = to24(Number(tm[1]), Number(tm[2] || 0), tm[5]);
    fin = to24(Number(tm[3]), Number(tm[4] || 0), tm[5]);
  } else {
    inicio = day === 'Sábado' ? '16:00' : '19:00';
    fin = day === 'Sábado' ? '18:00' : '21:00';
  }
  if (inicio >= fin) fin = day === 'Sábado' ? '18:00' : '21:00';
  return { dia: day, inicio, fin };
}

function normName(v) {
  return s(v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').toLowerCase();
}

function parseInstructors(raw) {
  const t = s(raw);
  if (!t || t === '-') return [];
  return t.split(/\s+(?:-|–|—|y)\s+/i).map(s).filter(Boolean);
}

function colorFor(code) {
  if (code === '01') return 'Violeta';
  if (/^9/.test(code)) return 'Rojo';
  if (/^1/.test(code)) return 'Verde';
  return 'Índigo/Azul/Cian';
}

function buildModel(rows) {
  const header = rows[0].map(s);
  const idx = (name) => header.indexOf(name);
  const I = {
    name: idx('Miembro_Aspirante'), status: idx('Condición'), dui: idx('DUI'),
    celular: idx('Celular'), correo: idx('Correo'), group: idx('Grupo y horario'),
    instructors: idx('Instructores'), concepto: idx('Concepto Pago'), cuota: idx('Cuota'),
    fecha: idx('Fecha Referencia'), saldoQ2: idx('saldo Q2 2026'),
    saldoActual: idx('Saldo Actual'), lastPay: idx('Ultima fecha de pago'),
    ref: idx('No. Referencia'), pend: idx('Cuotas pendientes'),
    Julio: idx('Julio'), Agosto: idx('Agosto'), Septiembre: idx('Septiembre'),
    Octubre: idx('Octubre'), Noviembre: idx('Noviembre'), metodo: 22,
  };
  for (const [k, v] of Object.entries(I)) {
    if (v < 0) throw new Error(`CSV column not found: ${k}`);
  }
  const data = rows.slice(1).filter((r) => r.some((c) => s(c)));
  const warnings = [];
  const duiMap = [];

  const statusMap = new Map();
  data.forEach((r) => {
    const raw = s(r[I.status]);
    const m = raw.match(/^(\d{2})/);
    if (!m) return;
    const name = raw.slice(2).replace(/^[-–]\s*/, '').trim() || 'Sin nombre';
    if (!statusMap.has(m[1])) statusMap.set(m[1], name);
  });
  const statuses = [...statusMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([codigo, nombre], i) => ({
      id: i + 1,
      values: {
        id: i + 1, codigo, nombre, es_activo: !/^9/.test(codigo), color_familia: colorFor(codigo),
      },
      conflict: ['codigo'], update: ['nombre', 'es_activo', 'color_familia'],
    }));

  const instructorRaw = new Map();
  data.forEach((r) => parseInstructors(r[I.instructors]).forEach((name) => {
    const key = normName(name);
    if (key && !instructorRaw.has(key)) instructorRaw.set(key, name);
  }));
  const instructorKeys = [...instructorRaw.keys()].sort();
  const instructorIds = new Map(instructorKeys.map((k, i) => [k, i + 1]));
  const instructors = instructorKeys.map((key, i) => ({
    id: i + 1,
    values: {
      id: i + 1, id_instructor: i + 1, nombre_completo: instructorRaw.get(key),
      id_estatus: '03', estatus: '03-Miembro',
    },
    conflict: ['id_instructor'], update: ['nombre_completo', 'id_estatus', 'estatus'],
  }));
  const fallbackInstructor = instructorIds.values().next().value || null;

  let extraGroupId = 100;
  const groupsByRaw = new Map();
  data.forEach((r) => {
    const raw = s(r[I.group]);
    if (!raw || raw === '-' || groupsByRaw.has(raw)) return;
    const numbered = raw.match(/^(\d{1,2})\s*[-–]/);
    const id = numbered ? Number(numbered[1]) : extraGroupId++;
    groupsByRaw.set(raw, { id, raw, ...parseGroup(raw) });
  });
  const schedules = new Map();
  groupsByRaw.forEach((g) => {
    const key = `${g.dia}|${g.inicio}|${g.fin}`;
    if (!schedules.has(key)) schedules.set(key, { dia: g.dia, inicio: g.inicio, fin: g.fin });
  });
  const scheduleKeys = [...schedules.keys()].sort();
  const scheduleIds = new Map(scheduleKeys.map((k, i) => [k, i + 1]));
  const horarios = scheduleKeys.map((key, i) => {
    const sched = schedules.get(key);
    return {
      id: i + 1,
      values: {
        id: i + 1, id_horario: i + 1, dia: sched.dia,
        hora_inicio: sched.inicio, hora_fin: sched.fin,
      },
      conflict: ['id_horario'], update: ['dia', 'hora_inicio', 'hora_fin'],
    };
  });
  groupsByRaw.forEach((g) => {
    g.id_horario = scheduleIds.get(`${g.dia}|${g.inicio}|${g.fin}`);
  });
  const grupos = [...groupsByRaw.values()].sort((a, b) => a.id - b.id).map((g) => {
    const firstRow = data.find((r) => s(r[I.group]) === g.raw && parseInstructors(r[I.instructors]).length);
    const names = firstRow ? parseInstructors(firstRow[I.instructors]) : [];
    const id_instructor = names.length ? instructorIds.get(normName(names[0])) : fallbackInstructor;
    return {
      id: g.id,
      values: {
        id: g.id, id_grupo: g.id, numero_grupo: g.raw.slice(0, 150),
        id_horario: g.id_horario, id_instructor,
      },
      conflict: ['id_grupo'], update: ['numero_grupo', 'id_horario', 'id_instructor'],
    };
  });

  const members = data.map((r, i) => {
    const row = i + 1;
    const rawDui = s(r[I.dui]);
    let dui = rawDui;
    if (!/^\d{8}-\d$/.test(rawDui)) {
      dui = `99${String(row).padStart(6, '0')}-${row % 10}`;
      duiMap.push({ row, original: rawDui || '(vacío)', stored: dui });
    }
    const parsedCuota = money(r[I.cuota]);
    let cuota = parsedCuota;
    if (cuota === null || cuota <= 0) {
      cuota = 25.00;
      warnings.push(`Fila ${row}: Cuota "${s(r[I.cuota])}" no válida; se usa 25.00.`);
    }
    const rawGroup = s(r[I.group]);
    const group = groupsByRaw.get(rawGroup) || null;
    const names = parseInstructors(r[I.instructors]);
    const id_instructor = names.length ? instructorIds.get(normName(names[0])) : null;
    const rawStatus = s(r[I.status]);
    return {
      sourceRow: row,
      id: row,
      values: {
        id: row, id_miembro: row, miembro_aspirante: s(r[I.name]),
        id_estatus: (rawStatus.match(/^(\d{2})/) || [])[1] || '03',
        estatus: rawStatus.slice(0, 100), dui,
        celular: s(r[I.celular]), correo: s(r[I.correo]),
        grupo_horario: rawGroup && rawGroup !== '-' ? rawGroup.slice(0, 150) : null,
        instructores: s(r[I.instructors]) && s(r[I.instructors]) !== '-' ? s(r[I.instructors]).slice(0, 250) : null,
        concepto_pago: s(r[I.concepto]) || null,
        cuota, fecha_ingreso: parseISODate(r[I.fecha]),
        condicion: rawStatus.slice(0, 30),
        id_grupo: group ? group.id : null,
        id_instructor,
      },
      conflict: ['id_miembro'],
      update: [
        'miembro_aspirante', 'id_estatus', 'estatus', 'dui', 'celular', 'correo',
        'grupo_horario', 'instructores', 'concepto_pago', 'cuota', 'fecha_ingreso',
        'condicion', 'id_grupo', 'id_instructor',
      ],
    };
  });

  const cuotas = [];
  let registro = 0;
  data.forEach((r, i) => {
    const row = i + 1;
    const member = members[i];
    const lastPay = parseDayMonth(r[I.lastPay]);
    const metodo = s(r[I.metodo]) || 'No especificado';
    MONTH_COLS.forEach((mes, j) => {
      const amount = money(r[I[mes]]);
      if (amount === null) {
        warnings.push(`Fila ${row}: ${mes}="${s(r[I[mes]])}" no numérico; se omite.`);
        return;
      }
      if (amount <= 0) return;
      registro++;
      const month = String(j + 7).padStart(2, '0');
      const fechaPago = lastPay && lastPay.slice(5, 7) === month ? lastPay : `${SNAPSHOT_YEAR}-${month}-01`;
      cuotas.push({
        sourceRow: row,
        id: registro,
        values: {
          id: registro, id_registro: registro, miembro_id: member.id, dui: member.values.dui,
          grupo_horario: member.values.grupo_horario || 'Sin grupo',
          mes_pagado: mes, monto_cuota: amount, fecha_pago: fechaPago,
          metodo_pago: metodo.slice(0, 50), referencia: s(r[I.ref]).slice(0, 100) || null,
        },
        conflict: ['id_registro'],
        update: [
          'miembro_id', 'dui', 'grupo_horario', 'mes_pagado', 'monto_cuota',
          'fecha_pago', 'metodo_pago', 'referencia',
        ],
      });
    });
  });

  const mora = [];
  data.forEach((r, i) => {
    const row = i + 1;
    const member = members[i];
    const saldoAnterior = money(r[I.saldoQ2]) || 0;
    const saldoActual = money(r[I.saldoActual]) || 0;
    const pendRaw = s(r[I.pend]).replace(',', '.');
    const pendientes = Number(pendRaw) || 0;
    let meses = Math.round(pendientes);
    if (pendRaw && !Number.isInteger(pendientes)) {
      warnings.push(`Fila ${row}: Cuotas pendientes "${s(r[I.pend])}" se redondea a ${meses}.`);
    }
    const detalle = MONTH_COLS.filter((mes) => {
      const a = money(r[I[mes]]);
      return a !== null && a > 0;
    });
    if (saldoActual <= 0 && meses < 1) return;
    if (meses < 1) meses = 1;
    mora.push({
      sourceRow: row,
      id: member.id,
      values: {
        id: member.id, id_mora: member.id, miembro_id: member.id,
        saldo_anterior: Math.max(0, saldoAnterior), saldo_actual: Math.max(0, saldoActual),
        meses_en_mora: meses, detalle_meses: detalle.length ? detalle.join(', ') : 'No detallado',
        ultimo_contacto: null, estado_gestion: 'Sin Respuesta',
      },
      conflict: ['id_mora'],
      update: [
        'miembro_id', 'saldo_anterior', 'saldo_actual', 'meses_en_mora',
        'detalle_meses', 'ultimo_contacto', 'estado_gestion',
      ],
    });
  });

  return {
    data, warnings, duiMap,
    records: {
      catalogo_estatus: statuses, horarios, instructores: instructors, grupos,
      miembros: members, cuotas_membresia: cuotas, reporte_mora: mora,
    },
  };
}

function readDoc() {
  if (!fs.existsSync(statePath)) return { text: TEMPLATE, state: {}, phases: [] };
  const text = fs.readFileSync(statePath, 'utf8');
  const sm = text.match(STATE_RE);
  const pm = text.match(PHASES_RE);
  const state = {};
  if (sm) {
    sm[1].split('\n').forEach((line) => {
      const m = line.match(/^\s*-\s*([\w_]+):\s*(.*)$/);
      if (m) state[m[1]] = m[2].trim();
    });
  }
  const phases = [];
  if (pm) {
    pm[1].split('\n').forEach((line) => {
      const c = line.split('|').map((x) => x.trim()).filter((x, i, a) => !(i === 0 && x === '') && !(i === a.length - 1 && x === ''));
      if (c.length < 7 || c[0] === '#' || /^:?-+:?$/.test(c[0])) return;
      phases.push({
        name: c[1], target: c[2], status: c[3], rows: Number(c[4]) || 0,
        last_row: Number(c[5]) || 0, updated_at: c[6],
      });
    });
  }
  return { text, state, phases };
}

function freshState(csvHash) {
  return {
    status: 'in_progress', mode, csv: path.basename(csvPath), csv_sha256: csvHash,
    started_at: now(), updated_at: now(), current_phase: PHASES[0].name,
    last_data_row: 0, note: mode === 'restart' ? 'Restart requested: tables truncated.' : '',
  };
}

function freshPhases() {
  return PHASES.map((p) => ({ ...p, status: 'pending', rows: 0, last_row: 0, updated_at: '' }));
}

function writeDoc(doc, state, phases, model, verification) {
  const stateText = Object.entries(state)
    .map(([k, v]) => `- ${k}: ${v === undefined || v === null ? '' : v}`).join('\n');
  const phaseText = [
    '| # | Phase | Target | Status | Rows | Last row | Updated |',
    '|---:|---|---|---|---:|---:|---|',
    ...phases.map((p, i) => `| ${i + 1} | ${p.name} | ${p.target} | ${p.status} | ${p.rows} | ${p.last_row} | ${p.updated_at || ''} |`),
  ].join('\n');
  const duiText = [
    '| Data row | Original DUI | Stored DUI (surrogate) |',
    '|---:|---|---|',
    ...model.duiMap.map((d) => `| ${d.row} | ${d.original} | ${d.stored} |`),
  ].join('\n');
  const warnText = model.warnings.length
    ? model.warnings.map((w) => `- ${w}`).join('\n') : '_No parse warnings._';
  const verifyText = verification
    ? ['| Table | Rows |', '|---|---:|', ...Object.entries(verification).map(([t, n]) => `| ${t} | ${n} |`)].join('\n')
    : '_Tables not verified yet._';
  const text = doc.text
    .replace(STATE_RE, `<!-- RUN-STATE:BEGIN -->\n${stateText}\n<!-- RUN-STATE:END -->`)
    .replace(PHASES_RE, `<!-- PHASES:BEGIN -->\n${phaseText}\n<!-- PHASES:END -->`)
    .replace(DUI_RE, `<!-- DUI-MAP:BEGIN -->\n${duiText}\n<!-- DUI-MAP:END -->`)
    .replace(WARN_RE, `<!-- WARNINGS:BEGIN -->\n${warnText}\n<!-- WARNINGS:END -->`)
    .replace(VERIFY_RE, `<!-- VERIFICATION:BEGIN -->\n${verifyText}\n<!-- VERIFICATION:END -->`);
  fs.writeFileSync(statePath, text);
  doc.text = text;
}

async function insertBatch(client, table, batch) {
  for (const rec of batch) {
    const cols = Object.keys(rec.values);
    const params = cols.map((_, i) => `$${i + 1}`).join(', ');
    const sets = rec.update.map((c) => `${c} = EXCLUDED.${c}`).join(', ');
    const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${params}) ON CONFLICT (${rec.conflict.join(', ')}) DO UPDATE SET ${sets}`;
    await client.query(sql, cols.map((c) => rec.values[c]));
  }
}

async function verify(client) {
  const out = {};
  for (const table of TABLES) {
    const r = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
    out[table] = r.rows[0].n;
  }
  return out;
}

(async () => {
  const raw = fs.readFileSync(csvPath);
  const csvHash = crypto.createHash('sha256').update(raw).digest('hex');
  const doc = readDoc();
  const model = buildModel(parseCSV(raw.toString('utf8')));

  let state = Object.keys(doc.state).length ? { ...doc.state } : freshState(csvHash);
  let phases = doc.phases.length === PHASES.length
    ? PHASES.map((p) => ({ ...p, ...(doc.phases.find((x) => x.name === p.name) || {}) }))
    : freshPhases();
  let verification = null;

  if (state.csv_sha256 && state.csv_sha256 !== csvHash && mode !== 'restart') {
    console.log('CSV checksum changed since last run; switching to --restart.');
    state.note = 'CSV checksum changed; automatic restart.';
    mode = 'restart';
  }
  if (mode === 'restart') {
    state = freshState(csvHash);
    phases = freshPhases();
  }
  if (mode !== 'status') state.mode = mode;

  if (mode === 'status' || state.status === 'completed') {
    console.log(`status=${state.status} mode=${state.mode || mode} phase=${state.current_phase || '-'} rows=${state.last_data_row || 0}`);
    console.log(phases.map((p) => `  ${p.status.padEnd(10)} ${p.name} (${p.rows} rows)`).join('\n'));
    if (mode === 'status' || state.status === 'completed') process.exit(0);
  }

  const { Client } = require('pg');
  const client = new Client({
    host: process.env.PGHOST || '127.0.0.1',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD,
    database: process.env.PGDATABASE || 'EconoNA',
    connectionTimeoutMillis: 10000,
  });

  try {
    await client.connect();

    if (mode === 'restart') {
      console.log('Restart: truncating target tables...');
      await client.query(`TRUNCATE TABLE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`);
      writeDoc(doc, state, phases, model, verification);
    }

    for (const phase of phases) {
      const ps = phases.find((p) => p.name === phase.name);
      if (ps.status === 'done' && mode !== 'restart') {
        console.log(`skip ${phase.name} (already done)`);
        continue;
      }
      console.log(`load ${phase.name}...`);
      ps.status = 'in_progress';
      ps.updated_at = now();
      state.current_phase = phase.name;
      state.updated_at = now();
      writeDoc(doc, state, phases, model, verification);

      if (phase.name === 'finalize') {
        for (const table of TABLES) {
          await client.query(
            `SELECT setval(pg_get_serial_sequence($1, 'id'), ` +
            `COALESCE((SELECT max(id) FROM ${table}), 1), (SELECT count(*) FROM ${table}) > 0)`,
            [table]
          );
        }
        verification = await verify(client);
        ps.rows = TABLES.length;
        state.last_data_row = model.data.length;
      } else {
        const records = model.records[phase.name];
        const start = phase.rowBased ? Number(ps.last_row || 0) : 0;
        const todo = phase.rowBased ? records.slice(start) : records;
        for (let i = 0; i < todo.length; i += BATCH_SIZE) {
          const batch = todo.slice(i, i + BATCH_SIZE);
          await client.query('BEGIN');
          try {
            await insertBatch(client, phase.name, batch);
            await client.query('COMMIT');
          } catch (e) {
            await client.query('ROLLBACK');
            throw e;
          }
          if (phase.rowBased) {
            ps.last_row = start + i + batch.length;
            writeDoc(doc, state, phases, model, verification);
          }
        }
        ps.rows = records.length;
        if (phase.rowBased) state.last_data_row = model.data.length;
      }
      ps.status = 'done';
      ps.updated_at = now();
      state.updated_at = now();
      writeDoc(doc, state, phases, model, verification);
      console.log(`  done: ${ps.rows} rows`);
    }

    state.status = 'completed';
    state.current_phase = 'done';
    state.updated_at = now();
    state.note = state.note || 'Initial data load completed.';
    writeDoc(doc, state, phases, model, verification);
    console.log('Initial data load completed.');
    if (verification) console.log(JSON.stringify(verification));
  } catch (err) {
    const failed = phases.find((p) => p.status === 'in_progress');
    if (failed) failed.status = 'failed';
    state.status = 'failed';
    state.note = String(err.message || err);
    state.updated_at = now();
    writeDoc(doc, state, phases, model, verification);
    console.error('Data load FAILED:', err.message || err);
    console.error('State saved in migration.md; rerun to resume.');
    process.exitCode = 1;
  } finally {
    await client.end();
  }
})();
