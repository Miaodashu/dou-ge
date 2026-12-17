import unittest, tempfile, copy, base64, sqlite3, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'server'))
from archive import run, CODES, digest


class StorageTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.row = dict(id="demo", config=dict(w=2,h=2,ink=65,max=12,frame=dict(x=.5,y=.5,zoom=1)),
                        created=123,version="0.2.0",name="小猫",time=23,order=[7,6,8],
                        grids=[[0,-1,1,0] for _ in range(9)],issues=[],edits={"7":[0,-1,2,0]})
        self.doc = dict(codes=CODES,data=[self.row])

    def call(self, action, args=None):
        return run(self.folder,action,copy.deepcopy(args or {}))

    def test_migration_and_conflict(self):
        self.assertEqual(self.call('migrate',self.doc)['added'],1)
        self.assertEqual(self.call('migrate',self.doc)['skipped'],1)
        r=self.call('list')[0]
        r['choice']=7
        self.call('put',{'row':r})
        with self.assertRaises(ValueError):
            self.call('put',{'row':r})
        self.assertEqual(self.call('migrate',self.doc)['skipped'],1)
        self.assertEqual(self.call('import',self.doc)['conflicts'],1)
        self.assertEqual(self.call('import',self.doc)['skipped'],1)
        self.assertEqual(self.call('info')['count'],2)
        self.assertEqual(self.call('analysis')[0]['changes'][0]['diff'],[dict(x=1,y=2,**{'from':1,'to':2})])

    def test_deletion_and_snapshot(self):
        self.call('migrate',self.doc)
        first=self.call('info')['backups'][0]
        r=self.call('list')[0]
        self.call('delete',r)
        self.assertEqual(self.call('migrate',self.doc)['skipped'],1)
        self.assertEqual(self.call('list'),[])
        self.assertEqual(self.call('restore',{'name':first})['added'],1)
        self.assertEqual(self.call('list'),[r])

    def test_assets_roundtrip(self):
        raw=b'\xff\xd8\xffabc'
        for name in ['r1','r2']:
            self.call('put',dict(row=dict(self.row,id=name),original=base64.b64encode(raw).decode()))
        doc=self.call('export')
        self.assertEqual(list(doc['assets']),[digest(raw)])
        other=self.folder/'next'
        run(other,'import',doc)
        self.assertEqual(run(other,'list',{}),self.call('list'))
        doc['data'][0]['time']=44
        with self.assertRaises(ValueError):self.call('import',doc)
        self.assertEqual(self.call('info')['count'],2)

    def test_bad_transaction(self):
        self.doc['data'].append(dict(self.row,id='broken',grids=[[]]))
        with self.assertRaises(ValueError):self.call('migrate',self.doc)
        self.assertEqual(self.call('list'),[])
        self.doc['data'].pop()
        self.assertEqual(self.call('migrate',self.doc)['added'],1)

    def test_rotation(self):
        for i in range(6):self.call('put',dict(row=dict(self.row,id=str(i))))
        self.assertLessEqual(len(self.call('info')['backups']),4)
        self.assertEqual(self.call('info')['count'],6)
