"""预置路线加工：几何重采样 → 双源高程融合与异常剔除 → 平滑 → 坡度 → 分段统计 → 对照基准 → 输出路线包。

用法：python3 -I tools/build_route.py routes/<id> [--sigma 40] [--step 10]
输出：routes/<id>/route.json、route.gpx、preview.html
只用 Python 标准库。
"""
import argparse
import html
import json
import math
import os
import statistics
import sys
from datetime import date

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from dem import Terrarium  # noqa: E402

R_EARTH = 6371000.0


def _en(src, *keys):
    """可选的英文字段（name_en / region_en / description_en）：source.json 里有就原样带进产物，供英文界面显示。"""
    return {f"{k}_en": src[f"{k}_en"] for k in keys if src.get(f"{k}_en")}


def haversine(lon1, lat1, lon2, lat2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    return 2 * R_EARTH * math.asin(math.sqrt(math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2))


def resample(coords, step):
    """沿线按固定间距重采样，坐标为 [lon, lat, z]，z 线性插值。"""
    out = [list(coords[0])]
    carry = 0.0
    for a, b in zip(coords, coords[1:]):
        seg = haversine(a[0], a[1], b[0], b[1])
        pos = step - carry
        while pos <= seg and seg > 0:
            t = pos / seg
            out.append([a[i] + (b[i] - a[i]) * t for i in range(3)])
            pos += step
        carry = seg - (pos - step)
    if haversine(out[-1][0], out[-1][1], coords[-1][0], coords[-1][1]) > step * 0.3:
        out.append(list(coords[-1]))
    dist = [0.0]
    for a, b in zip(out, out[1:]):
        dist.append(dist[-1] + haversine(a[0], a[1], b[0], b[1]))
    return out, dist


def hampel(values, half_window=5, n_sigma=3.0):
    """滑窗中位数异常剔除，返回 (修正后序列, 被替换的下标)。"""
    fixed, replaced = list(values), []
    for i in range(len(values)):
        win = values[max(0, i - half_window):i + half_window + 1]
        med = statistics.median(win)
        mad = statistics.median([abs(v - med) for v in win]) * 1.4826
        if abs(values[i] - med) > max(n_sigma * mad, 8.0):
            fixed[i] = med
            replaced.append(i)
    return fixed, replaced


def gaussian_smooth(values, dist, sigma):
    if sigma <= 0:
        return list(values)
    out = []
    j0 = 0
    for i, d in enumerate(dist):
        while dist[j0] < d - 3 * sigma:
            j0 += 1
        num = den = 0.0
        j = j0
        while j < len(dist) and dist[j] <= d + 3 * sigma:
            w = math.exp(-0.5 * ((dist[j] - d) / sigma) ** 2)
            num += w * values[j]
            den += w
            j += 1
        out.append(num / den)
    return out


def grades(ele, dist, half_span=50.0):
    """中心差分坡度（%），左右各 half_span 米。"""
    out = []
    n = len(ele)
    for i in range(n):
        a = i
        while a > 0 and dist[i] - dist[a] < half_span:
            a -= 1
        b = i
        while b < n - 1 and dist[b] - dist[i] < half_span:
            b += 1
        out.append((ele[b] - ele[a]) / (dist[b] - dist[a]) * 100 if dist[b] > dist[a] else 0.0)
    return out


def window_max_grade(ele, dist, i0, i1, window):
    best = -1e9
    j = i0
    for i in range(i0, i1 + 1):
        while j < i1 and dist[j] - dist[i] < window:
            j += 1
        if dist[j] - dist[i] >= window * 0.95:
            best = max(best, (ele[j] - ele[i]) / (dist[j] - dist[i]) * 100)
    return best if best > -1e9 else None


def total_gain(ele):
    return sum(max(0.0, b - a) for a, b in zip(ele, ele[1:]))


def nearest_index(pts, ref):
    return min(range(len(pts)), key=lambda i: haversine(pts[i][0], pts[i][1], ref["lon"], ref["lat"]))


def seg_stats(ele, dist, i0, i1):
    length = dist[i1] - dist[i0]
    sub = ele[i0:i1 + 1]
    return {
        "length_m": round(length, 1),
        "gain_m": round(total_gain(sub), 1),
        "net_m": round(ele[i1] - ele[i0], 1),
        "avg_grade": round((ele[i1] - ele[i0]) / length * 100, 2) if length else 0,
        "max_grade_100m": _r(window_max_grade(ele, dist, i0, i1, 100)),
        "max_grade_500m": _r(window_max_grade(ele, dist, i0, i1, 500)),
    }


def _r(v, n=1):
    return None if v is None else round(v, n)


def build(route_dir, step, sigma):
    with open(os.path.join(route_dir, "source.json"), encoding="utf-8") as fh:
        src = json.load(fh)
    with open(os.path.join(route_dir, src["geometry"]["file"]), encoding="utf-8") as fh:
        coords = json.load(fh)["features"][0]["geometry"]["coordinates"]

    pts, dist = resample(coords, step)
    srtm = [p[2] for p in pts]
    dem = Terrarium(14)
    terr = [dem.elevation(p[0], p[1]) for p in pts]

    # 1) 双源比对：差异过大的点以 SRTM 为准
    diffs = [t - s for t, s in zip(terr, srtm)]
    med_diff = statistics.median(diffs)
    fused, disagree = [], []
    for i, (t, s) in enumerate(zip(terr, srtm)):
        if abs((t - s) - med_diff) > 25:
            fused.append(s)
            disagree.append(i)
        else:
            fused.append((t + s) / 2)
    # 2) 局部异常剔除
    fused, spikes = hampel(fused)
    # 3) 平滑
    ele = gaussian_smooth(fused, dist, sigma)
    dem_ele = list(ele)

    def resolve(ref, default):
        return default if ref in ("start", "end") else nearest_index(pts, ref)

    # 4) 实骑校准：在参考剖面覆盖范围内用实骑相对海拔替换 DEM，之后的点整体平移保证连续
    references = []
    for ref in src.get("elevation_references", []):
        with open(os.path.join(route_dir, ref["file"]), encoding="utf-8") as fh:
            prof = json.load(fh)
        seg = next(s for s in src["segments"] if s["id"] == prof["segment"])
        i0 = resolve(seg["from"], 0)
        i1 = resolve(seg["to"], len(pts) - 1)
        rd = [r[0] for r in prof["data"]]
        rel = gaussian_smooth([r[1] for r in prof["data"]], rd, ref.get("smooth_sigma_m", 20))
        bin_m = rd[1] - rd[0]
        first = next(i for i in range(i0, i1 + 1) if dist[i] - dist[i0] >= rd[0])
        base = ele[first] - rel[0]  # 参考起点与当前高程（DEM 或前一段校准值）对齐
        last = first
        for i in range(first, i1 + 1):
            x = dist[i] - dist[i0]
            if x > rd[-1]:
                break
            k = min(int((x - rd[0]) // bin_m), len(rd) - 2)
            t = (x - rd[k]) / bin_m
            ele[i] = base + rel[k] + (rel[k + 1] - rel[k]) * t
            last = i
        shift = ele[last] - dem_ele[last]
        for i in range(last + 1, len(ele)):
            ele[i] = dem_ele[i] + shift
        references.append({"file": ref["file"], "segment": prof["segment"], "covered_m": [round(dist[first] - dist[i0], 1), round(dist[last] - dist[i0], 1)],
                           "dem_shift_after_m": round(shift, 1), "source": prof["source"].get("trace")})

    grade = grades(ele, dist)

    # 分段

    segments = []
    for seg in src.get("segments", []):
        i0 = resolve(seg["from"], 0)
        i1 = resolve(seg["to"], len(pts) - 1)
        s = {"id": seg["id"], "name": seg["name"], **_en(seg, "name"), "timed": seg.get("timed", False),
             "start_index": i0, "end_index": i1, "start_m": round(dist[i0], 1), "end_m": round(dist[i1], 1)}
        s.update(seg_stats(ele, dist, i0, i1))
        s["raw_terrarium_gain_m"] = round(total_gain(terr[i0:i1 + 1]), 1)
        s["raw_srtm_gain_m"] = round(total_gain(srtm[i0:i1 + 1]), 1)
        s["dem_only_gain_m"] = round(total_gain(dem_ele[i0:i1 + 1]), 1)
        s["dem_only_max_grade_100m"] = _r(window_max_grade(dem_ele, dist, i0, i1, 100))
        segments.append(s)

    overall = seg_stats(ele, dist, 0, len(pts) - 1)
    checks = []
    seg_by_id = {s["id"]: s for s in segments}
    for bm in src.get("benchmarks", []):
        s = seg_by_id.get(bm.get("segment"))
        if not s or "length_km" not in bm:
            continue
        c = {"source": bm["source"], "bench_length_km": bm["length_km"], "ours_length_km": round(s["length_m"] / 1000, 2)}
        if "gain_m" in bm:
            c.update(bench_gain_m=bm["gain_m"], ours_gain_m=s["gain_m"], ours_net_m=s["net_m"],
                     gain_diff_pct=round((s["gain_m"] - bm["gain_m"]) / bm["gain_m"] * 100, 1))
        if "avg_grade" in bm:
            c.update(bench_avg_grade=bm["avg_grade"], ours_avg_grade=s["avg_grade"])
        checks.append(c)

    route = {
        "schema": "velorealm.route/1",
        "id": src["id"], "name": src["name"], **_en(src, "name"), "region": src.get("region"), **_en(src, "region"),
        "type": src.get("type"), "description": src.get("description"), **_en(src, "description"),
        "built": date.today().isoformat(),
        "processing": {"step_m": step, "smooth_sigma_m": sigma, "grade_half_span_m": 50,
                       "elevation": "Terrarium z14 与 SRTM 取均值；两者偏差超过中位偏差 ±25 m 时用 SRTM；Hampel 滤波剔除尖刺；高斯平滑",
                       "dem_disagree_points": len(disagree), "spike_points": len(spikes),
                       "elevation_references": references},
        "summary": overall,
        "segments": segments,
        "benchmark_checks": checks,
        "attribution": src.get("attribution", []),
        "points": {"fields": ["d", "lat", "lon", "ele", "grade"],
                   "data": [[round(d, 1), round(p[1], 6), round(p[0], 6), round(e, 1), round(g, 1)]
                            for d, p, e, g in zip(dist, pts, ele, grade)]},
    }
    with open(os.path.join(route_dir, "route.json"), "w", encoding="utf-8") as fh:
        json.dump(route, fh, ensure_ascii=False, separators=(",", ":"))
    write_gpx(os.path.join(route_dir, "route.gpx"), route)
    write_preview(os.path.join(route_dir, "preview.html"), route, terr, srtm, dem_ele)
    update_index(route_dir, route)
    return route, terr, srtm


def update_index(route_dir, route):
    """维护 routes/index.json：骑行应用据此列出可选路线。"""
    root = os.path.dirname(os.path.abspath(route_dir.rstrip("/")))
    path = os.path.join(root, "index.json")
    index = []
    if os.path.exists(path):
        with open(path, encoding="utf-8") as fh:
            index = [r for r in json.load(fh) if r["id"] != route["id"]]
    s = route["summary"]
    index.append({"id": route["id"], "name": route["name"], **_en(route, "name"), "region": route.get("region"), **_en(route, "region"),
                  "type": route.get("type"),
                  "length_m": s["length_m"], "gain_m": s["gain_m"], "path": f"{os.path.basename(os.path.abspath(route_dir))}/route.json"})
    index.sort(key=lambda r: r["id"])
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(index, fh, ensure_ascii=False, indent=1)


def write_gpx(path, route):
    lines = ['<?xml version="1.0" encoding="UTF-8"?>',
             '<gpx version="1.1" creator="VeloRealm route builder" xmlns="http://www.topografix.com/GPX/1/1">',
             f"<metadata><name>{html.escape(route['name'])}</name><copyright author=\"OpenStreetMap contributors\"><license>https://opendatacommons.org/licenses/odbl/</license></copyright></metadata>",
             f"<trk><name>{html.escape(route['name'])}</name><trkseg>"]
    for d, lat, lon, ele, g in route["points"]["data"]:
        lines.append(f'<trkpt lat="{lat}" lon="{lon}"><ele>{ele}</ele></trkpt>')
    lines += ["</trkseg></trk>", "</gpx>"]
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines))


def write_preview(path, route, terr, srtm, dem_ele):
    data = route["points"]["data"]
    payload = {"route": {k: route[k] for k in ("name", "summary", "segments", "benchmark_checks", "processing", "attribution")},
               "d": [p[0] for p in data], "lat": [p[1] for p in data], "lon": [p[2] for p in data],
               "ele": [p[3] for p in data], "grade": [p[4] for p in data],
               "terr": [round(v, 1) for v in terr], "srtm": [round(v, 1) for v in srtm],
               "dem": [round(v, 1) for v in dem_ele]}
    tpl_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "preview_template.html")
    with open(tpl_path, encoding="utf-8") as fh:
        tpl = fh.read()
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(tpl.replace("/*__DATA__*/null", json.dumps(payload, ensure_ascii=False)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("route_dir")
    ap.add_argument("--step", type=float, default=10.0)
    ap.add_argument("--sigma", type=float, default=40.0, help="高斯平滑标准差（米）")
    args = ap.parse_args()
    route, terr, srtm = build(args.route_dir, args.step, args.sigma)
    s = route["summary"]
    print(f"{route['name']}: {s['length_m']/1000:.2f} km, 累计爬升 {s['gain_m']} m, 净升 {s['net_m']} m, "
          f"平均 {s['avg_grade']}%, 100m 最大 {s['max_grade_100m']}%")
    print(f"原始累计爬升 Terrarium {total_gain(terr):.0f} m / SRTM {total_gain(srtm):.0f} m; "
          f"双源不一致点 {route['processing']['dem_disagree_points']}, 尖刺点 {route['processing']['spike_points']}")
    for seg in route["segments"]:
        print(f"  [{seg['name']}] {seg['length_m']/1000:.2f} km 爬升 {seg['gain_m']} m 净升 {seg['net_m']} m "
              f"平均 {seg['avg_grade']}% 100m最大 {seg['max_grade_100m']}% 500m最大 {seg['max_grade_500m']}% "
              f"(原始 T {seg['raw_terrarium_gain_m']} / S {seg['raw_srtm_gain_m']}; 仅DEM {seg['dem_only_gain_m']} m, 100m最大 {seg['dem_only_max_grade_100m']}%)")
    for ref in route["processing"]["elevation_references"]:
        print("  实骑校准", ref)
    for c in route["benchmark_checks"]:
        print("  对照", c)


if __name__ == "__main__":
    main()
