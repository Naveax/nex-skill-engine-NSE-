#!/usr/bin/env python3
"""Merge research evidence, preserve sources and separate unreviewed hits from admitted metadata."""
import pathlib, json, csv, collections, re
from urllib.parse import urlsplit
ROOT=pathlib.Path(__file__).resolve().parents[1]
D=ROOT/'discovery'; I=ROOT/'inventories'; I.mkdir(exist_ok=True)
def jrows(path):
 if not path.exists(): return []
 return [json.loads(s) for s in path.read_text(encoding='utf-8').splitlines() if s.strip()]
def jread(path):
 return json.loads(path.read_text(encoding='utf-8')) if path.exists() else []
def dump(path,data):
 path.parent.mkdir(parents=True,exist_ok=True);path.write_text(json.dumps(data,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
def jl(path,rows):
 with path.open('w',encoding='utf-8') as f:
  for r in rows:f.write(json.dumps(r,ensure_ascii=False,separators=(',',':'))+'\n')
def repo_key(r):
 u=r.get('canonical_url') or r.get('url') or r.get('repository_url')
 if not u:return None
 p=urlsplit(u)
 host=p.hostname
 if not host:return None
 path=p.path.rstrip('/')
 if host=='github.com':
  seg=path.strip('/').split('/')
  if len(seg)<2:return None
  return 'github.com/'+('/'.join(seg[:2])).removesuffix('.git').lower()
 if host in ('gitlab.com','gitee.com','bitbucket.org','codeberg.org'):return host+path.lower()
 return None
levels=['L0','L1','L2','L3']
def lvl(r):return r.get('review_level',r.get('level','L0'))
records={}; aliases={}; dup=collections.Counter(); raw=0; observations=[]
def ingest(r,source,metadata=False):
 global raw
 k=repo_key(r)
 if not k:return
 ident=r.get('repository_id',r.get('id'))
 if isinstance(ident,int) or (isinstance(ident,str) and ident.isdigit()):
  # GitHub stable identity, other platforms separate.
  ident=k.split('/')[0]+':'+str(ident)
 else:ident=None
 if ident and ident in aliases:k=aliases[ident]
 elif ident:aliases[ident]=k
 name=r.get('full_name') or r.get('name') or '/'.join(k.split('/')[1:])
 u=r.get('canonical_url') or r.get('url') or 'https://'+k
 if k in records:dup[k]+=1
 else:records[k]={'repository_id':r.get('repository_id',r.get('id')),'name':name,'canonical_url':u,'review_level':'L0','relevance':'candidate_unreviewed','source_evidence':[],'technical_categories':[]}
 rec=records[k]; old=lvl(rec); level=lvl(r)
 if level not in levels:level='L0'
 if metadata:
  mapping={'repository_id':['repository_id','id'],'name':['full_name','name'],'canonical_url':['canonical_url','url'],'source_url':['source_url','evidence'],'upstream_url':['upstream_url','parent','source'],'fork':['fork'],'owner':['owner'],'organization':['organization'],'default_branch':['default_branch'],'head_commit_sha':['head_commit_sha','head_sha'],'release_version':['release_version'],'created_at':['created_at'],'last_update':['last_update','updated_at','pushed_at'],'stars':['stars'],'forks':['forks'],'contributors':['contributors'],'open_issues':['open_issues'],'archived':['archived'],'language':['language'],'license_spdx':['license_spdx','license'],'license_file_source':['license_file_source','license_url','license_evidence'],'repository_size_kib':['repository_size_kib','repo_size_kb','size_kib'],'purpose':['purpose','description','role'],'license_review_status':['license_review_status','license_evidence'],'last_verified':['verified_on','last_verified','verified_date']}
  for field,ks in mapping.items():
   for v in ks:
    val=r.get(v)
    if val is not None and val!='UNKNOWN' and (rec.get(field) is None or levels.index(level)>=levels.index(old)):
     rec[field]=val;break
  rec['relevance']='reviewed_candidate'
 else:
  for field in ['owner','default_branch','archived','size_kib']:
   if rec.get(field) is None and r.get(field) is not None:rec[field]=r[field]
  # do not copy unreviewed external descriptions into executable content.
  raw+=1
 if levels.index(level)>levels.index(old):rec['review_level']=level
 cats=r.get('technical_categories') or []
 if isinstance(cats,list):rec['technical_categories']=sorted(set(rec['technical_categories']+[v for v in cats if isinstance(v,int)]))
 refs=r.get('source_evidence') or []
 if not isinstance(refs,list):refs=[refs]
 refs += [r.get('evidence'),r.get('head_evidence'),r.get('source_url')]
 for ref in refs:
  if isinstance(ref,str) and ref.startswith('https://') and ref not in rec['source_evidence']:rec['source_evidence'].append(ref)
 if source not in rec.setdefault('input_files',[]):rec['input_files'].append(source)
 observations.append({'repository_key':k,'source':source,'observed_name':name,'query':r.get('query'),'page':r.get('page',1 if 'root_discovery' in source else None),'review_level':level})
for p in [D/'root_discovery.jsonl',D/'root_page2_discovery.jsonl',*D.glob('alt-*/hits.jsonl')]:
 for r in jrows(p):ingest(r,str(p.relative_to(ROOT)))
for p in [D/'skill_repository_metadata.jsonl',D/'skill_additional_repository_metadata.jsonl',D/'technical_inventory.jsonl',D/'global_verified_metadata.jsonl',D/'academic_security_candidates.jsonl']:
 for r in jrows(p):
  if p.name=='academic_security_candidates.jsonl': r['review_level']='L0' # docs/links not full repository metadata
  ingest(r,str(p.relative_to(ROOT)),metadata=True)
# Code search result URLs are file leads, not evidence of exact filename matches or relevance.
for row in jread(D/'code_search_evidence.json'):
 for url in row.get('urls',[]):
  k=repo_key({'url':url})
  if k:
   host,owner,name=k.split('/')[:3]
   if host=='github.com':ingest({'url':'https://'+k,'name':owner+'/'+name,'query':'code:'+row['q'],'level':'L0'},'discovery/code_search_evidence.json')
# Metadata fields from targeted source records must survive the consolidated view.
for r in jrows(D/'technical_inventory.jsonl'):
 k=repo_key(r)
 ident=r.get('repository_id')
 if ident is not None:k=aliases.get('github.com:'+str(ident),k)
 if k in records:
  for f in ('algorithms','data_structures','dependencies','test_evidence','nse_donors','deep_review_scope','license_verified_detail','production_readiness'):
   if r.get(f) is not None:records[k][f]=r[f]
# Skill metadata canonical names may have multiple aliases. Name and ID retained; source identity separately logged.
# Source review levels are escalated only with an explicit review record, not merely presence of a donor.
for p in [ROOT/'donor-analysis'/'DONOR_COMPONENTS.jsonl']:
 for r in jrows(p):
  k=repo_key(r)
  if not k or k not in records:continue
  rec=records[k]
  if r.get('commit_sha') and re.fullmatch(r'[a-f0-9]{40}',r['commit_sha']) and r.get('file_path') and r.get('symbol'):
   rec.setdefault('source_donor_ids',[]).append(r.get('donor_id'))
   if r.get('commit_sha') and not rec.get('head_commit_sha'):rec['reviewed_commit_sha']=r['commit_sha']
   if lvl(rec) in ('L0','L1'):rec['review_level']='L2'
   rec['relevance']='reviewed_candidate'
   c=r.get('category_id')
   if isinstance(c,int):rec['technical_categories']=sorted(set(rec['technical_categories']+[c]))
# Preserve nulls for fields on reviewed candidates. Sparse L0 rows use schema defaults.
required=['upstream_url','fork','organization','head_commit_sha','release_version','last_update','created_at','stars','forks','contributors','open_issues','archived','language','license_spdx','license_file_source','repository_size_kib','estimated_working_size','purpose','technical_architecture','algorithms','data_structures','dependencies','transitive_dependency_risk','windows','linux','macos','cpu','gpu','ram','offline','external_api','model_dependency','skill_count','test_count','test_evidence','benchmark','token_claims','measured_token_optimization','cost_optimization','security_risk','vulnerabilities','production_readiness','reusable_components','tokonom_overlap','integration_complexity','last_verified']
for r in records.values():
 if lvl(r)!='L0':
  for k in required:r.setdefault(k,None)
 if not r['source_evidence']:r['source_evidence']=[r['canonical_url']]
 r['unknown_fields']=[k for k in required if r.get(k) is None] if lvl(r)!='L0' else None
ordered=sorted(records.values(),key=lambda r:(-levels.index(lvl(r)),r['name'].casefold()))
jl(I/'REPOSITORY_INVENTORY.jsonl',ordered)
fields=['repository_id','name','canonical_url','review_level','relevance','license_spdx','head_commit_sha','last_update','stars','fork','language','purpose','technical_categories']
with (I/'REPOSITORY_INVENTORY.csv').open('w',encoding='utf-8',newline='') as f:
 w=csv.DictWriter(f,fields,extrasaction='ignore');w.writeheader();w.writerows(ordered)
dump(I/'REPOSITORY_DUPLICATES.json',{'duplicate_observations':sum(dup.values()),'keys_with_multiple_observations':len(dup),'by_source_identity':dict(dup),'forks_are_distinct_until_upstream_relationship_reviewed':True,'semantic_duplicate_status':'NOT_RUN'})
dump(I/'REPOSITORY_CLASSIFICATION.json',{'by_level':dict(collections.Counter(lvl(r) for r in ordered)),'by_platform':dict(collections.Counter(urlsplit(r['canonical_url']).hostname for r in ordered)),'reviewed_by_category':{str(i):[r['name'] for r in ordered if i in r['technical_categories']] for i in range(1,121)},'warning':'Search candidates are unreviewed relevance, not a count of verified relevant repositories. L2 means source evidence, not full L3. L1 may reflect unknown license; adoption forbidden until adequate evidence.'})
# One central observation log excludes repeated large metadata, preserving trace to originals.
jl(D/'DISCOVERY_LOG.jsonl',observations)
query_paths=[*D.glob('*query*log.jsonl'),*D.glob('*search_log.jsonl'),*D.glob('alt-*/queries.jsonl')]
query_paths=sorted(set(query_paths))
jl(D/'SEARCH_QUERY_LOG.jsonl',[dict(r,source_file=str(p.relative_to(ROOT))) for p in query_paths for r in jrows(p)])
# provisional shortlist intentionally not a fabricated score; ordered by review depth then name.
reviewed=[x for x in ordered if lvl(x)!='L0']
(I/'TOP_100_REPOSITORIES.md').write_text('# Technical review queue (not a quality ranking)\n\nFirst 100 metadata/source reviewed candidates, ordered by evidence level and name. No arbitrary technical score without sufficient evidence. Stars do not determine quality.\n\n| # | Repository | Level | License metadata |\n|---:|---|---|---|\n'+'\n'.join(f"| {i} | [{r['name']}]({r['canonical_url']}) | {lvl(r)} | {r.get('license_spdx') or 'UNKNOWN'} |" for i,r in enumerate(reviewed[:100],1))+'\n',encoding='utf-8')
groups=[('Skill data',range(1,11)),('Compiler',range(11,21)),('Routing',range(21,31)),('Execution',range(31,41)),('Generation',range(41,51)),('Code access',range(51,61)),('Memory',range(61,71)),('Retrieval',range(71,81)),('Token',range(81,91)),('Cache/storage',range(91,101)),('Security',range(101,111)),('Agent economics',range(111,121))]
md='# Category shortlist — provisional\n\nEvidence-depth ordering, no universal winner. Metadata-only candidates require deep review/benchmark.\n'
for title,rg in groups:
 md+='\n## '+title+'\n'
 chosen=[r for r in reviewed if set(r['technical_categories'])&set(rg)][:12]
 md+='\n'.join(f"- [{r['name']}]({r['canonical_url']}) — {lvl(r)}, {r.get('license_spdx') or 'license UNKNOWN'}" for r in chosen) or '- No individually classified candidate yet; see coverage matrix.'
 md+='\n'
(I/'TOP_REPOSITORIES_BY_CATEGORY.md').write_text(md,encoding='utf-8')
stats={'raw_search_observations':raw,'all_observations':len(observations),'unique_repository_candidates':len(records),'levels_exclusive':dict(collections.Counter(lvl(r) for r in ordered)),'L1_or_above':sum(lvl(r)!='L0' for r in ordered),'L2_or_above':sum(lvl(r) in ('L2','L3') for r in ordered),'duplicate_observations':sum(dup.values()),'unknown_relevance':sum(r['relevance']=='candidate_unreviewed' for r in ordered),'license_metadata_identified':sum(bool(r.get('license_spdx')) and r['license_spdx'] not in ('UNKNOWN','NOASSERTION') for r in ordered),'query_log_entries':sum(len(jrows(p)) for p in query_paths)}
dump(ROOT/'master'/'INVENTORY_COUNTS.json',stats);print(json.dumps(stats,indent=2))
