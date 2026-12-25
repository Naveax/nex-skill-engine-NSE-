/**
 * E19/E42 (NEX side) — offline two-device / two-billing-scope reconciliation.
 *
 * Pure audit/reconciliation helper over synthetic CSV-style observations. It never grants spending
 * authority (Router owns API/Go budget authority) and never creates an offline quota source.
 * Importing the same observations again is idempotent (observation_id dedupe); payment identity is
 * scoped by billing_scope so `P1` in scope A and `P1` in scope B are distinct payments.
 */

export const RECONCILIATION_SCHEMA = 'nex.deviceReconciliation.v1';

export function parseCsv(text) {
  if (typeof text !== 'string') return { ok: false, code: 'csv_not_string' };
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some(c => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); if (row.some(c => c.trim() !== '')) rows.push(row); }
  if (rows.length < 1) return { ok: false, code: 'csv_empty' };
  const headers = rows[0].map(h => h.trim());
  if (new Set(headers).size !== headers.length) return { ok: false, code: 'csv_duplicate_headers' };
  const objects = [];
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].length !== headers.length) return { ok: false, code: 'csv_row_width_mismatch', row: i + 1 };
    const obj = {};
    for (let j = 0; j < headers.length; j++) obj[headers[j]] = rows[i][j].trim();
    objects.push(obj);
  }
  return { ok: true, headers, rows: objects };
}

function toMicro(usd) {
  if (usd === null || usd === undefined || usd === '') return null;
  const n = Number(usd);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 1e6);
}
function fromMicro(micro) { return micro === null || micro === undefined ? null : Number((micro / 1e6).toFixed(6)); }

/** Merge observation tables idempotently; duplicate observation_id rows with identical content are ignored. */
export function mergeObservationRows(existingRows = [], incomingRows = []) {
  const map = new Map();
  const conflicts = [];
  const add = row => {
    const id = String(row.observation_id || '').trim();
    if (!id) { conflicts.push({ reason: 'missing_observation_id', row }); return; }
    // Align with the shared V3 contract: observation identity = (source, observation_id).
    const key = `${String(row.source ?? '').trim()}|${id}`;
    const normalized = Object.fromEntries(Object.entries(row).map(([k, v]) => [k, String(v ?? '').trim()]));
    if (map.has(key)) {
      const prior = map.get(key);
      const same = Object.keys({ ...prior, ...normalized }).every(k => String(prior[k] ?? '') === String(normalized[k] ?? ''));
      if (!same) conflicts.push({ observation_id: id, source: normalized.source || null, reason: 'observation_id_conflict' });
      return;
    }
    map.set(key, normalized);
  };
  for (const r of existingRows) add(r);
  for (const r of incomingRows) add(r);
  return { rows: [...map.values()], conflicts };
}

function normalizeRow(row) {
  return Object.fromEntries(Object.entries(row || {}).map(([k, v]) => [String(k).trim(), String(v ?? '').trim()]));
}

export function reconcileDeviceRows(rawRows = []) {
  const merged = mergeObservationRows([], rawRows.map(normalizeRow));
  const rows = merged.rows;
  const warnings = [];
  if (merged.conflicts.length) warnings.push(`${merged.conflicts.length} observation conflict(s) ignored`);
  const paymentScopeKey = row => `${row.billing_scope || 'unknown'}|${row.payment_id}`;
  const payments = new Map();
  const tasksAccepted = new Set();
  const taskIds = new Set();
  const taskPayments = new Map();
  const uncertain = [];
  const observationIds = new Set();
  let duplicateObservationsIgnored = 0;
  const incomingCount = rawRows.length;
  if (incomingCount > rows.length) duplicateObservationsIgnored = incomingCount - rows.length - merged.conflicts.length;

  for (const row of rows) {
    const obsId = row.observation_id || null;
    observationIds.add(obsId);
    const device = row.device && row.device !== 'unknown' ? row.device : 'unknown';
    const accepted = row.accepted === '1' || row.accepted === 'true';
    const event = (row.event || '').toLowerCase();
    const usdMicro = toMicro(row.usd);
    const taskId = row.task_id || null;
    if (taskId) taskIds.add(taskId);
    if (accepted && taskId && event !== 'uncertain') tasksAccepted.add(taskId);
    if (event === 'uncertain' || !row.payment_id || usdMicro === null) {
      uncertain.push({
        observation_id: obsId, task_id: taskId, device, billing_scope: row.billing_scope || null,
        source: row.source || null, event: event || null,
        reason: event === 'uncertain' ? 'uncertain_event' : (!row.payment_id ? 'missing_payment_id' : 'missing_or_invalid_usd'),
      });
      continue;
    }
    const key = paymentScopeKey(row);
    let p = payments.get(key);
    if (!p) {
      p = {
        key, billing_scope: row.billing_scope || null, payment_id: row.payment_id,
        usd_micro: usdMicro, accepted: false, devices: new Set(), sources: new Set(),
        task_ids: new Set(), observation_ids: [], conflict: false,
      };
      payments.set(key, p);
    }
    if (p.usd_micro !== usdMicro) {
      p.conflict = true;
      warnings.push(`payment amount conflict for ${key}`);
    }
    p.accepted = p.accepted || accepted;
    p.devices.add(device);
    p.sources.add(row.source || 'unknown');
    if (taskId) p.task_ids.add(taskId);
    p.observation_ids.push(obsId);
    if (taskId) {
      if (!taskPayments.has(taskId)) taskPayments.set(taskId, new Set());
      taskPayments.get(taskId).add(key);
    }
  }

  let knownMicro = 0;
  let workMicro = 0;
  let homeMicro = 0;
  let unattributedMicro = 0;
  let nonAcceptedKnownMicro = 0;
  const paymentViews = [];
  const sharedPaymentKeys = new Set();
  for (const p of payments.values()) {
    if (p.conflict) { warnings.push(`payment ${p.key} excluded from known total due to amount conflict`); continue; }
    const devices = [...p.devices].sort();
    let attribution;
    if (devices.length === 1 && devices[0] === 'work') attribution = 'work';
    else if (devices.length === 1 && devices[0] === 'home') attribution = 'home';
    else if (devices.length === 1 && devices[0] === 'unknown') attribution = 'unattributed';
    else { attribution = 'unattributed'; sharedPaymentKeys.add(p.key); }
    knownMicro += p.usd_micro;
    if (attribution === 'work') workMicro += p.usd_micro;
    else if (attribution === 'home') homeMicro += p.usd_micro;
    else unattributedMicro += p.usd_micro;
    if (!p.accepted) nonAcceptedKnownMicro += p.usd_micro;
    paymentViews.push({
      billing_scope: p.billing_scope, payment_id: p.payment_id, usd: fromMicro(p.usd_micro),
      accepted: p.accepted, devices, device_attribution: attribution,
      sources: [...p.sources].sort(), task_ids: [...p.task_ids].sort(), observation_ids: p.observation_ids,
    });
  }
  const duplicateTaskCharges = [];
  let duplicateExtraMicro = 0;
  for (const [taskId, keys] of taskPayments.entries()) {
    if (keys.size <= 1) continue;
    const valid = [...keys].map(k => payments.get(k)).filter(p => p && !p.conflict);
    if (valid.length <= 1) continue;
    const acceptedAny = valid.some(p => p.accepted);
    const nonAccepted = valid.filter(p => !p.accepted);
    const extraMicro = acceptedAny ? nonAccepted.reduce((s, p) => s + p.usd_micro, 0) : 0;
    duplicateExtraMicro += extraMicro;
    duplicateTaskCharges.push({ task_id: taskId, payment_count: valid.length, payment_keys: valid.map(p => p.key), accepted_charge_exists: acceptedAny, extra_charge_usd: fromMicro(extraMicro) });
  }
  const acceptedUnique = tasksAccepted.size;
  const knownCost = fromMicro(knownMicro);
  return {
    schema: RECONCILIATION_SCHEMA,
    dataset: rows[0]?.dataset || null,
    authority: 'offline_reconciliation_only',
    spending_authority: false,
    quota_authority_created: false,
    note: 'Audit/reconciliation helper only; Router remains economic authority. Synthetic CSV is not sufficient for production billing verification.',
    observation_identity: '(source, observation_id); payment identity = (billing_scope, payment_id)',
    input_rows: incomingCount,
    unique_observations: rows.length,
    duplicate_observations_ignored: duplicateObservationsIgnored,
    observation_conflicts: merged.conflicts.length,
    payment_count: paymentViews.length,
    payments: paymentViews,
    known_cost_usd: knownCost,
    work_bound_usd: fromMicro(workMicro),
    home_bound_usd: fromMicro(homeMicro),
    unattributed_usd: fromMicro(unattributedMicro),
    categories_sum_matches_known_total: (workMicro + homeMicro + unattributedMicro) === knownMicro,
    shared_payment_keys: [...sharedPaymentKeys],
    nonaccepted_known_cost_usd: fromMicro(nonAcceptedKnownMicro),
    accepted_unique_tasks: acceptedUnique,
    accepted_task_ids: [...tasksAccepted].sort(),
    known_cost_per_unique_accepted_usd: acceptedUnique > 0 ? Number((knownCost / acceptedUnique).toFixed(6)) : null,
    duplicate_task_charges: duplicateTaskCharges,
    unnecessary_duplicate_charge_usd: fromMicro(duplicateExtraMicro),
    uncertain_observations: uncertain,
    uncertain_count: uncertain.length,
    known_total_is_lower_bound: uncertain.length > 0,
    warnings,
  };
}

export function reconcileCsv(text) {
  const parsed = parseCsv(text);
  if (!parsed.ok) return parsed;
  return { ok: true, ...reconcileDeviceRows(parsed.rows) };
}

export default reconcileDeviceRows;
