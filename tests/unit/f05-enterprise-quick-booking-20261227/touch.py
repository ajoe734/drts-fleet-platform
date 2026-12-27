import os,sys,tempfile,shutil,datetime,json,subprocess,tarfile,hashlib,re
from pathlib import Path
base=Path(__file__).resolve().parent
repo=base.parents[2]
assert __debug__ and len(sys.argv)==2, 'Pass a full, committed SHA; run in isolated VM' 
assert int(re.search(r'MemAvailable:\s+(\d+)',Path('/proc/meminfo').read_text())[1])>2600*1024
sha=sys.argv[1]
def git(*args):return subprocess.check_output(['git',*args],cwd=repo,timeout=28)
def digest(b):return hashlib.sha256(b).hexdigest()
assert re.fullmatch('[0-9a-f]{40}',sha) and git('rev-parse',sha+'^{commit}').decode().strip()==sha
now=datetime.datetime.now(datetime.timezone.utc).isoformat()
assert not git('diff','--name-only',sha,'--','pnpm-lock.yaml','vitest.config.ts','package.json','apps/api/package.json')
def free():assert shutil.disk_usage('/').free>=20*1024**3+68*1024**2
free()
case='tests/unit/system-remediation/sr-qa-booking-001-fix-quota-release/c028-tenant-quota-release.test.ts'
common=['package.json','tsconfig.json','tsconfig.base.json','vitest.config.ts','apps/api/src','apps/api/package.json','apps/api/tsconfig.json','packages/tsconfig','packages/contracts/src','packages/control-plane-auth/src','packages/*/package.json','packages/*/tsconfig.json','tests/unit/fleet-portal-verified-principal-canonical-caller-flow-20261015/fleet-source-resolver.ts','tests/unit/enterprise-booking-quote-from-pricing-20261209/fare-geo-fixture.ts','apps/enterprise-dispatch-web/package.json','apps/enterprise-dispatch-web/lib','apps/enterprise-dispatch-web/components','apps/enterprise-dispatch-web/app','apps/enterprise-dispatch-web/tsconfig.json','packages/api-client/src','packages/ui-web/src','packages/ui-tokens/src',case]
with tempfile.TemporaryDirectory(prefix='.touch-',dir=base) as d:
    root=Path(d)
    with subprocess.Popen(['git','archive',sha,*common],cwd=repo,stdout=subprocess.PIPE) as p:
        with tarfile.open(fileobj=p.stdout,mode='r|') as a:a.extractall(root,filter='data')
        assert p.wait(timeout=32)==0
    for sub in [root,root/'apps/api',root/'apps/enterprise-dispatch-web',*(root/'packages').iterdir()]:
        modules=repo/sub.relative_to(root)/'node_modules'
        if modules.is_dir():(sub/'node_modules').symlink_to(modules,target_is_directory=True)
    original=(root/case).read_bytes()
    assert original==git('show',sha+':'+case)
    extra=(base/'touch.inc.ts').read_bytes()
    (root/case).write_bytes(original+b'\n'+extra)
    env={k:os.environ[k] for k in ['PATH','HOME','LANG'] if k in os.environ}
    env.update(CI='1',TMPDIR=d,TEST_ESBUILD=str(repo/'node_modules/.pnpm/esbuild@0.27.7/node_modules/esbuild'),TZ='UTC',NODE_ENV='test',RAYON_NUM_THREADS='1',GOMAXPROCS='1',NO_COLOR='1')
    run=subprocess.run(['node',str(repo/'node_modules/vitest/vitest.mjs'),'run','--no-file-parallelism','--maxWorkers=1','--no-cache','--testTimeout=135000','--reporter=json','--outputFile=out.json',case],cwd=root,env=env,capture_output=True,text=True,timeout=190)
    if (root/'trace').is_file():print((root/'trace').read_text()[-2530:])
    if not (root/'out.json').exists():print((run.stderr+run.stdout)[:370]);sys.exit(2)
    s=json.loads((root/'out.json').read_text())
    tests=[{'title':r['title'],'status':r['status'],'error':[(e.split('    at ')[0])[:300] for e in r.get('failureMessages',[])]} for t in s['testResults'] for r in t['assertionResults']]
    if not tests:print(str(s['testResults'][0]['message'])[:495]);sys.exit(2)
    rows=json.loads((root/'touch.json').read_text()) if (root/'touch.json').exists() else {}
    assert all(t['status']=='passed' for t in tests if t['title'].startswith('gap-'))
    report=dict(system_sha=sha,at=now,environment='VM isolated Vitest, actual tenant/mobility services and controllers, Chromium 390x844 touch, original enterprise pages, SDK and components. Local transport to original tenant and owned mobility controllers, synthetic identity and simulated price, geo and registry, no shared service',case=case,fixtureSha256=digest(original),extraSha256=digest(extra),runnerSha256=digest(Path(__file__).read_bytes()),passed=s['numPassedTests'],failed=s['numFailedTests'],skipped=s['numPendingTests'],tests=tests,events=rows)
    print(sha,report['passed'],report['failed'],report['skipped'],len(rows))
    for t in tests:
        if t['status']!='passed':print(t['title'],str(t['error'])[:440])
    report['sourceBlobs']={p:git('rev-parse',sha+':'+p).decode().strip() for p in [case,'apps/enterprise-dispatch-web/app/page.tsx','apps/enterprise-dispatch-web/app/bookings/new/page.tsx','apps/enterprise-dispatch-web/app/bookings/review/page.tsx','apps/enterprise-dispatch-web/components/enterprise-booking-lifecycle.tsx','apps/enterprise-dispatch-web/lib/api-client.ts','packages/api-client/src/index.ts','apps/api/src/modules/tenant-partner/tenant-partner.controller.ts','apps/api/src/modules/tenant-partner/tenant-partner.service.ts','apps/api/src/modules/owned-mobility/owned-mobility.service.ts']}
assert not root.exists()
if run.returncode:sys.exit(run.returncode)
assert rows and s['numPassedTests']==s['numTotalTests'] and not s['numPendingTests']
free()
evidence=Path(os.environ.get('F05_EVIDENCE_DIR',repo/'.local/f05-enterprise-quick-booking'))
evidence.mkdir(parents=True,exist_ok=True)
(evidence/'touch.json').write_text(json.dumps(report,ensure_ascii=False,indent=1)+'\n')
