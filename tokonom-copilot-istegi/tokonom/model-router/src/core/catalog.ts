import policyData from "../../data/policy.json" with { type: "json" };
import type { ModelCostTier, ModelEntry, PolicyClass } from "./types.ts";
import type { RouterStore } from "./store.ts";
import type { OpenCodeService } from "./service.ts";
import { seedPriors } from "./priors.ts";
import { reconcileFreePool } from "./freePool.ts";
import { getGlobalSettings } from "./settings.ts";
import { sha256, stableStringify } from "./util.ts";

interface PolicyModel {
  class: PolicyClass;
  retentionDays?: number | null;
  note?: string;
  reviewAfter?: string;
}
interface PolicyFile {
  version: number;
  checked_at: string;
  sources: string[];
  provider_default: Record<string, PolicyClass>;
  models: Record<string, PolicyModel>;
}
const POLICY = policyData as unknown as PolicyFile;

export function policyMeta(providerID: string, modelID: string): { policyClass: PolicyClass; policyNote: string; policySource: string } {
  const hit = POLICY.models[`${providerID}/${modelID}`];
  if (hit) {
    const retention = hit.retentionDays === undefined ? "" : hit.retentionDays === null ? "retention: not ZDR/unspecified" : `retention: ${hit.retentionDays} day(s)`;
    const note = [hit.note ?? "", retention, hit.reviewAfter ? `reviewAfter ${hit.reviewAfter}` : ""].filter(Boolean).join("; ");
    return { policyClass: hit.class, policyNote: note, policySource: `policy.json (${POLICY.checked_at}; opencode.ai docs)` };
  }
  const fallback = POLICY.provider_default[providerID] ?? "unknown";
  return { policyClass: fallback, policyNote: "No explicit policy entry; treated as unknown (public/synthetic only).", policySource: `policy.json provider default (${POLICY.checked_at})` };
}

export function policySummary(): { version: number; checkedAt: string; sources: string[]; entries: number } {
  return { version: POLICY.version, checkedAt: POLICY.checked_at, sources: POLICY.sources, entries: Object.keys(POLICY.models).length };
}

function num(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function normalizeApiModel(raw: any, meta?: any): ModelEntry {
  const providerID = String(raw.providerID ?? raw.provider ?? "");
  const modelID = String(raw.id ?? raw.modelID ?? "");
  const rawCost = Array.isArray(raw.cost) ? raw.cost : raw.cost ? [raw.cost] : [];
  const baseCost = rawCost.find((c: any) => !c?.tier) ?? rawCost[0] ?? {};
  const metaCost = meta?.cost ?? {};
  const input = num(baseCost.input, num(metaCost.input, 0));
  const output = num(baseCost.output, num(metaCost.output, 0));
  const cacheRead = num(baseCost.cache?.read, num(metaCost.cache_read, 0));
  const cacheWrite = num(baseCost.cache?.write, num(metaCost.cache_write, 0));
  const tiers: ModelCostTier[] = rawCost
    .filter((c: any) => c?.tier)
    .map((c: any) => ({
      fromContext: num(c.tier?.size, 0),
      input: num(c.input, input),
      output: num(c.output, output),
      cacheRead: num(c.cache?.read, cacheRead),
      cacheWrite: num(c.cache?.write, cacheWrite),
    }))
    .sort((a: ModelCostTier, b: ModelCostTier) => (a.fromContext ?? 0) - (b.fromContext ?? 0));
  const variantsRaw = Array.isArray(raw.variants) ? raw.variants : [];
  const variants: string[] = variantsRaw.map((v: any) => (typeof v === "string" ? v : String(v?.id ?? ""))).filter(Boolean);
  const modalities: string[] = Array.isArray(raw.capabilities?.input)
    ? raw.capabilities.input
    : Array.isArray(meta?.modalities?.input)
      ? meta.modalities.input
      : ["text"];
  const policy = policyMeta(providerID, modelID);
  const description = String(meta?.description ?? raw.description ?? "");
  const free = input === 0 && output === 0;
  const context = num(raw.limit?.context, num(meta?.limit?.context, 0));
  const maxOutput = num(raw.limit?.output, num(meta?.limit?.output, 0));
  const tools = raw.capabilities?.tools !== undefined ? !!raw.capabilities.tools : meta?.tool_call !== false;
  const structuredOutput = raw.capabilities?.structuredOutput !== undefined ? !!raw.capabilities.structuredOutput : !!meta?.structured_output;
  const reasoning = raw.capabilities?.reasoning?.supported !== undefined ? !!raw.capabilities.reasoning.supported : !!meta?.reasoning || variants.length > 0;
  const family = String(raw.family ?? meta?.family ?? modelID.split("-")[0] ?? "");
  const revision = sha256(stableStringify({ c: context, o: maxOutput, i: input, ou: output, cr: cacheRead, cw: cacheWrite, t: tiers, v: variants, mod: modalities, tl: tools, so: structuredOutput, r: reasoning, f: family })).slice(0, 12);
  return {
    providerID,
    modelID,
    name: String(raw.name ?? meta?.name ?? modelID),
    free,
    context,
    maxOutput,
    input,
    output,
    cacheRead,
    cacheWrite,
    tiers,
    variants,
    modalities,
    tools,
    structuredOutput,
    reasoning,
    status: String(raw.status ?? "active"),
    enabled: raw.enabled !== false,
    family,
    description,
    policyClass: policy.policyClass,
    policyNote: policy.policyNote,
    policySource: policy.policySource,
    revision,
    raw,
  };
}

/** Fetch models.dev metadata for opencode-go/opencode models (descriptions, families, structured output). */
export async function fetchModelsDevMetadata(timeoutMs = 20_000): Promise<Map<string, any>> {
  const map = new Map<string, any>();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch("https://models.dev/api.json", { signal: controller.signal });
    if (!res.ok) return map;
    const json: any = await res.json();
    for (const providerID of ["opencode-go", "opencode"]) {
      const models = json?.[providerID]?.models ?? {};
      for (const [modelID, meta] of Object.entries(models)) map.set(`${providerID}/${modelID}`, meta);
    }
  } catch {
    /* optional metadata */
  } finally {
    clearTimeout(timer);
  }
  return map;
}

export interface SyncResult {
  at: number;
  total: number;
  added: string[];
  removed: string[];
  updated: string[];
  revisionChanges: Array<{ model: string; from: string; to: string }>;
  providers: string[];
  modelsDev: boolean;
  snapshotAt?: number;
  freeDiscovered?: string[];
  freeRemoved?: string[];
  freePool?: { liveFree: number; accessible: number; blocked: number; trainBlocked: number; untested: number; removed: number };
}

export async function syncCatalog(store: RouterStore, service: OpenCodeService, opts: { includeModelsDev?: boolean } = {}): Promise<SyncResult> {
  const live = await service.getModels();
  if (!Array.isArray(live) || live.length === 0) throw new Error("Live model catalog returned no models");
  const metaMap = opts.includeModelsDev ? await fetchModelsDevMetadata() : new Map<string, any>();
  const entries = live
    .filter((m) => m && m.providerID && m.id)
    .map((m) => normalizeApiModel(m, metaMap.get(`${m.providerID}/${m.id}`)));
  const before = new Map(store.listModels().map((m) => [`${m.providerID}/${m.modelID}`, m]));
  const added: string[] = [];
  const updated: string[] = [];
  const revisionChanges: Array<{ model: string; from: string; to: string }> = [];
  for (const e of entries) {
    const key = `${e.providerID}/${e.modelID}`;
    const old = before.get(key);
    if (!old) added.push(key);
    else {
      if (old.input !== e.input || old.output !== e.output || old.context !== e.context || old.maxOutput !== e.maxOutput || old.variants.join(",") !== e.variants.join(",") || old.policyClass !== e.policyClass || old.description !== e.description || old.enabled !== e.enabled || (old.revision ?? "") !== (e.revision ?? "")) updated.push(key);
      if (old.revision && e.revision && old.revision !== e.revision) {
        revisionChanges.push({ model: key, from: old.revision, to: e.revision });
        store.audit("model_revision_changed", { model: key, from: old.revision, to: e.revision });
      }
    }
  }
  const providers = Array.from(new Set(entries.map((e) => e.providerID)));
  const keepByProvider = new Map<string, string[]>();
  for (const e of entries) {
    const arr = keepByProvider.get(e.providerID) ?? [];
    arr.push(e.modelID);
    keepByProvider.set(e.providerID, arr);
  }
  const removed: string[] = [];
  for (const p of providers) {
    const keep = keepByProvider.get(p) ?? [];
    for (const old of store.listModels(p)) if (!keep.includes(old.modelID)) removed.push(`${p}/${old.modelID}`);
  }
  store.upsertModels(entries);
  for (const p of providers) store.deleteModelsNotIn(p, keepByProvider.get(p) ?? []);
  const rawJson = JSON.stringify(entries.map((e) => ({ providerID: e.providerID, modelID: e.modelID, name: e.name, free: e.free, context: e.context, maxOutput: e.maxOutput, input: e.input, output: e.output, variants: e.variants, policy: e.policyClass })));
  store.saveCatalogSnapshot(entries.length, rawJson, opts.includeModelsDev ? "live+models.dev" : "live");
  if (store.getSetting<number>("priors_seeded", 0) === 0) {
    try {
      seedPriors(store);
      store.setSetting("priors_seeded", 1);
    } catch {}
  } else {
    // Refresh shipped priors on sync so policy data updates propagate to the DB view.
    try {
      seedPriors(store);
    } catch {}
  }
  let freePool: SyncResult["freePool"];
  let freeDiscovered: string[] = [];
  let freeRemoved: string[] = [];
  const settings = getGlobalSettings(store);
  if (settings.freePoolAutoDiscover !== false) {
    try {
      const fp = reconcileFreePool(store, { live: entries, trainOnDataAllowed: settings.allowTrainOnDataModels, freeCooldownMs: settings.freeCooldownMs });
      freeDiscovered = fp.discovered;
      freeRemoved = fp.removedNow;
      freePool = { liveFree: fp.liveFree, accessible: fp.accessible, blocked: fp.blocked, trainBlocked: fp.trainBlocked, untested: fp.untested, removed: fp.removed };
    } catch {}
  }
  const snap = store.lastCatalogSnapshot();
  return { at: Date.now(), total: entries.length, added, removed, updated, revisionChanges, providers, modelsDev: metaMap.size > 0, snapshotAt: snap?.createdAt, freeDiscovered, freeRemoved, freePool };
}

export function catalogAgeMs(store: RouterStore): number | null {
  const snap = store.lastCatalogSnapshot();
  return snap ? Date.now() - snap.createdAt : null;
}
