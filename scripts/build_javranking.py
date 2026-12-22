"""Build bounded, immutable search shards from JavRanking's public index."""
import hashlib
import json
from pathlib import Path
import re
import sys
import unicodedata
import urllib.request

ROOT = Path(__file__).resolve().parents[1] / 'catalog' / 'javranking'
SOURCE = 'https://javranking.cc/zh-hans/search-index.json'
MAX = 64 * 1024 * 1024
SHARD_SIZE = 10000


def clean(value):
    return re.sub(r'\s+', ' ', unicodedata.normalize('NFKC', value)).strip()


def build(source):
    if source['schemaVersion'] != 3 or source['cols'][:10] != [
        'id', 'code', 'title', 'score', 'scope', 'cover', 'date', 'sub', 'rank', 'actors'
    ]:
        raise ValueError('Unexpected search schema')
    rows = {}
    for row in source['videos']:
        ident, code, title, _, _, cover, date, _, _, actors = row[:10]
        if not isinstance(ident, int) or ident <= 0 or ident in rows or not code or not title:
            raise ValueError(f'Invalid video {ident}')
        if cover == 1:
            cover = '*'
        elif not cover:
            cover = ''
        elif not cover.startswith('https://'):
            raise ValueError(f'Unexpected cover at {ident}')
        cast = '、'.join(dict.fromkeys(clean(person[1]) for person in actors))
        fields = [str(ident), clean(code), clean(title), cast, clean(cover), (date or '0')[:4]]
        line = '\t'.join(fields) + '\n'
        if re.search(r'(?i)magnet:|ed2k:|https?://[^\s]+\.(?:m3u8|mp4)\b', line):
            raise ValueError(f'Unexpected media address in {ident}')
        rows[ident] = line
    manifest = ROOT / 'index.json'
    old = json.loads(manifest.read_text()) if manifest.exists() else {'count': 0, 'parts': []}
    if not rows or len(rows) < old['count'] * 0.95:
        raise ValueError('Unexpected catalogue shrinkage')
    parts = []
    ids = sorted(rows)
    for start in range(0, len(ids), SHARD_SIZE):
        batch = ids[start:start + SHARD_SIZE]
        payload = ''.join(rows[key] for key in batch).encode()
        if len(payload) > 3 * 1024 * 1024:
            raise ValueError('Shard too large')
        digest = hashlib.sha256(payload).hexdigest()[:24]
        parts.append((digest, len(batch), payload))
    current = dict(count=len(rows), parts=[[name, count] for name, count, _ in parts])
    if current['parts'] == old['parts']:
        print('Catalogue unchanged')
        return
    ROOT.mkdir(parents=True, exist_ok=True)
    for name, _, payload in parts:
        (ROOT / (name + '.tsv')).write_bytes(payload)
    # Keep the previous manifest's shards available while the CDN refreshes.
    keep = {part[0] for part in current['parts'] + old['parts']}
    for file in ROOT.glob('*.tsv'):
        if re.fullmatch('[0-9a-f]{24}', file.stem) and file.stem not in keep:
            file.unlink()
    manifest.write_text(json.dumps(current, indent=2) + '\n')
    print(len(ids), 'videos,', len(parts), 'shards')


if __name__ == '__main__':
    if len(sys.argv) == 2:
        raw = Path(sys.argv[1]).read_bytes()
    else:
        with urllib.request.urlopen(SOURCE, timeout=45) as response:
            raw = response.read(MAX + 1)
    if len(raw) > MAX:
        raise ValueError('Search index too large')
    build(json.loads(raw))
