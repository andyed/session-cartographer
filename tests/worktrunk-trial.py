import os,json,pathlib,subprocess,tempfile,hashlib,argparse,shutil
parser=argparse.ArgumentParser(description='Isolated Worktrunk trial; no install, network or real repository mutation.')
parser.add_argument('--wt',required=True,type=pathlib.Path)
parser.add_argument('--out',required=True,type=pathlib.Path)
args=parser.parse_args()
root=pathlib.Path(tempfile.mkdtemp(prefix='worktrunk-fixture-'))
try:
    wt=args.wt.resolve()
    env=dict(os.environ,GIT_CONFIG_NOSYSTEM='1',GIT_CONFIG_GLOBAL=str(root/'gitconfig'),XDG_CONFIG_HOME=str(root/'config'),WORKTRUNK_SYSTEM_CONFIG_PATH=str(root/'system.toml'),WORKTRUNK_PROJECT_CONFIG_PATH=str(root/'project.toml'),NO_COLOR='1')
    (root/'gitconfig').write_text('');(root/'project.toml').write_text('');(root/'system.toml').write_text('')
    cfg=root/'wt.toml';cfg.write_text('worktree-path = '+json.dumps(str(root/'worktrees/{{ repo }}-{{ branch | sanitize }}'))+'\n[merge]\ncommit = false\nsquash = false\nrebase = false\nremove = false\n[remove]\ndelete-branch = false\n[list]\nfull = false\n')
    repo=root/'widget';repo.mkdir();rows=[]
    def run(args,cwd=repo,ok=True):
     p=subprocess.run([str(x) for x in args],cwd=cwd,env=env,text=True,capture_output=True)
     rows.append({'argv':[str(x) for x in args],'cwd':str(cwd),'exit':p.returncode,'stdout':p.stdout,'stderr':p.stderr})
     if ok and p.returncode:raise Exception(rows[-1])
     return p

    def git(*args,cwd=repo,ok=True):return run(['git',*args],cwd,ok)
    def command(*args,cwd=repo,ok=True):return run([wt,'--config',cfg,*args],cwd,ok)
    def writecommit(p,name,body):
     (p/name).write_text(body);git('add',name,cwd=p);git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m',name,cwd=p);return git('rev-parse','HEAD',cwd=p).stdout.strip()
    def switch(name,cwd=repo):
     p=command('switch','--create',name,'--base','main','--no-cd','--no-hooks','--format','json',cwd=cwd)
     return root/'worktrees'/('widget-'+name.replace('/','-'))
    git('init','-b','main');git('init','--bare',str(root/'origin.git'));git('remote','add','origin',str(root/'origin.git'));base=writecommit(repo,'base.txt','base\n')
    a=switch('codex/preserve');first=writecommit(a,'one.txt','one\n');tip=writecommit(a,'two.txt','two\n');command('merge','main','--format','json',cwd=a)
    assert git('rev-parse','main').stdout.strip()==tip
    assert git('rev-parse',tip+'^').stdout.strip()==first
    assert a.is_dir()
    command('remove','codex/preserve','--foreground','--no-hooks','--format','json')
    assert not a.exists();assert git('rev-parse','codex/preserve').stdout.strip()==tip
    b=switch('codex/unmerged');unmerged=writecommit(b,'unmerged.txt','work\n');command('remove','codex/unmerged','--foreground','--no-hooks','--format','json')
    assert not b.exists();assert git('rev-parse','codex/unmerged').stdout.strip()==unmerged
    c=switch('codex/dirty');(c/'dirty.txt').write_text('uncommitted\n');p=command('remove','codex/dirty','--foreground','--no-hooks','--format','json',ok=False);assert p.returncode!=0;assert(c/'dirty.txt').read_text()=='uncommitted\n'
    d=switch('codex/diverged');diverged=writecommit(d,'branch.txt','branch\n');main=writecommit(repo,'main.txt','main\n');p=command('merge','main','--format','json',cwd=d,ok=False);assert p.returncode!=0;assert git('rev-parse','main').stdout.strip()==main;assert git('rev-parse','HEAD',cwd=d).stdout.strip()==diverged
    nested=switch('codex/from-secondary',cwd=d);assert nested.is_dir()
    locked=switch('codex/runtime');git('worktree','lock','--reason','fixture live runtime',locked);p=command('remove','codex/runtime','--foreground','--no-hooks','--format','json',ok=False);assert p.returncode!=0;assert locked.is_dir()
    report={'version':command('--version').stdout.strip(),'fixture_root':str(root),'binary_sha256':hashlib.sha256(wt.read_bytes()).hexdigest(),'checks':{'exact_commits_preserved':True,'merge_kept_tree_until_explicit_cleanup':True,'foreground_cleanup_observed':True,'unmerged_clean_tree_removed_branch_retained':True,'dirty_tree_refused':True,'divergent_target_refused_without_rewrite':True,'secondary_invocation_uses_canonical_repo_name':True,'locked_tree_refused':True},'commands':rows}
    args.out.write_text(json.dumps(report,indent=2)+'\n');print(json.dumps({k:v for k,v in report.items() if k!='commands'},indent=2))
finally:
    shutil.rmtree(root)
