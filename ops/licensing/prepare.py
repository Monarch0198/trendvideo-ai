"""Collect audit candidates outside the repo. No build, execution of downloaded scripts or publication."""
import hashlib
import pathlib
import re
import shutil
import subprocess
import sys

lock = pathlib.Path(__file__).with_name('sources.lock')
entries = [line.split() for line in lock.read_text().splitlines()]
expected = '2501ef0a2c0a374b7e575160fb3d203cb36e698f5d72f963c70f050f02bb7dee'
assert len(entries) == len(set(row[0] for row in entries)) == 18

def rewrite(recipe):
    if hashlib.sha256(recipe).hexdigest() != expected:
        raise ValueError('Review upstream changes')
    text = recipe.decode()
    for repo, ref, sha in entries[1:-1]:
        name = repo.split('/')[1]
        text, count = re.subn(r'^(?:ADD |RUN git clone .*)https://github.com/'+re.escape(repo)+
                              r'\.git(?:#\$\w+)? /src$', 'COPY vendor/'+name+'/ /src/', text, flags=re.M)
        if count != 1:
            raise ValueError(repo)
    if 'github.com/' in text or 'git clone' in text:
        raise ValueError('Unpinned input')
    return text

def checkout(repo, sha, dest):
    if not re.fullmatch(r'[\w.-]+/[\w.-]+', repo) or not re.fullmatch('[a-f0-9]{40}',sha):
        raise ValueError('Invalid source')
    dest.mkdir()
    def git(*args):
        return subprocess.check_output(['git','-c','core.hooksPath=/dev/null',*args],cwd=dest,text=True)
    git('init','-q')
    git('fetch','--no-tags','--depth=1','https://github.com/'+repo+'.git',sha)
    if git('rev-parse','FETCH_HEAD').strip()!=sha:
        raise ValueError('Commit mismatch')
    git('checkout','-q','--detach',sha)
    shutil.rmtree(dest/'.git')

if __name__ == '__main__':
    dest = pathlib.Path(sys.argv[1]).resolve()
    if dest.is_relative_to(lock.resolve().parents[2]):
        raise ValueError('Use a new directory outside the project')
    checkout(entries[0][0],entries[0][2],dest)
    local = rewrite((dest/'Dockerfile').read_bytes())
    vendor = dest/'vendor'
    vendor.mkdir()
    for repo, _, sha in entries[1:-1]:
        checkout(repo,sha,vendor/repo.split('/')[1])
    sub = vendor/'zimg/test/extra/googletest'
    if sub.exists():
        sub.rmdir()
    checkout(entries[-1][0],entries[-1][2],sub)
    shutil.copyfile(lock,dest/'sources.lock')
    (dest/'Dockerfile.review').write_text(local)
    print('Candidate only. Verify toolchain, license notices, build output and source completeness before release.')
