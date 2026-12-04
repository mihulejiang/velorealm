"""从实骑 GPX 提取某个分段的相对海拔参考剖面（用于 build_route.py 校准）。

用法：python3 -I tools/extract_ref.py routes/<id> <segment_id> <gpx 文件> <输出 json> [--source-url URL] [--note 文本]
- 先运行过 build_route.py（需要 route.json 里的分段下标）。
- 自动找出 GPX 中经过该分段的所有片段（上行/下行），每段按 10 m 分箱，
  以第一段为基准用重叠部分的中位差对齐后取平均；只输出距离与相对海拔，不含原始坐标。
"""
import argparse
import gzip
import io
import json
import math
import os
import re
import statistics
import zipfile
from datetime import datetime

MATCH_M = 30.0
BIN_M = 10


def haversine(lon1, lat1, lon2, lat2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    return 2 * 6371000 * math.asin(math.sqrt(math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2))


def load_gpx(path):
    raw = open(path, "rb").read()
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    if raw[:2] == b"PK":
        z = zipfile.ZipFile(io.BytesIO(raw))
        raw = b"".join(z.read(n) for n in z.namelist())
    text = raw.decode("utf-8", "ignore")
    pts = []
    for m in re.finditer(r"<trkpt\s+([^>]*)>(.*?)</trkpt>", text, re.S):
        attrs, body = m.group(1), m.group(2)
        lat = float(re.search(r'lat="([-\d.]+)"', attrs).group(1))
        lon = float(re.search(r'lon="([-\d.]+)"', attrs).group(1))
        ele = re.search(r"<ele>([-\d.]+)</ele>", body)
        tm = re.search(r"<time>([^<]+)</time>", body)
        pts.append((lon, lat, float(ele.group(1)) if ele else None, tm.group(1) if tm else None))
    return pts


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("route_dir")
    ap.add_argument("segment")
    ap.add_argument("gpx")
    ap.add_argument("out")
    ap.add_argument("--source-url", default=None)
    ap.add_argument("--note", default="")
    args = ap.parse_args()

    route = json.load(open(os.path.join(args.route_dir, "route.json"), encoding="utf-8"))
    seg = next(s for s in route["segments"] if s["id"] == args.segment)
    rp = route["points"]["data"][seg["start_index"]:seg["end_index"] + 1]
    d0 = rp[0][0]
    lats, lons = [p[1] for p in rp], [p[2] for p in rp]
    pad = 0.001
    box = (min(lons) - pad, max(lons) + pad, min(lats) - pad, max(lats) + pad)

    def match(lon, lat):
        best, bk = 1e9, None
        for k, p in enumerate(rp):
            d = haversine(lon, lat, p[2], p[1])
            if d < best:
                best, bk = d, k
        return best, bk

    pts = load_gpx(args.gpx)
    runs, cur = [], None
    for i, (lon, lat, ele, tm) in enumerate(pts):
        if ele is None or not (box[0] <= lon <= box[1] and box[2] <= lat <= box[3]):
            continue
        dist, k = match(lon, lat)
        if dist > MATCH_M:
            continue
        if cur and i - cur["last"] <= 10:
            cur["last"] = i
            cur["obs"].append((rp[k][0] - d0, ele, tm))
        else:
            cur = {"first": i, "last": i, "obs": [(rp[k][0] - d0, ele, tm)]}
            runs.append(cur)

    # 在折返点拆分（原路往返会被连成一个片段）
    def split(obs):
        ds = [o[0] for o in obs]
        for pick in (max, min):
            k = ds.index(pick(ds))
            if 0 < k < len(ds) - 1 and abs(ds[k] - ds[0]) > 100 and abs(ds[k] - ds[-1]) > 100:
                return split(obs[:k + 1]) + split(obs[k:])
        return [obs]

    runs = [{"obs": part} for r in runs for part in split(r["obs"])]
    seg_len = rp[-1][0] - d0
    passes = []
    for r in runs:
        ds = [o[0] for o in r["obs"]]
        span = max(ds) - min(ds)
        if span < 0.3 * seg_len:
            continue
        bins = {}
        for d, e, _ in r["obs"]:
            bins.setdefault(int(round(d / BIN_M)) * BIN_M, []).append(e)
        prof = {b: sum(v) / len(v) for b, v in bins.items()}
        direction = "up" if r["obs"][-1][0] > r["obs"][0][0] else "down"
        t0, t1 = r["obs"][0][2], r["obs"][-1][2]
        dur = None
        if t0 and t1:
            f = lambda x: datetime.fromisoformat(x.replace("Z", "+00:00"))
            dur = (f(t1) - f(t0)).total_seconds()
        passes.append({"direction": direction, "time": [t0, t1], "duration_s": dur, "covered_m": [min(prof), max(prof)],
                       "net_m": round(prof[max(prof)] - prof[min(prof)], 1), "points": len(r["obs"]), "prof": prof})
    if not passes:
        raise SystemExit("GPX 中没有找到覆盖该分段 30% 以上的片段")

    base = passes[0]["prof"]
    aligned = [base]
    for p in passes[1:]:
        common = sorted(set(base) & set(p["prof"]))
        off = statistics.median(base[b] - p["prof"][b] for b in common) if common else 0
        aligned.append({b: v + off for b, v in p["prof"].items()})
    keys = sorted(set().union(*aligned))
    avg = {b: sum(a[b] for a in aligned if b in a) / sum(1 for a in aligned if b in a) for b in keys}
    start, end = keys[0], keys[-1]
    data, missing = [], 0
    known = sorted(avg)
    j = 0
    for b in range(start, end + 1, BIN_M):
        if b in avg:
            v = avg[b]
        else:
            missing += 1
            while known[j + 1] < b:
                j += 1
            a, c = known[j], known[j + 1]
            v = avg[a] + (avg[c] - avg[a]) * (b - a) / (c - a)
        data.append([b, round(v - avg[start], 2)])

    out = {
        "description": f"{seg['name']} 实骑相对海拔：{len(passes)} 次通过按 {BIN_M} m 分箱、对齐后取平均；仅含距离（相对分段起点）与相对海拔，不含原始坐标。",
        "segment": args.segment,
        "coverage_m": [start, end],
        "source": {"trace": args.source_url, "note": args.note,
                   "passes": [{k: v for k, v in p.items() if k != "prof"} for p in passes]},
        "interpolated_bins": missing,
        "fields": ["d_m", "rel_ele_m"],
        "data": data,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)
    print(f"{args.segment}: {len(passes)} 次通过，覆盖 {start}–{end} m，插值 {missing} 个分箱")
    for p in out["source"]["passes"]:
        print("  ", p)


if __name__ == "__main__":
    main()
