#!/usr/bin/env python3
"""为预置路线预先下载 3D 实景用的 OSM 建筑、道路、水面，保存为 routes/<id>/osm3d.json。

运行时 3D 实景优先读取这份文件，读不到再在线查询 Overpass（公共实例经常满载返回 502）。
数据来自 OpenStreetMap，按 ODbL 授权；文件内保留来源与抓取日期，界面已标注 © OpenStreetMap contributors。

用法：python3 tools/osm3d.py [路线 id ...]（缺省处理 routes/index.json 里的全部路线）
"""
import json
import math
import sys
import time
import urllib.parse
import urllib.request
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ENDPOINTS = [
    'https://overpass-api.de/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
]
INNER_PAD_M = 450  # 与 app/js/scene3d.js 的 INNER_PAD 一致
HIGHWAY = ('^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|'
           'motorway_link|trunk_link|primary_link|secondary_link|tertiary_link|track)$')
KEEP_TAGS = {'building', 'building:levels', 'height', 'highway', 'natural', 'landuse', 'lanes', 'name'}


def bbox_of(route):
    f = route['points']['fields']
    ila, ilo = f.index('lat'), f.index('lon')
    lats = [p[ila] for p in route['points']['data']]
    lons = [p[ilo] for p in route['points']['data']]
    lat = (min(lats) + max(lats)) / 2
    dlat = INNER_PAD_M / 111320
    dlon = INNER_PAD_M / (111320 * math.cos(math.radians(lat)))
    return min(lons) - dlon, min(lats) - dlat, max(lons) + dlon, max(lats) + dlat


def query(w, s, e, n):
    bb = f'({s:.5f},{w:.5f},{n:.5f},{e:.5f})'
    return (f'[out:json][timeout:90];(way["building"]{bb};relation["building"]{bb};way["highway"~"{HIGHWAY}"]{bb};'
            f'way["natural"="water"]{bb};relation["natural"="water"]{bb};way["landuse"="reservoir"]{bb};'
            f'relation["landuse"="reservoir"]{bb};);out geom;')


def fetch(q):
    last = None
    for attempt in range(6):
        for url in ENDPOINTS:
            try:
                req = urllib.request.Request(url, data=urllib.parse.urlencode({'data': q}).encode(),
                                             headers={'User-Agent': 'VeloRealm-route-builder/1.0'})
                with urllib.request.urlopen(req, timeout=120) as r:
                    body = r.read()
                j = json.loads(body)
                if 'elements' not in j:
                    raise ValueError('no elements')
                return j, url
            except Exception as ex:  # noqa: BLE001 公共实例常见 502/504/429，换下一个
                last = ex
                print(f'  {url} 失败：{ex}', file=sys.stderr)
        wait = min(120, 10 * 2 ** attempt)
        print(f'  全部实例失败，{wait} s 后重试', file=sys.stderr)
        time.sleep(wait)
    raise RuntimeError(f'Overpass 多次重试仍失败：{last}')


def compact(j):
    rnd = lambda g: [{'lat': round(p['lat'], 6), 'lon': round(p['lon'], 6)} for p in g]
    out = []
    for el in j['elements']:
        tags = {k: v for k, v in (el.get('tags') or {}).items() if k in KEEP_TAGS}
        item = {'type': el['type'], 'tags': tags}
        if el['type'] == 'way' and 'geometry' in el:
            item['geometry'] = rnd(el['geometry'])
        elif el['type'] == 'relation':
            item['members'] = [{'type': m['type'], 'role': m.get('role', ''), 'geometry': rnd(m['geometry'])}
                               for m in el.get('members', []) if m.get('type') == 'way' and 'geometry' in m]
        else:
            continue
        out.append(item)
    return out


def main(ids):
    if not ids:
        ids = [r['id'] for r in json.loads((ROOT / 'routes/index.json').read_text())]
    for rid in ids:
        route = json.loads((ROOT / 'routes' / rid / 'route.json').read_text())
        bbox = bbox_of(route)
        print(f'{rid}: bbox {tuple(round(v, 5) for v in bbox)}')
        j, url = fetch(query(*bbox))
        els = compact(j)
        doc = {
            'schema': 'velorealm.osm3d/1',
            'route': rid,
            'bbox': [round(v, 6) for v in bbox],
            'fetched': date.today().isoformat(),
            'source': url,
            'license': 'ODbL 1.0 · © OpenStreetMap contributors',
            'elements': els,
        }
        path = ROOT / 'routes' / rid / 'osm3d.json'
        path.write_text(json.dumps(doc, ensure_ascii=False, separators=(',', ':')))
        kinds = {}
        for e in els:
            t = e['tags']
            k = 'building' if 'building' in t else 'highway' if 'highway' in t else 'water'
            kinds[k] = kinds.get(k, 0) + 1
        print(f'  -> {path.relative_to(ROOT)}  {path.stat().st_size // 1024} KB  {kinds}')


if __name__ == '__main__':
    main(sys.argv[1:])
