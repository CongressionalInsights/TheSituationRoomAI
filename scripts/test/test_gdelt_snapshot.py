import unittest
from scripts.gdelt_snapshot import build, datetime, timezone, hashlib, io, zipfile, subprocess

NOW = datetime(2026,12,21,4,5,tzinfo=timezone.utc)
LATEST = '20261221040000.export.CSV.zip'


def archive(name, wrong=False, count=1):
    stamp = name[:14]
    def row(i, changes=None):
        fields = [''] * 61
        for k,v in {0:str(i),1:'20261221',28:'14',51:'4',56:'38',57:'-77',
                    59:stamp,60:'https://example.org/report', **(changes or {})}.items():
            fields[k] = v
        return '\t'.join(fields)
    lines = [row(i) for i in range(count)] + [row(1000,{51:'2',28:'20'})]
    lines += [row(2000,{k:v}) for k,v in [(1,''),(1,'20261214'),(1,'20261222'),(51,'1'),
              (59,'wrong'),(56,'nan'),(57,'181'),(60,'javascript:x'),(60,'https://a:b@example.org'),(28,'09')]]
    buf = io.BytesIO()
    with zipfile.ZipFile(buf,'w',zipfile.ZIP_DEFLATED) as z:
        z.writestr('../wrong' if wrong else name[:-4], '\n'.join(lines)+'\n')
    return buf.getvalue()


class TestReports(unittest.TestCase):
    def sample(self, wrong=False, count=1, corrupt=False):
        calls = []
        latest = archive(LATEST,wrong,count)
        def fetch(name,cap):
            calls.append(name)
            if name == 'lastupdate.txt':
                return f'{len(latest)} {hashlib.md5(latest).hexdigest()} http://data.gdeltproject.org/gdeltv2/{LATEST}\n'.encode()
            if name == LATEST:
                return latest if not corrupt else latest[:-1]+b'X'
            if '0345' in name:
                raise subprocess.TimeoutExpired('curl',8)
            return archive(name,wrong,count)
        d = build(NOW,fetch)
        self.assertEqual(len(set(calls)),5)
        self.assertEqual(len(calls),5)
        return d

    def test_gaps_dates_and_dedup(self):
        d = self.sample()
        self.assertEqual(d['gaps'],['20261221034500'])
        self.assertEqual([r['id'] for r in d['rows']],['0','1000'])
        self.assertEqual(d['dropped'],24)
        self.assertEqual(d['rows'][0]['collected'],LATEST[:14])

    def test_integrity(self):
        self.assertEqual(self.sample(wrong=True)['batches'],[])
        self.assertIn(LATEST[:14],self.sample(corrupt=True)['gaps'])

    def test_cap(self):
        d = self.sample(count=501)
        self.assertTrue(d['truncated'])
        self.assertEqual(len(d['rows']),500)

    def test_open_quarter_is_not_fresh_evidence(self):
        names = []
        def fetch(name, cap):
            names.append(name)
            if name == 'lastupdate.txt':
                return f'1 {"0"*32} http://data.gdeltproject.org/gdeltv2/20261221041500.export.CSV.zip'.encode()
            return archive(name)
        d = build(NOW, fetch)
        self.assertEqual(len(names), 5)
        self.assertEqual(d['batches'], ['20261221040000', '20261221034500',
                                        '20261221033000', '20261221031500'])

    def test_manifest(self):
        for host,stamp in [('evil.example',LATEST),('data.gdeltproject.org',LATEST.replace('0400','0000'))]:
            def fetch(name,cap):
                self.assertEqual(name,'lastupdate.txt')
                return f'1 {"0"*32} https://{host}/gdeltv2/{stamp}'.encode()
            self.assertFalse(build(NOW,fetch)['batches'])

    def test_gap_categories(self):
        from scripts.gdelt_snapshot import gap_category
        for code, category in [(22, 'http'), (28, 'timeout'), (63, 'size_limit'), (6, 'transport')]:
            self.assertEqual(gap_category(subprocess.CalledProcessError(code, 'curl')), category)
        self.assertEqual(gap_category(ValueError('private')), 'data_rejected')
