#!/usr/bin/env python3
"""Validate research delivery format, internal shape, identities and file checksums."""
import pathlib,json,csv,re,hashlib,sys,collections
ROOT=pathlib.Path(__file__).resolve().parents[1]
REQUIRED="""MASTER_RESEARCH.md EXECUTIVE_SUMMARY.md RESEARCH_SCOPE.json RESEARCH_STATUS.json COVERAGE_MATRIX.json SEARCH_QUERY_LOG.jsonl DISCOVERY_LOG.jsonl REPOSITORY_INVENTORY.jsonl REPOSITORY_INVENTORY.csv REPOSITORY_CLASSIFICATION.json REPOSITORY_DUPLICATES.json TOP_100_REPOSITORIES.md TOP_REPOSITORIES_BY_CATEGORY.md SKILL_LIBRARY_INVENTORY.json SKILL_LIBRARY_COMPARISON.md DATASET_INVENTORY.json DATASET_OVERLAP_ANALYSIS.md SKILL_FORMAT_MATRIX.json DOWNLOAD_MANIFEST.json TECHNOLOGY_MATRIX.json DONOR_COMPONENTS.jsonl DONOR_MAP.md ALGORITHM_CATALOG.json SOURCE_REVIEW_REPORT.md COMPETITOR_ANALYSIS.md INTEGRATION_COMPLEXITY_MATRIX.json TOKEN_OPTIMIZATION_METHODS.json TOKEN_OPTIMIZATION_METHODS.md TOKEN_CLAIMS_VERIFICATION.json MODEL_CALL_ELIMINATION.md ZERO_API_EXECUTION_RESEARCH.md PAPER_INVENTORY.json ACADEMIC_RESEARCH_REPORT.md REPRODUCIBILITY_MATRIX.json LICENSE_MATRIX.json SECURITY_ANALYSIS.md THREAT_MODEL.md SUPPLY_CHAIN_RISK_MATRIX.json SKILL_QUARANTINE_POLICY.md TOKONOM_FEATURE_MATRIX.json TOKONOM_INTEGRATION_MATRIX.json TOKONOM_REUSE_PLAN.md OVERLAP_AND_REDUNDANCY_REPORT.md ARCHITECTURE_ALTERNATIVES.md PROPOSED_ARCHITECTURE.md DATA_STORAGE_PLAN.md SKILL_COMPILER_DESIGN.md RUNTIME_DESIGN.md IMPLEMENTATION_ROADMAP.md BENCHMARK_PLAN.md BENCHMARK_MATRIX.json BASELINE_COMPARISON_PLAN.md ACCEPTANCE_CRITERIA.json BLOCKED.md KNOWN_LIMITATIONS.md AGENT_REPORT.md NEXT_AGENT_HANDOFF.md SHA256SUMS""".split()
def files():return sorted(p for p in ROOT.rglob('*') if p.is_file() and '__pycache__' not in p.parts)
def read(p):return json.loads(p.read_text(encoding='utf-8'))
def jl(p):return [json.loads(x) for x in p.read_text(encoding='utf-8').splitlines() if x.strip()]
def hashf(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def verify(check_manifest=True):
 fs=files(); by_name=collections.defaultdict(list)
 for p in fs:by_name[p.name].append(p)
 failures=[];result={'required_files':len(REQUIRED),'required_files_present':0,'json_files':0,'jsonl_files':0,'jsonl_rows':0,'csv_files':0,'markdown_files':0,'sha256_manifest_entries':0,'sha256_matched':0}
 for name in REQUIRED:
  if name=='SHA256SUMS' and not check_manifest:continue
  if len(by_name.get(name,[]))!=1:failures.append('required file missing or duplicate: '+name)
  elif by_name[name][0].stat().st_size==0:failures.append('empty: '+name)
  else:result['required_files_present']+=1
 for p in fs:
  try:
   if p.suffix=='.json':read(p);result['json_files']+=1
   elif p.suffix=='.jsonl':result['jsonl_rows']+=len(jl(p));result['jsonl_files']+=1
   elif p.suffix=='.csv':
    with p.open(encoding='utf-8',newline='') as f:list(csv.DictReader(f))
    result['csv_files']+=1
   elif p.suffix=='.md':result['markdown_files']+=1
  except Exception as e:failures.append(str(p.relative_to(ROOT))+': '+str(e))
 try:
  inp=jl(ROOT/'inventories/REPOSITORY_INVENTORY.jsonl')
  found=[r['canonical_url'].rstrip('/').casefold() for r in inp]
  assert len(found)==len(set(found)), 'duplicate canonical URLs'
  with (ROOT/'inventories/REPOSITORY_INVENTORY.csv').open(encoding='utf-8',newline='') as f:c=list(csv.DictReader(f))
  assert len(c)==len(inp), 'CSV count mismatch'
  assert [x['canonical_url'] for x in c]==[x['canonical_url'] for x in inp], 'CSV URL order mismatch'
  status=read(ROOT/'master/RESEARCH_STATUS.json')
  assert len(inp)==status['unique_repository_candidates'],'inventory count mismatch'
  assert dict(collections.Counter(r['review_level'] for r in inp))==status['levels_exclusive'],'level count mismatch'
  matrix=read(ROOT/'master/COVERAGE_MATRIX.json')['rows']
  assert set(x['category_id'] for x in matrix)==set(range(1,121)) and len(matrix)==120,'category mismatch'
  assert all((ROOT/p).is_file() for x in matrix for p in x['evidence_refs']),'missing evidence ref'
  d=jl(ROOT/'donor-analysis/DONOR_COMPONENTS.jsonl')
  assert len(set(x['donor_id'] for x in d))==status['donor_components']==len(d),'donor identity discrepancy'
  assert all(re.fullmatch('[a-f0-9]{40}',x['commit_sha']) and x['file_path'] and x['symbol'] for x in d),'donor incomplete'
  t=read(ROOT/'evidence/tokonom_fetch.json')
  assert len(t)==44 and all(x['blob_match'] for x in t),'Tokonom evidence count discrepancy'
  result['cross_file_consistency']='PASS'
 except Exception as e:failures.append('cross file: '+str(e))
 if check_manifest:
  try:
   entries={}
   for line in (ROOT/'manifests/SHA256SUMS').read_text().splitlines():
    h,p=line.split('  ',1)
    assert p not in entries and re.fullmatch('[a-f0-9]{64}',h),'bad manifest row'
    parts=pathlib.PurePosixPath(p).parts
    assert parts and '..' not in parts and not pathlib.PurePosixPath(p).is_absolute(),'unsafe path'
    entries[p]=h
   expected={str(p.relative_to(ROOT)) for p in fs if p!=ROOT/'manifests/SHA256SUMS'}
   assert expected==set(entries),'manifest file coverage mismatch'
   result['sha256_manifest_entries']=len(entries)
   for p,h in entries.items():
    if hashf(ROOT/p)==h:result['sha256_matched']+=1
    else:failures.append('checksum mismatch: '+p)
  except Exception as e:failures.append('manifest: '+str(e))
 result['failures']=failures; result['status']='PASS' if not failures else 'FAIL';return result
if __name__=='__main__':
 if '--manifest' in sys.argv:
  p=ROOT/'manifests/SHA256SUMS';p.write_text(''.join(f'{hashf(f)}  {f.relative_to(ROOT)}\n' for f in files() if f!=p))
 r=verify(check_manifest='--preflight' not in sys.argv)
 print(json.dumps(r,indent=2));raise SystemExit(0 if r['status']=='PASS' else 1)
