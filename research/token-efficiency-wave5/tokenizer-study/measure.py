"""Count local tokenizer tokens on project-owned bilingual, structured test fixtures."""
import argparse
import csv
import hashlib
import json
import os
import platform
import statistics
import sys
from collections import defaultdict
from pathlib import Path

TR = {
    "diagnostic": "Yapılandırma kaydı eksik olduğunda görev durduruldu. Başlangıç denetimi çalıştı.",
    "dependency": "Sürüm uyuşmazlığında etkilenen modül ve geçişli bağımlılık tekrar incelendi.",
    "code": "Değişikliğin kapsamı yalnızca doğrulama fonksiyonu. Önceki sözleşmeyi koru.",
    "test": "Oturum geçersiz kılındıktan sonra yeniden deneme sıraya alındı ve sonuç denetlendi.",
}
EN = {
    "diagnostic": "The task stopped when its configuration record was missing. The startup check ran.",
    "dependency": "The affected module and transitive dependency were examined after the version mismatch.",
    "code": "The change applies only to the validation function. Preserve the previous contract.",
    "test": "After the session was invalidated, a retry was queued and its result was checked.",
}

def cases():
    for locale, messages in (("tr", TR), ("en", EN)):
        for i in range(8):
            for kind,text in messages.items():
                doc = {}
                doc["request"] = {"locale":locale, "kind":kind, "fixture":i}
                component = f"module_{i:02}"
                doc["checks"] = [
                    {"component": component, "status":"review", "message":text, "detail_code":i,
                     "related_items": ["config", "test", "dependency"]}
                ]
                doc["full_log"] = [
                    {"step": j, "message":text, "worker":f"worker_{j%3}"} for j in range(6+i)
                ]
                if kind=="code":
                    doc["source"] = (
                        'def exercise(records):\n'
                        '    """Typed fixture, do not run under a provider."""\n'
                        '    chosen = [r for r in records if r.get("enabled")]\n'
                        '    return {"selected": len(chosen), "ids": [r["id"] for r in chosen]}\n'
                    )
                expected = json.loads(json.dumps({
                    "checks":[{"component":component,"status":"review","message":text}]
                }))
                yield f"{locale}-{kind}-{i:02}", locale, kind,doc,expected

def serialize(value, *, ascii_only=False, pretty=False):
    return json.dumps(value,ensure_ascii=ascii_only,indent=2 if pretty else None,
                      separators=None if pretty else (",",":"))

def variants(doc, expected):
    partial = {"checks":[{k:v for k,v in item.items() if k in ("component","status","message")}
                         for item in doc["checks"]]}
    for name,value in (
        ("pretty_unicode",serialize(doc,pretty=True)),
        ("compact_unicode",serialize(doc)),
        ("compact_ascii",serialize(doc,ascii_only=True)),
        ("projected_unicode",serialize(partial)),
    ):
        oracle = expected if name=="projected_unicode" else doc
        if json.loads(value) != oracle:
            raise AssertionError(f"Round-trip or contract mismatch for {name}")
        yield name,value

def forbid_network(event, args):
    if event in {"socket.__new__", "socket.getaddrinfo", "socket.connect", "subprocess.Popen", "os.system"}:
        raise RuntimeError(f"Research tokenizer runner rejects {event}")

def load_counts(directory):
    # No online backfill, provider request or model weight download in the measurement.
    os.environ["TIKTOKEN_CACHE_DIR"] = str(directory/"rank-cache")
    sys.addaudithook(forbid_network)
    import tiktoken
    from tokenizers import Tokenizer
    qwen = Tokenizer.from_file(str(directory/"qwen-tokenizer.json"))
    return {
        "cl100k_base": lambda text: len(tiktoken.get_encoding("cl100k_base").encode_ordinary(text)),
        "o200k_base": lambda text: len(tiktoken.get_encoding("o200k_base").encode_ordinary(text)),
        "qwen2.5-coder": lambda text: len(qwen.encode(text,add_special_tokens=False).ids),
    }

def verify_assets(directory,manifest):
    expected = json.loads(manifest.read_text())
    for row in expected:
        if row["name"] in ("cl100k_base","o200k_base"):
            path = directory/"rank-cache"/row["file"]
        elif row["name"]=="Qwen2.5-Coder-7B-Instruct":
            path = directory/row["file"]
        else:
            path = directory/"wheels"/row["file"]
        data = path.read_bytes()
        if len(data) != row["bytes"] or hashlib.sha256(data).hexdigest()!=row["sha256"]:
            raise ValueError(f"Asset digest mismatch: {row['name']}")

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("asset_dir",type=Path)
    parser.add_argument("output_dir",type=Path)
    args = parser.parse_args()
    verify_assets(args.asset_dir,Path(__file__).with_name("ASSET_MANIFEST.json"))
    encoders = load_counts(args.asset_dir)

    rows = []
    aggregate = defaultdict(list)
    for ident,locale,kind,doc,expected in cases():
        for variant,plain in variants(doc,expected):
            size = len(plain.encode("utf-8"))
            for encoder,count in encoders.items():
                tokens = count(plain)
                rows.append((ident,locale,kind,encoder,variant,size,tokens))
                aggregate[(locale,encoder,variant)].append((size,tokens))
    args.output_dir.mkdir(parents=True,exist_ok=True)
    with (args.output_dir/"TOKEN_MEASUREMENTS.csv").open("w",newline="") as stream:
        writer = csv.writer(stream,lineterminator="\n")
        writer.writerow(["case","locale","kind","encoder","variant","utf8_bytes","tokens"])
        writer.writerows(rows)
    summary = []
    for (locale,encoder,variant), values in sorted(aggregate.items()):
        baseline_bytes, baseline_tokens = map(sum,zip(*aggregate[(locale,encoder,"pretty_unicode")]))
        compact_tokens = sum(row[1] for row in aggregate[(locale,encoder,"compact_unicode")])
        total_bytes, total_tokens = map(sum,zip(*values))
        summary.append({
            "locale":locale,"encoder":encoder,"variant":variant,"cases":len(values),
            "bytes":total_bytes,"tokens":total_tokens,
            "median_tokens":statistics.median(row[1] for row in values),
            "token_reduction_pct_vs_pretty":round(100*(1-total_tokens/baseline_tokens),3),
            "byte_reduction_pct_vs_pretty":round(100*(1-total_bytes/baseline_bytes),3),
            "token_delta_pct_vs_compact_unicode":round(100*(total_tokens/compact_tokens-1),3),
        })
    receipt = {
        "fixture_cases":len(rows)//(len(encoders)*4),"measurements":len(rows),
        "locale":["tr","en"],"encoders":list(encoders),
        "scope":"local tokenizer on synthetic JSON tool payloads, no chat wrapper or provider calls",
        "platform":platform.system(),"python":platform.python_version(),
        "full_round_trip_assertions":len(rows)//len(encoders)*3//4,
        "declared_projection_assertions":len(rows)//len(encoders)//4,
        "network_subprocess_hooks":"Python audit hook enabled for measurement, no OS sandbox claim",
        "external_model_calls":0,"real_agent_quality":"NOT_RUN","provider_billed_tokens":None,
        "rows":summary,
    }
    (args.output_dir/"TOKEN_MEASUREMENT_SUMMARY.json").write_text(json.dumps(receipt,indent=2)+"\n")

if __name__=="__main__":
    main()
