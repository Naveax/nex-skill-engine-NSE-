"""Read tiny public package metadata samples; no artifact downloads or execution."""
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from hashlib import sha256
import argparse
import gzip
import io
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
import json

MAX_BYTES = 300_000
SAMPLES = {
    "pypi": ("https://pypi.org/simple/packaging/", "application/vnd.pypi.simple.v1+json", "packaging"),
    "cargo": ("https://index.crates.io/it/oa/itoa", "application/octet-stream", "itoa"),
    "go": ("https://proxy.golang.org/golang.org/x/text/@v/list", "text/plain", "golang.org/x/text"),
    "npm": ("https://registry.npmjs.org/semver/latest", "application/json", "semver"),
    "nuget": ("https://api.nuget.org/v3/registration5-gz-semver2/newtonsoft.json/index.json", "application/json", "Newtonsoft.Json"),
    "nuget_leaf": ("https://api.nuget.org/v3/registration5-gz-semver2/newtonsoft.json/13.0.3.json", "application/json", "Newtonsoft.Json@13.0.3"),
    "composer": ("https://repo.packagist.org/p2/psr/log.json", "application/json", "psr/log"),
}


class SameOriginOnly(HTTPRedirectHandler):
    """Limit this read-only probe to the explicitly selected registry."""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        original, destination = urlsplit(req.full_url), urlsplit(newurl)
        if (original.scheme, original.netloc) != (destination.scheme, destination.netloc):
            raise ValueError("CROSS_ORIGIN_REDIRECT")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def summarize(identifier, raw):
    if identifier == "cargo":
        entries = [json.loads(line) for line in raw.splitlines() if line.strip()]
        versions = {e["vers"] for e in entries}
        return {"release_records": len(entries), "unique_version_labels": len(versions),
                "reported_yanked_versions": sum(e.get("yanked") is True for e in entries),
                "records_with_rust_version": sum(bool(e.get("rust_version")) for e in entries)}
    if identifier == "go":
        labels = raw.decode("ascii").splitlines()
        return {"tag_labels": len(labels), "unique_tag_labels": len(set(labels))}
    data = json.loads(raw)
    if identifier == "pypi":
        files = data["files"]
        return {"artifact_metadata_rows": len(files),
                "rows_with_sha256": sum(bool(e.get("hashes", {}).get("sha256")) for e in files),
                "rows_marked_yanked": sum(e.get("yanked") is not False and e.get("yanked") is not None for e in files),
                "published_version_labels": len(data["versions"]) if "versions" in data else None,
                "metadata_api_version": data.get("meta", {}).get("api-version")}
    if identifier == "npm":
        return {"version": data["version"], "license_metadata": data.get("license"),
                "package_dependencies": len(data.get("dependencies", {})),
                "node_engine_constraint_reported": "node" in data.get("engines", {})}
    if identifier == "nuget":
        pages = data["items"]
        return {"registration_page_rows": len(pages),
                "versions_advertised_by_page_counts": sum(p["count"] for p in pages),
                "pages_with_inline_rows": sum(isinstance(p.get("items"), list) for p in pages)}
    if identifier == "nuget_leaf":
        return {"listed_marker": data.get("listed"), "catalog_entry_reference": bool(data.get("catalogEntry")),
                "package_content_reference": bool(data.get("packageContent"))}
    entries = data["packages"]["psr/log"]
    return {"release_rows": len(entries), "minified_metadata": data.get("minified"),
            "unique_raw_version_labels": len({e["version"] for e in entries})}


def observe(sample):
    identifier, (url, accept, package) = sample
    row = {"registry": identifier, "url": url, "package": package}
    try:
        request = Request(url, headers={"Accept": accept, "Accept-Encoding": "identity",
                                        "User-Agent": "NSE-wave5-metadata-research"})
        with build_opener(SameOriginOnly).open(request, timeout=12) as response:
            raw = response.read(MAX_BYTES + 1)
            row["http_status"] = response.status
            encoding = response.headers.get("Content-Encoding", "identity").lower()
        if len(raw) > MAX_BYTES:
            return dict(row, status="RESPONSE_BOUND_EXCEEDED", bound_bytes=MAX_BYTES)
        digest = sha256(raw).hexdigest()
        wire_size = len(raw)
        if encoding == "gzip" or raw.startswith(b"\x1f\x8b"):
            encoding = "gzip"
            with gzip.GzipFile(fileobj=io.BytesIO(raw)) as stream:
                raw = stream.read(MAX_BYTES + 1)
        elif encoding != "identity":
            return dict(row, status="UNSUPPORTED_CONTENT_ENCODING")
        if len(raw) > MAX_BYTES:
            return dict(row, status="DECODED_RESPONSE_BOUND_EXCEEDED", bound_bytes=MAX_BYTES,
                        wire_bytes=wire_size, wire_content_encoding=encoding, wire_sha256=digest)
        return dict(row, status="PASS", wire_bytes=wire_size, metadata_bytes=len(raw),
                    wire_content_encoding=encoding, wire_sha256=digest, metrics=summarize(identifier, raw))
    except HTTPError as exc:
        return dict(row, status="HTTP_ERROR", http_status=exc.code)
    except (URLError, TimeoutError, ValueError, KeyError, TypeError, OSError, EOFError) as exc:
        return dict(row, status="NOT_VALIDATED", error_class=type(exc).__name__)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--observed-date", required=True, type=date.fromisoformat, help="Record the actual observation date in Europe/Istanbul.")
    args = parser.parse_args()
    with ThreadPoolExecutor(max_workers=3) as pool:
        results = list(pool.map(observe, SAMPLES.items()))
    payload = {"scope": "public read-only metadata, sampled by named package; no real secrets or payload artifacts",
               "observed_istanbul_date": args.observed_date.isoformat(),
               "artifact_downloads": 0, "model_calls": 0, "rows": results}
    print(json.dumps(payload, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
