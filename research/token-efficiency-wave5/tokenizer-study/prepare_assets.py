"""Download version-pinned public tokenizer data and wheel files for this research only."""
import hashlib
import json
import sys
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from packaging.tags import sys_tags
from packaging.utils import parse_wheel_filename

MAX_BYTES = 20_000_000
PACKAGES = [("tiktoken", "0.12.0"), ("regex", "2025.11.3"), ("tokenizers", "0.21.4")]
QWEN_REVISION = "c03e6d358207e414f1eca0bb1891e29f1db0e242"
RANKS = {
    "cl100k_base": "223921b76ee99bde995b7ff738513eef100fb51d18c93597a113bcffe865b2a7",
    "o200k_base": "446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d",
}

def fetch(url):
    if urlsplit(url).scheme != "https":
        raise ValueError("HTTPS required")
    req = Request(url, headers={"User-Agent":"NSE-Wave5-Tokenizer-Study"})
    with urlopen(req, timeout=30) as stream:
        if urlsplit(stream.geturl()).scheme != "https":
            raise ValueError("HTTPS required after redirect")
        payload = stream.read(MAX_BYTES + 1)
    if len(payload) > MAX_BYTES:
        raise ValueError("Artifact exceeds research size cap")
    return payload

def place(path, payload, expected=None):
    digest = hashlib.sha256(payload).hexdigest()
    if expected and digest != expected:
        raise ValueError(f"Artifact digest mismatch: {path.name}")
    path.write_bytes(payload)
    return digest

def main(root):
    wheels = root/"wheels"
    cache = root/"rank-cache"
    wheels.mkdir(parents=True, exist_ok=True)
    cache.mkdir(parents=True, exist_ok=True)
    supported = {tag:index for index,tag in enumerate(sys_tags())}
    observations = []
    for package,version in PACKAGES:
        meta = f"https://pypi.org/pypi/{package}/{version}/json"
        items = json.loads(fetch(meta))["urls"]
        choices = []
        for item in items:
            if item["packagetype"] != "bdist_wheel" or item["yanked"]:
                continue
            _,_,_,tags = parse_wheel_filename(item["filename"])
            priority = min((supported[t] for t in tags if t in supported),default=None)
            if priority is not None:
                choices.append((priority,item["filename"],item))
        if not choices:
            raise ValueError(f"No compatible wheel: {package}")
        _,name,item = min(choices,key=lambda row:row[:2])
        data = fetch(item["url"])
        sha = place(wheels/name,data,item["digests"]["sha256"])
        observations.append({"name":package,"version":version,"file":name,"url":item["url"],
                             "metadata":meta,"sha256":sha,"bytes":len(data),
                             "integrity":"matches_release_metadata"})
    for name,expected in RANKS.items():
        url = f"https://openaipublic.blob.core.windows.net/encodings/{name}.tiktoken"
        data = fetch(url)
        filename = hashlib.sha1(url.encode()).hexdigest()
        digest = place(cache/filename,data,expected)
        observations.append({"name":name,"url":url,"file":filename,"sha256":digest,"bytes":len(data),
                             "integrity":"matches_tiktoken_v0.12.0_source"})
    url = f"https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct/resolve/{QWEN_REVISION}/tokenizer.json"
    qwen = fetch(url)
    obj = json.loads(qwen)
    if obj["model"]["type"] != "BPE":
        raise ValueError("Expected a BPE tokenizer definition")
    digest = place(root/"qwen-tokenizer.json",qwen)
    observations.append({"name":"Qwen2.5-Coder-7B-Instruct","revision":QWEN_REVISION,
                         "url":url,"file":"qwen-tokenizer.json","sha256":digest,"bytes":len(qwen),
                         "integrity":"content_observed_at_revision; reproductions compare_manifest"})
    print(json.dumps(observations,indent=2,ensure_ascii=False))

if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: prepare_assets.py SCRATCH_DIRECTORY")
    main(Path(sys.argv[1]))
