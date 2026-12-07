"""Reproducible stdlib-only Air-compatible zipapp; no install or credential access."""
from __future__ import annotations
import argparse
import ast
import hashlib
from pathlib import Path
import zipfile


def build(output: Path):
    root = Path(__file__).resolve().parents[1]
    source = root / 'src' / 'awb'
    tree = ast.parse((source / 'collector.py').read_text())
    # Same adapters/Outbox implementation, but stdlib-only: omit server transport,
    # jobs/resource helpers and their third-party dependencies, not adapter logic.
    tree.body = [node for node in tree.body if not (
        isinstance(node, ast.Import) and any(a.name == 'httpx' for a in node.names)
        or isinstance(node, ast.ImportFrom) and node.module == 'resources'
        or isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in
        {'send_pending', '_send_pending_locked', 'run_cycle'})]
    for node in tree.body:
        if isinstance(node, ast.ImportFrom) and node.module == 'filecheck':
            node.names = [ast.alias(name='safe_relative')]
    check = ast.parse((source / 'filecheck.py').read_text())
    safe = next(n for n in check.body if isinstance(n, ast.FunctionDef) and n.name == 'safe_relative')
    files = {'awb/__init__.py': '', 'awb/collector.py': ast.unparse(tree) + '\n',
             'awb/filecheck.py': 'from pathlib import PurePosixPath, PureWindowsPath\n' + ast.unparse(safe) + '\n',
             '__main__.py': (root/'packaging/collector_main.py').read_text(),
             'collector_runtime.py': (root/'packaging/collector_runtime.py').read_text()}
    for name in ('codec.py', 'capture.py'):
        files['awb/' + name] = (source/name).read_text()
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open('wb') as stream:
        stream.write(b'#!/usr/bin/env python3\n')
        with zipfile.ZipFile(stream, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for name, content in sorted(files.items()):
                info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o644 << 16
                archive.writestr(info, content.encode())
    output.chmod(0o755)
    return {'path': str(output), 'sha256': hashlib.sha256(output.read_bytes()).hexdigest(), 'files': sorted(files)}


if __name__ == '__main__':
    import json
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    print(json.dumps(build(parser.parse_args().output), sort_keys=True))
