"""Bounded, resumable page-2 GitHub metadata discovery from Wave 3. No API tokens."""
import csv
import hashlib
import json
import re
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

HERE = Path(__file__).resolve().parent
WAVE3 = HERE.parents[1] / "token-efficiency-wave3" / "discovery"
LOG = HERE / "PAGE2_SEARCH_LOG.jsonl"
CANDIDATES = HERE / "PAGE2_CANDIDATES.csv"
FIELDS = ["query_id", "url", "language", "license_label", "already_seen_wave3"]

def read_jsonl(path):
    with path.open() as stream:
        for line in stream:
            yield json.loads(line)

def read_candidates(path):
    if path.exists():
        with path.open() as stream:
            yield from csv.DictReader(stream)

def write_log(data):
    with LOG.open("a") as stream:
        stream.write(json.dumps(data, ensure_ascii=False) + "\n")

def main():
    old = {row["canonical_url"].lower() for row in read_jsonl(WAVE3 / "DISCOVERY_CANDIDATES.jsonl")}
    first = {row["id"]: row for row in read_jsonl(WAVE3 / "SEARCH_LOG.jsonl") if row["status"]=="OK"}
    done = {row["id"] for row in read_jsonl(LOG) if row["status"]=="OK"} if LOG.exists() else set()
    saved = {(row["query_id"], row["url"].lower()) for row in read_candidates(CANDIDATES)}
    eligible = {ident for ident, row in first.items() if row["total_reported"] > row["returned"]}
    for ident in sorted(eligible - done):
        previous = first.get(ident)
        query = previous["query"]
        entry = {"id":ident,"query":query,"page":2,"per_page":100}
        url = "https://api.github.com/search/repositories?" + urlencode(
            dict(q=query, per_page=100, page=2, sort="stars", order="desc"))
        try:
            with urlopen(Request(url, headers={"User-Agent":"NSE-Wave4-Discovery",
                                                "Accept":"application/vnd.github+json"}), timeout=22) as r:
                data = r.read(5_000_001)
                if len(data) > 5_000_000:
                    write_log(dict(entry, status="RESPONSE_BOUND_EXCEEDED"))
                    return
                rate_remaining = r.headers.get("X-RateLimit-Remaining")
        except HTTPError as exc:
            write_log(dict(entry, status="HTTP_ERROR", code=exc.code,
                           retry_after=exc.headers.get("Retry-After")))
            if exc.code in (403, 429):
                return
            time.sleep(8)
            continue
        except (URLError, TimeoutError) as exc:
            write_log(dict(entry, status="NETWORK_ERROR", error=type(exc).__name__))
            time.sleep(8)
            continue

        result = json.loads(data)
        rows = []
        for record in result["items"]:
            uri = record.get("html_url", "")
            key = (ident, uri.lower())
            if record.get("private") or not re.fullmatch(r"https://github.com/[\w.-]+/[\w.-]+", uri):
                continue
            if key in saved:
                continue
            saved.add(key)
            rows.append([ident, uri, record.get("language"), (record.get("license") or {}).get("spdx_id"),
                         str(uri.lower() in old).lower()])
        needs_header = not CANDIDATES.exists() or CANDIDATES.stat().st_size == 0
        with CANDIDATES.open("a", newline="") as stream:
            writer = csv.writer(stream)
            if needs_header:
                writer.writerow(FIELDS)
            writer.writerows(rows)
        write_log(dict(entry,status="OK",returned=len(result["items"]),total_reported=result["total_count"],
                       retained_new_rows=len(rows),incomplete=result["incomplete_results"],
                       response_sha256=hashlib.sha256(data).hexdigest(),rate_remaining=rate_remaining))
        if rate_remaining == "0":
            return
        time.sleep(8)

if __name__ == "__main__":
    main()
