"""Memory-only AWB transport; native adapters are unchanged mini code."""
from __future__ import annotations
import argparse
import copy
import fcntl
import json
import os
import ssl
import sys
import time
import urllib.request
from pathlib import Path
from uuid import UUID, uuid4
from urllib.parse import urlparse
from awb.collector import scan_codex, scan_hermes, _now, transport_facts
from awb.codec import sha256, event_id
from awb.capture import CAPTURE_VERSION

VERSION = '0.8.0-full-capture-20261110'
SETTLED = {'accepted', 'duplicate', 'ignored_tombstoned', 'quarantined_resolved'}

def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(path.name + '.tmp')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as out:
        json.dump(value, out, ensure_ascii=False, sort_keys=True)
        out.write('\n')
        out.flush()
        os.fsync(out.fileno())
    os.replace(tmp, path)
    path.chmod(0o600)

def load_config(path):
    cfg = json.loads(Path(path).expanduser().read_text(encoding='utf-8'))
    for key in ('server', 'collector_id', 'token', 'sources'):
        if not cfg.get(key):
            raise ValueError('Missing configuration field: ' + key)
    UUID(cfg['collector_id'])
    if not isinstance(cfg['token'], str) or cfg['token'].startswith('REPLACE_'):
        raise ValueError('Existing collector credential required')
    u = urlparse(cfg['server'])
    if u.scheme not in {'http', 'https'} or not u.hostname or u.username or u.password:
        raise ValueError('Invalid server URL')
    if cfg.get('verify_tls', True) is not True:
        raise ValueError('TLS verification cannot be disabled')
    ids = set()
    for src in cfg['sources']:
        UUID(src['id'])
        if src['id'] in ids:
            raise ValueError('Duplicate source ID')
        ids.add(src['id'])
        if src.get('agent') not in {'codex', 'hermes'}:
            raise ValueError('Unsupported native adapter')
        if src.get('content_policy', 'stats_only') not in {'full_content', 'stats_only', 'excluded'}:
            raise ValueError('Invalid source content policy')
        if not Path(src['root']).expanduser().is_absolute():
            raise ValueError('Source root must be absolute')
    return cfg

class Transport:
    def __init__(self, config):
        self.config = config
        # Do not inherit proxy environment or persist HTTP/cookie caches.
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}),
            urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    def post(self, route, body):
        headers = {'Content-Type': 'application/json',
                   'Authorization': 'Bearer ' + self.config['token']}
        if route == '/v1/sources/register':
            with self.opener.open(self.config['server'].rstrip('/') + '/auth/me', timeout=15) as r:
                headers['x-awb-csrf'] = json.load(r)['csrf']
        req = urllib.request.Request(self.config['server'].rstrip('/') + route,
            data=json.dumps(body, ensure_ascii=False).encode('utf-8'),
            headers=headers, method='POST')
        with self.opener.open(req, timeout=45) as response:
            result = json.load(response)
        if route == '/v1/sources/register':
            with self.opener.open(self.config['server'].rstrip('/') + '/v1/sources', timeout=15) as r:
                rows = json.load(r)['items']
            row = next((r for r in rows if r['id'] == body['id']), None)
            if not row or any(row.get(k) != body[k] for k in ('device_id', 'agent', 'profile')):
                raise RuntimeError('Source registration readback mismatch')
        return result

class MemorySink:
    """No outbox, payload DB, deadletters or on-disk revision registry.

    A native unit's cursor is committed only after EVERY event was durably
    acknowledged. A lost response retries that unit from native records with
    a fresh stream epoch; mini deduplicates immutable event IDs globally.
    """
    def __init__(self, config, state_path, transport):
        self.config, self.path, self.transport = config, Path(state_path), transport
        self.state = json.loads(self.path.read_text()) if self.path.exists() else {
            'schema_version': 1, 'collector_id': config['collector_id'], 'confirmed': {}}
        if self.state['collector_id'] != config['collector_id']:
            raise ValueError('Confirmed cursors belong to another collector')
        self.agent = None
        self.sent = 0
    def key(self, source_id, locator):
        return sha256([source_id, locator])
    def cursor(self, source_id, locator):
        # Reparse Codex from start to reconstruct patch/turn context IN MEMORY;
        # never persist patch tool input, paths, cwd or message content.
        if self.agent == 'codex':
            return None
        row = self.state['confirmed'].get(self.key(source_id, locator))
        return {'offset': row['offset']} if row and row.get('policy') == self.policy and row.get('capture_version') == CAPTURE_VERSION else None
    def is_blocked(self, source_id, native_session_id):
        # Owner tombstones are enforced by mini's ingestion receipts.
        return False
    def append(self, source_id, locator, offset, fingerprint, session_id, facts,
               turn_id=None, advance_cursor=True, patch_calls=None, cwd=None):
        if not advance_cursor:
            raise ValueError('Historical backfill is not supported by this collector')
        key = self.key(source_id, locator)
        prior = self.state['confirmed'].get(key, {})
        same = (prior.get('fingerprint') == fingerprint and prior.get('offset', 0) <= offset
                and prior.get('policy') == self.policy and prior.get('capture_version') == CAPTURE_VERSION)
        prior_offset = prior.get('offset', 0) if same else 0
        confirmed_heads = prior.get('heads', {}) if same else {}
        new_heads = {}
        selected = []
        for event in facts:
            c = event['content']
            # Content-addressed immutable revisions work with pre-upgrade states
            # which retained no per-message revision registry. Do not manufacture
            # a supersedes link to an unverified legacy fact.
            if c['fact_kind'] == 'message.observed':
                c = dict(c)
                c['revision_key'] = 'capture:' + sha256(c['payload'])
                event = {**event, 'content': c, 'event_id': event_id(c), 'body_hash': sha256(c)}
            if self.agent == 'codex':
                if same and c.get('source_order') is not None and c['source_order'] < prior_offset:
                    continue
            else:
                head = sha256([c['fact_kind'], c['native_fact_id']])
                new_heads[head] = event['body_hash']
                if confirmed_heads.get(head) == event['body_hash']:
                    continue
            selected.extend(transport_facts(event))
        # Each unit attempt starts a new epoch: no sequence identity is reused
        # after payload discard, process failure, source mutation or response loss.
        epoch, seq = str(uuid4()), 0
        while selected:
            batch, size = [], 0
            while selected and len(batch) < 500:
                event = selected[0]
                event_size = len(json.dumps(event, ensure_ascii=False).encode('utf-8')) + 512
                if batch and size + event_size > 3 * 1024 * 1024:
                    break
                selected.pop(0)
                seq += 1
                batch.append({'seq': seq, 'event': event, 'observation': {
                    'observed_at': _now(), 'adapter_version': VERSION,
                    'source_locator': {'kind': 'source_cursor', 'value': key}}})
                size += event_size
            result = self.transport.post('/v1/ingest/batches', {
                'batch_id': str(uuid4()), 'collector_id': self.config['collector_id'],
                'outbox_epoch': epoch, 'entries': batch})
            receipts = result.get('receipts', [])
            by_seq = {r['seq']: r for r in receipts}
            if len(by_seq) != len(batch) or any(
                by_seq.get(e['seq'], {}).get('status') not in SETTLED or
                not by_seq.get(e['seq'], {}).get('receipt_id') or
                e['seq'] > result.get('durable_ack_seq', -1) for e in batch):
                raise RuntimeError('Ingest not fully acknowledged; native cursor unchanged')
            self.sent += len(batch)
            batch.clear()
        new = {'offset': offset, 'fingerprint': fingerprint, 'policy': self.policy, 'capture_version': CAPTURE_VERSION}
        if self.agent == 'hermes':
            new['heads'] = new_heads
        if prior != new:
            updated = copy.deepcopy(self.state)
            updated['confirmed'][key] = new
            atomic_json(self.path, updated)
            self.state = updated
        return self.sent

def run_cycle(config, state_path, transport=None):
    transport = transport or Transport(config)
    sink = MemorySink(config, state_path, transport)
    errors = {}
    for source in config['sources']:
        if source.get('content_policy') == 'excluded':
            continue
        sink.agent = source['agent']
        sink.policy = source.get('content_policy', 'stats_only')
        try:
            (scan_codex if sink.agent == 'codex' else scan_hermes)(source, sink, config['collector_id'])
        except Exception as exc:
            # Exception text may include URLs/paths: report class only.
            errors[source['id']] = type(exc).__name__
    try:
        transport.post('/v1/collectors/heartbeat', {
            'last_scan': _now(), 'pending_count': 0,
            'last_error': ','.join(sorted(set(errors.values()))) or None,
            'sources': {s['id']: {'last_scan': _now(), 'last_error': errors.get(s['id'])}
                        for s in config['sources']}})
    except Exception as exc:
        errors['heartbeat'] = type(exc).__name__
    return {'version': VERSION, 'sent': sink.sent, 'memory_only': True,
            'unacknowledged_payloads_persisted': 0, 'errors': errors}

def main():
    p = argparse.ArgumentParser(description='AWB native read-only memory-only collector')
    p.add_argument('command', choices=['once', 'run', 'check', 'register'])
    p.add_argument('--config', type=Path, required=True)
    p.add_argument('--state', type=Path)
    p.add_argument('--interval', type=int, default=30)
    a = p.parse_args()
    cfg = load_config(a.config)
    state = a.state or a.config.parent / 'confirmed-cursors.json'
    if a.command == 'check':
        print(json.dumps({'valid': True, 'version': VERSION, 'sources': len(cfg['sources']),
                          'memory_only': True}))
        return 0
    if a.command == 'register':
        t = Transport(cfg)
        for s in cfg['sources']:
            if s.get('content_policy') != 'excluded':
                t.post('/v1/sources/register', {
                    'id': s['id'], 'device_id': cfg['collector_id'], 'agent': s['agent'],
                    'profile': s.get('profile', 'default'),
                    'execution_surface': s.get('execution_surface', 'unknown'),
                    'content_policy': s.get('content_policy', 'stats_only')})
        print(json.dumps({'registered': True}))
        return 0
    state.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(state.parent / 'collector.lock', 'a') as lock:
        os.chmod(lock.name, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('Another collector is using this state directory')
        while True:
            result = run_cycle(cfg, state)
            print(json.dumps(result), flush=True)
            if a.command == 'once':
                return 1 if result['errors'] else 0
            time.sleep(max(5, a.interval))

if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as exc:
        print('Collector failed: ' + type(exc).__name__, file=sys.stderr)
        sys.exit(1)
