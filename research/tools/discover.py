#!/usr/bin/env python3
"""Read-only research collector. No cloning, arbitrary URLs, credential logging or execution."""
import argparse, datetime as dt, hashlib, json, os, pathlib, time, urllib.parse as up, urllib.request as ur, urllib.error as ue
HOSTS={'github':'https://api.github.com/search/repositories','gitlab':'https://gitlab.com/api/v4/projects','codeberg':'https://codeberg.org/api/v1/repos/search','gitee':'https://gitee.com/api/v5/search/repositories','bitbucket':'https://api.bitbucket.org/2.0/repositories'}
def utc(): return dt.datetime.now(dt.timezone.utc).isoformat()
def append(p, row):
    with p.open('a',encoding='utf-8') as f: f.write(json.dumps(row,ensure_ascii=False,separators=(',',':'))+'\n'); f.flush(); os.fsync(f.fileno())
def read(p):
    return [json.loads(l) for l in p.read_text(encoding='utf-8').splitlines() if l.strip()] if p.exists() else []
def request(platform,query,page,per):
    args={'github':{'q':query,'page':page,'per_page':per},'gitlab':{'search':query,'page':page,'per_page':per,'visibility':'public','simple':'true'},'codeberg':{'q':query,'page':page,'limit':per},'gitee':{'q':query,'page':page,'per_page':per},'bitbucket':{'q':'name ~ '+json.dumps(query),'page':page,'pagelen':per}}[platform]
    url=HOSTS[platform]+'?'+up.urlencode(args)
    headers={'Accept':'application/json','User-Agent':'NSE-research-collector/2.0'}
    # Optional token only to api.github.com; never persist it or forward on redirect.
    token=os.getenv('GITHUB_TOKEN') if platform=='github' else None
    if token: headers['Authorization']='Bearer '+token
    class NoRedirect(ur.HTTPRedirectHandler):
        def redirect_request(self,*a,**k): return None
    opener=ur.build_opener(NoRedirect)
    with opener.open(ur.Request(url,headers=headers),timeout=30) as r:
        raw=r.read(16_000_001)
        if len(raw)>16_000_000: raise ValueError('response exceeds cap')
        j=json.loads(raw)
        return j,dict(r.headers),hashlib.sha256(raw).hexdigest(),url
def rows(platform,j):
    if isinstance(j,list): return j,None
    return j.get({'github':'items','codeberg':'data','bitbucket':'values'}.get(platform,'items'),[]),j.get('total_count') if platform=='github' else j.get('size')
def canonical(platform,x):
    ident=x.get('id') or x.get('uuid'); name=x.get('full_name') or x.get('path_with_namespace') or x.get('name')
    url=x.get('html_url') or x.get('web_url') or x.get('links',{}).get('html',{}).get('href')
    if not ident or not url or not name: return None
    u=up.urlsplit(url)
    if u.scheme!='https' or u.hostname not in {'github.com','gitlab.com','codeberg.org','gitee.com','bitbucket.org'}: return None
    lic=x.get('license'); lic=lic.get('spdx_id') if isinstance(lic,dict) else None
    return dict(platform=platform,id=str(ident),full_name=name,url=url,description=x.get('description'),license_spdx=lic,updated_at=x.get('updated_at') or x.get('last_activity_at'),default_branch=x.get('default_branch'),stars=x.get('stargazers_count',x.get('star_count')),fork=x.get('fork'),level='L0',relevance='unreviewed')
def main():
    p=argparse.ArgumentParser(); p.add_argument('--platform',choices=HOSTS,required=True);p.add_argument('--query',action='append',required=True);p.add_argument('--pages',type=int,default=2);p.add_argument('--per-page',type=int,default=50);p.add_argument('--out',type=pathlib.Path,required=True);p.add_argument('--delay',type=float,default=7)
    a=p.parse_args()
    if not 1<=a.pages<=20 or not 1<=a.per_page<=100 or a.delay<1: p.error('bounded pages/per-page and delay>=1')
    a.out.mkdir(parents=True,exist_ok=True); log=a.out/'queries.jsonl'; data=a.out/'hits.jsonl'
    done={(r['platform'],r['query'],r['page']) for r in read(log) if r.get('status')=='OK'}
    seen={(r['platform'],r['id']) for r in read(data)}
    for query in a.query:
      for page in range(1,a.pages+1):
        if a.platform=='github' and (page-1)*a.per_page>=1000: break
        if (a.platform,query,page) in done: continue
        rec=dict(platform=a.platform,query=query,page=page,per_page=a.per_page,at=utc())
        try:
            j,h,digest,url=request(a.platform,query,page,a.per_page); vals,total=rows(a.platform,j); new=0
            for x in vals:
                row=canonical(a.platform,x)
                if row is None: continue
                k=(row['platform'],row['id'])
                if k not in seen: new+=1;seen.add(k)
                row.update(query=query,page=page,retrieved_at=rec['at']);append(data,row)
            rec.update(status='OK',response_sha256=digest,returned=len(vals),new_unique=new,total_reported=total,remaining=h.get('X-RateLimit-Remaining') or h.get('x-ratelimit-remaining'),url=url)
            append(log,rec)
            if rec['remaining']=='0': return 3
            if len(vals)<a.per_page: break
        except ue.HTTPError as e:
            rec.update(status='BLOCKED_OR_ERROR',http_status=e.code,retry_after=e.headers.get('Retry-After'),rate_reset=e.headers.get('X-RateLimit-Reset'));append(log,rec)
            if e.code in (403,429): return 3
            break
        except (OSError,ValueError) as e:
            rec.update(status='BLOCKED_OR_ERROR',error_type=type(e).__name__,error=str(e)[:200]);append(log,rec);break
        time.sleep(a.delay)
    return 0
if __name__=='__main__': raise SystemExit(main())
