import tempfile, unittest
from pathlib import Path
from discover import canonical, rows, append, read
class TestCollector(unittest.TestCase):
    def test_identity(self):
        r=canonical('github',{'id':4,'full_name':'a/b','html_url':'https://github.com/a/b','license':{'spdx_id':'MIT'}})
        self.assertEqual(r['id'],'4');self.assertEqual(r['license_spdx'],'MIT');self.assertEqual(r['level'],'L0')
    def test_reject_host(self):
        self.assertIsNone(canonical('github',{'id':1,'full_name':'a/b','html_url':'https://x.invalid/a/b'}))
    def test_rows(self):
        self.assertEqual(rows('github',{'total_count':2,'items':[{}]}),([{}],2))
        self.assertEqual(rows('gitlab',[{}]),([{}],None))
    def test_resume_log(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'rows'; append(p,{'status':'OK','page':1});append(p,{'status':'BLOCKED','page':2})
            self.assertEqual([r['page'] for r in read(p)],[1,2])
if __name__=='__main__': unittest.main()
