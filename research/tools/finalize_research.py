#!/usr/bin/env python3
import pathlib,json,collections,re,hashlib,csv,sys
R=pathlib.Path(__file__).resolve().parents[1]
def read(p):return json.loads((R/p).read_text())
def rows(p):return [json.loads(x) for x in (R/p).read_text().splitlines() if x.strip()]
def dump(p,d):(R/p).write_text(json.dumps(d,ensure_ascii=False,indent=2)+'\n')
# Category-specific notes and technical evidence. A design/metadata evaluation is not a completion claim.
tech={x['category_id']:x for x in read('repositories/TECHNOLOGY_MATRIX.json')}
group_refs=[
 ['skill-libraries/SKILL_LIBRARY_INVENTORY.json','datasets/DATASET_INVENTORY.json','discovery/SEED_MATRIX.json','discovery/PLATFORM_COVERAGE.json'],
 ['architecture/SKILL_COMPILER_DESIGN.md','datasets/DATASET_OVERLAP_ANALYSIS.md','donor-analysis/DONOR_COMPONENTS.jsonl','algorithms/ALGORITHM_CATALOG.json'],
 ['architecture/PROPOSED_ARCHITECTURE.md','donor-analysis/DONOR_COMPONENTS.jsonl','papers/ACADEMIC_RESEARCH_REPORT.md'],
 ['architecture/RUNTIME_DESIGN.md','security/THREAT_MODEL.md','repositories/COMPETITOR_ANALYSIS.md'],
 ['architecture/SKILL_COMPILER_DESIGN.md','token-optimization/ZERO_API_EXECUTION_RESEARCH.md','donor-analysis/DONOR_COMPONENTS.jsonl'],
 ['tokonom-integration/TOKONOM_FEATURE_MATRIX.json','repositories/SOURCE_REVIEW_REPORT.md','donor-analysis/DONOR_COMPONENTS.jsonl'],
 ['tokonom-integration/TOKONOM_FEATURE_MATRIX.json','papers/PAPER_INVENTORY.json','algorithms/ALGORITHM_CATALOG.json'],
 ['architecture/DATA_STORAGE_PLAN.md','repositories/TECHNOLOGY_MATRIX.json','benchmarks/BENCHMARK_PLAN.md'],
 ['token-optimization/TOKEN_OPTIMIZATION_METHODS.json','token-optimization/TOKEN_CLAIMS_VERIFICATION.json','papers/ACADEMIC_RESEARCH_REPORT.md'],
 ['architecture/DATA_STORAGE_PLAN.md','tokonom-integration/TOKONOM_FEATURE_MATRIX.json','donor-analysis/DONOR_COMPONENTS.jsonl'],
 ['security/SECURITY_ANALYSIS.md','security/THREAT_MODEL.md','security/SUPPLY_CHAIN_RISK_MATRIX.json','licensing/LICENSE_MATRIX.json'],
 ['benchmarks/ACCEPTANCE_CRITERIA.json','benchmarks/BENCHMARK_MATRIX.json','tokonom-integration/TOKONOM_REUSE_PLAN.md']
]
lic=read('licensing/TECHNICAL_LICENSE_MATRIX.json'); skill=read('licensing/SKILL_LICENSE_MATRIX.json')
dump('licensing/LICENSE_MATRIX.json',{'scope':'SPDX metadata and selected pinned-file evidence only; not legal clearance. Separate entries may describe same canonical source/component; do not sum rows as unique licenses. Unknown/noassertion/custom and copyleft require explicit rights review.','technical_rows':lic,'skill_rows':skill['rows'],'dataset_metadata':'datasets/DATASET_INVENTORY.json','policy':'licensing/SKILL_LICENSE_ANALYSIS.md'})
cats=[]
for l in (R/'master/category_scope.tsv').read_text().splitlines():
 i,name,note=l.split('|');i=int(i);t=tech.get(i,{})
 refs=group_refs[(i-1)//10]
 cats.append({'category_id':i,'category':name,'status':'PARTIAL','evaluation':note,'technical_candidate_count':t.get('technical_candidate_count',0),'candidate_names':t.get('candidate_names',[]),'pinned_donors':t.get('pinned_donors',[]),'evidence_refs':refs,'remaining':'Independently validate candidate source/test/dependency and comparative benchmark; comprehensive discovery not saturated.'})
dump('master/COVERAGE_MATRIX.json',{'scope':'120 individual design/research evaluations; evidence depth varies. A partial row is not PASS or a completed research package.','counts':dict(collections.Counter(c['status'] for c in cats)),'rows':cats})
# Verify source observations and rates across real queries; later page counts recomputed using preserved raw rows.
source_rows=rows('discovery/root_discovery.jsonl')+rows('discovery/root_page2_discovery.jsonl')
qs=rows('discovery/root_query_log.jsonl')+rows('discovery/root_page2_log.jsonl')
seen=set();rates=[]
for q in qs:
 matches=[v for v in source_rows if v['query']==q['query'] and v.get('page',1)==q['page']]
 new=sum(1 for id in set(v['id'] for v in matches) if id not in seen);seen.update(v['id'] for v in matches)
 rates.append({'query':q['query'],'page':q['page'],'returned':len(matches),'new_ids':new,'new_id_rate':new/len(matches) if matches else None,'cumulative_ids':len(seen)})
dump('discovery/DISCOVERY_YIELD.json',{'scope':'raw candidate ID novelty only, not independently judged relevant discovery saturation','rows':rates,'unique':len(seen),'raw_observations':len(source_rows),'first_batch_new_rate':sum(x['new_ids'] for x in rates[:10])/sum(x['returned'] for x in rates[:10]),'last_batch_new_rate':sum(x['new_ids'] for x in rates[-10:])/sum(x['returned'] for x in rates[-10:]),'relevant_saturation':'NOT_RUN'})
stats=read('master/INVENTORY_COUNTS.json')
donors=rows('donor-analysis/DONOR_COMPONENTS.jsonl')
assert len(set(x['donor_id'] for x in donors))==len(donors)
assert all(re.fullmatch('[a-f0-9]{40}',x['commit_sha']) and x['file_path'] and x['symbol'] for x in donors)
library=read('skill-libraries/SKILL_LIBRARY_INVENTORY.json')['libraries'];datasets=read('datasets/DATASET_INVENTORY.json')['datasets']
status=dict(stats)
status.update({'overall_status':'PARTIAL','production':'NO-GO','research_categories_evaluated':120,'categories_pass':0,'categories_partial':120,'categories_with_technical_candidate':sum(x['technical_candidate_count']>0 for x in cats),'categories_blocked':0,
 'skill_library_entries':len(library),'dataset_entries':len(datasets),'global_reported_total_skills':None,'global_verified_unique_skills':None,'pinned_tree_sample_occurrences':2751,'pinned_tree_sample_unique_blob_ids':2501,'donor_components':len(donors),'technical_algorithms':len(read('algorithms/ALGORITHM_CATALOG.json')),'paper_records':len(read('papers/PAPER_INVENTORY.json')) if isinstance(read('papers/PAPER_INVENTORY.json'),list) else 32,'security_candidate_records':len(rows('discovery/academic_security_candidates.jsonl')),'tokonom_target_blobs_matched':sum(x['blob_match'] for x in read('evidence/tokonom_fetch.json')),'tokonom_feature_rows':len(read('tokonom-integration/TOKONOM_FEATURE_MATRIX.json')),'seed_status':read('discovery/SEED_MATRIX.json')['counts'],'platform_status':read('discovery/PLATFORM_COVERAGE.json')['counts'],'work_packages':{f'A{i:02}':'PARTIAL' for i in range(1,21)},'paid_api_experiments_run':0,'actual_nse_benchmark_runs':0,'relevant_discovery_saturation':'NOT_RUN'})
dump('master/RESEARCH_STATUS.json',status)
# Extend donor map to include the skill team, no scored ranking fabricated.
p=R/'donor-analysis/DONOR_MAP.md'; s=p.read_text()
marker='## Consolidated skill source-review additions'
if marker in s:s=s.split(marker)[0]
s+='\n'+marker+'\n\n| Donor | Source | Symbol | Decision |\n|---|---|---|---|\n'
for x in donors:
 if x['donor_id'].startswith('SK-'):
  s+=f"| {x['donor_id']} | [{x['file_path']}]({x['repository_url']}/blob/{x['commit_sha']}/{x['file_path']}) | {x['symbol'].replace('|','/')} | {x.get('nse_reuse_decision','REVIEW').replace('|','/')} |\n"
p.write_text(s)
report='# Agent report — Global Research V2 checkpoint\n\n**PARTIAL / production NO-GO.** No runtime construction or paid API experiments.\n\n## Measured coverage\n\n'
for k,v in status.items():
 if isinstance(v,(int,str)) and not isinstance(v,bool):report+=f"- {k}: {v}\n"
report+='\nExclusive levels: '+json.dumps(stats['levels_exclusive'])+'; L0 includes unreviewed search hits. Separate higher-tier counts are cumulative. 48 pinned donor records are targeted mechanisms, not runnable accepted components. Cross-corpus global unique count UNKNOWN. All 120 categories evaluated as PARTIAL; 101 have targeted technical candidates; no category given global PASS.\n\nRepository preflight: main 41f662796f8e295d01503eb083c4781390fd233e; research branch opened from same SHA. Scoped first checkpoint ec7ce9fc8d0cffe3b226c7d7ec0aa3a5c8a93c7a. No unrelated files changed intentionally. Final remote identity to be checked after publication.\n\nActual validation: collector unit tests 4/4 from prior checkpoint; current JSON/JSONL, CSV, manifest and identity verification recorded separately. No runtime or provider benchmark run; design/academic/historical data separate. See BLOCKED.md and NEXT_AGENT_HANDOFF.md.\n'
(R/'reports/AGENT_REPORT.md').write_text(report)
print(json.dumps(status,ensure_ascii=False,indent=2))
