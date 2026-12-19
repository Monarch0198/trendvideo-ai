"""Reproducible, flat Android uploads. Only the files below enter each image."""
import json
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
STORAGE = HERE.parent / 'amvera-storage'


def files(pg):
    parts = {'amvera.yaml': (STORAGE / 'amvera.yaml').read_bytes(),
             'probe.py': (STORAGE / 'probe.py').read_bytes(),
             'check.py': (HERE / 'check.py').read_bytes(),
             'Dockerfile': (HERE / ('Dockerfile' if pg else 'root.Dockerfile')).read_bytes()}
    if pg:
        steps = {p.name: p.read_text() for p in sorted((REPO / 'postgres/migrations').glob('*.sql'))}
        parts['lab.py'] = (HERE / 'lab.py').read_bytes()
        parts['schema.json'] = json.dumps(steps, indent=2).encode()
    return parts


def write(target, pg):
    with ZipFile(target, 'w') as archive:
        for name, data in files(pg).items():
            entry = ZipInfo(name)
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, data, compress_type=ZIP_DEFLATED)


if __name__ == '__main__':
    write(REPO / 'docs/amvera-root-lock.zip', False)
    write(REPO / 'docs/amvera-pg17-lab.zip', True)
