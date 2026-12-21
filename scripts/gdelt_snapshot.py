"""Build a bounded, separate GDELT 2.0 coded-report sample. No historical carry."""
import hashlib
import io
import json
import math
import re
import subprocess
import zipfile
import zlib
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit

BASE = 'https://data.gdeltproject.org/gdeltv2/'
FMT = '%Y%m%d%H%M%S'
ZIP_LIMIT = 2 << 20
DATA_LIMIT = 16 << 20


def check(condition):
    if not condition:
        raise ValueError('invalid export')


def download(name, cap):
    check(name == 'lastupdate.txt' or re.fullmatch(r'[0-9]{14}\.export\.CSV\.zip', name))
    return subprocess.check_output([
        'curl', '-q', '-fs', '--proto', '=https', '--max-time', '8',
        '--max-filesize', str(cap), BASE + name
    ], stderr=subprocess.DEVNULL)


def unpack(blob, name):
    check(0 < len(blob) <= ZIP_LIMIT)
    with zipfile.ZipFile(io.BytesIO(blob)) as archive:
        check(archive.namelist() == [name])
        info = archive.infolist()[0]
        check(info.filename == info.orig_filename and info.compress_type == zipfile.ZIP_DEFLATED)
        check(0 < info.file_size <= DATA_LIMIT and not info.flag_bits & 1)
        # Bound actual inflation independently of untrusted directory sizes.
        check(info.header_offset == 0 and blob[:4] == b'PK\x03\x04')
        start = 30 + int.from_bytes(blob[26:28], 'little') + int.from_bytes(blob[28:30], 'little')
        check(blob[30:30 + int.from_bytes(blob[26:28], 'little')] == name.encode())
        decoder = zlib.decompressobj(-15)
        data = decoder.decompress(blob[start:start + info.compress_size], DATA_LIMIT + 1)
        check(decoder.eof and not decoder.unused_data and len(data) == info.file_size)
        check(zlib.crc32(data) == info.CRC)
        return data.decode('utf8')


def parse(line, stamp, now):
    check(len(line) <= 65536)
    row = line.rstrip('\r').split('\t', 61)
    check(len(row) == 61 and row[59] == stamp)
    if row[28] not in ('14', '18', '19', '20') or row[51] not in ('2','3','4','5'):
        return
    check(re.fullmatch('[0-9]{1,20}', row[0]) and re.fullmatch('[0-9]{8}', row[1]))
    day = datetime.strptime(row[1], '%Y%m%d').date()
    check(0 <= (now.date() - day).days < 7)
    lat, lon = map(float, row[56:58])
    check(-90 <= lat <= 90 and -180 <= lon <= 180 and math.isfinite(lat + lon))
    link = row[60]
    check(len(link) <= 1024 and not re.search(r'[\s\\<>\x00-\x1f]', link))
    url = urlsplit(link)
    check(url.scheme in ('http', 'https') and url.hostname and url.username is None)
    check(re.fullmatch(r'[a-z0-9.-]+\.[a-z]{2,63}', url.hostname) and url.port is None)
    return dict(id=row[0], day=str(day), code=row[28], precision=row[51],
                lat=lat, lon=lon, url=link, collected=stamp)


def gap_category(exc):
    if isinstance(exc, subprocess.TimeoutExpired):
        return 'timeout'
    if isinstance(exc, subprocess.CalledProcessError):
        return {22: 'http', 28: 'timeout', 63: 'size_limit'}.get(exc.returncode, 'transport')
    return 'data_rejected'


def build(now, fetch=download):
    result = dict(asOf=now.isoformat(), batches=[], gaps=[], dropped=0, rows=[], truncated=False)
    try:
        manifest = fetch('lastupdate.txt', 4096).decode('ascii')
        [(size, digest, latest)] = re.findall(
            r'^(\d+) ([a-fA-F0-9]{32}) https?://data\.gdeltproject\.org/gdeltv2/([0-9]{14})\.export\.CSV\.zip\r?$',
            manifest, re.M)
        anchor = datetime.strptime(latest, FMT).replace(tzinfo=timezone.utc)
        check(anchor.minute % 15 == anchor.second == 0)
        check(-timedelta(minutes=15) < now - anchor <= timedelta(hours=3) and 0 < int(size) <= ZIP_LIMIT)
    except (ValueError, subprocess.SubprocessError) as exc:
        print("Manifest unavailable", type(exc).__name__, getattr(exc, "returncode", None))
        return result
    # The publisher may name the open quarter by its end time. Do not
    # fetch it or use it as evidence of freshness before that boundary.
    if anchor > now:
        anchor -= timedelta(minutes=15)
    seen = set()
    for i in range(4):
        stamp = (anchor - timedelta(minutes=15*i)).strftime(FMT)
        name = stamp + '.export.CSV'
        try:
            blob = fetch(name + '.zip', ZIP_LIMIT)
            if stamp == latest:
                check(len(blob) == int(size) and hashlib.md5(blob).hexdigest() == digest.lower())
            data = unpack(blob, name)
            check(data and data.count('\n') <= 30000)
            check(any(len(line) <= 65536 and line.count('\t') == 60 and line.split('\t')[59] == stamp for line in data.split('\n')))
        except (ValueError, subprocess.SubprocessError, zipfile.BadZipFile, NotImplementedError, zlib.error) as exc:
            print('GDELT gap', stamp, gap_category(exc))
            result['gaps'].append(stamp)
            continue
        result['batches'].append(stamp)
        for line in data.split('\n'):
            if not line:
                continue
            try:
                r = parse(line, stamp, now)
            except ValueError:
                result['dropped'] += 1
                continue
            if r and r['id'] not in seen:
                if len(seen) >= 500:
                    result['truncated'] = True
                    break
                seen.add(r['id'])
                result['rows'].append(r)
    return result


if __name__ == '__main__':
    out = Path('public/data/gdelt-reports.json')
    out.parent.mkdir(parents=True, exist_ok=True)
    snapshot = build(datetime.now(timezone.utc))
    print('GDELT verified batches:', snapshot['batches'], 'gaps:', snapshot['gaps'],
          'eligible rows:', len(snapshot['rows']))
    out.write_text(json.dumps(snapshot, separators=(',', ':')))
