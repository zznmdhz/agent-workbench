from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from uuid import uuid4

from awb.collector import Outbox, scan_codex, scan_hermes
from awb.models import Envelope

AT = '2026-11-10T00:00:00Z'


def codex_fixture(tmp_path, records, policy='full_content'):
    root = tmp_path / 'sessions'
    root.mkdir(exist_ok=True)
    source = {'id': str(uuid4()), 'agent': 'codex', 'root': str(root), 'content_policy': policy}
    rows = [{'type': 'session_meta', 'timestamp': AT, 'payload': {'id': 's', 'cwd': str(tmp_path)}}] + records
    (root / 'one.jsonl').write_text(''.join(json.dumps(r) + '\n' for r in rows))
    return source, Outbox(tmp_path / 'outbox.db'), str(uuid4())


def facts(outbox, kind=None):
    result = [json.loads(r['event_json']) for r in outbox.pending(500)]
    for event in result:
        Envelope.model_validate(event)
    return [r['content'] for r in result if kind is None or r['content']['fact_kind'] == kind]


def test_codex_long_text_and_tool_unknown_native_records(tmp_path):
    text = '中' * 42000
    records = [
        {'type': 'response_item', 'timestamp': AT, 'payload': {'type': 'message', 'role': 'assistant',
            'content': [{'type': 'output_text', 'text': text}]}},
        {'type': 'response_item', 'timestamp': AT, 'payload': {'type': 'function_call',
            'call_id': 'call-1', 'name': 'exec', 'arguments': '{"command":"pwd"}'}},
        {'type': 'response_item', 'timestamp': AT, 'payload': {'type': 'function_call_output',
            'call_id': 'call-1', 'output': 'result' * 10000}},
        {'type': 'response_item', 'timestamp': AT, 'payload': {'type':'message','role':'future_role','content':[{'type':'text','text':'future role content'}]}},
        {'type': 'future_record', 'timestamp': AT, 'payload': {'elapsed': 0.125, 'parent_id': 'parent',
            'env': {'SHOULD_NOT': 'collect'}, 'api_key': 'sensitive-value-12345'}},
    ]
    source, outbox, device = codex_fixture(tmp_path, records)
    scan_codex(source, outbox, device)
    assert facts(outbox, 'message.observed')[0]['payload']['body'] == text
    raw = facts(outbox, 'native.observed')
    assert len(raw) == 4
    decoded = [json.loads(f['payload']['native_json']) for f in raw]
    assert decoded[1]['payload']['output'] == 'result' * 10000
    assert decoded[2]['payload']['role'] == 'future_role'
    assert decoded[3]['payload']['elapsed'] == 0.125
    assert decoded[3]['payload']['parent_id'] == 'parent'
    assert 'SHOULD_NOT' not in json.dumps(decoded)
    assert 'sensitive-value' not in json.dumps(decoded)
    assert all(f['payload']['native_timestamp'] == AT for f in raw)
    assert scan_codex(source, outbox, device) == 0


def hermes_fixture(tmp_path):
    path = tmp_path / 'state.db'
    with sqlite3.connect(path) as db:
        db.execute('CREATE TABLE sessions(id TEXT,source TEXT,started_at REAL,ended_at REAL,cwd TEXT,model TEXT,title TEXT,parent_session_id TEXT)')
        db.execute('CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT,timestamp REAL,tool_calls TEXT,tool_call_id TEXT,tool_name TEXT,finish_reason TEXT,api_key TEXT)')
        db.execute('CREATE TABLE session_model_usage(session_id TEXT,model TEXT,billing_provider TEXT,billing_base_url TEXT,billing_mode TEXT,task TEXT,input_tokens INT,output_tokens INT,cache_read_tokens INT,reasoning_tokens INT)')
        db.execute('INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?)', ('h', 'worker', 1794268800.125, None, str(tmp_path), 'm', 'title', 'p'))
        db.execute('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?,?)', (1, 'h', 'assistant', 'x' * 43000, 1794268801.125, '[{"id":"c","function":{"name":"exec","arguments":"{}"}}]', None, None, 'tool_calls', 'never-copy-this'))
        db.execute('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?,?)', (2, 'h', 'tool', 'output' * 7000, 1794268802.125, None, 'c', 'exec', None, 'never-copy-this'))
    return {'id': str(uuid4()), 'agent': 'hermes', 'root': str(path), 'content_policy': 'full_content'}, Outbox(tmp_path / 'outbox.db'), str(uuid4())


def test_hermes_native_tool_columns_and_nonhuman_roles(tmp_path):
    source, outbox, device = hermes_fixture(tmp_path)
    scan_hermes(source, outbox, device)
    messages = facts(outbox, 'message.observed')
    assert messages[0]['payload']['body'] == 'x' * 43000
    assert messages[1]['payload']['body'] == 'output' * 7000
    native = json.loads(messages[0]['payload']['native']['native_json'])
    assert json.loads(native['tool_calls'])[0]['id'] == 'c'
    assert native['timestamp'] == 1794268801.125
    assert 'api_key' not in native
    session = facts(outbox, 'session.observed')[0]['payload']
    assert json.loads(session['native']['native_json'])['parent_session_id'] == 'p'
    assert scan_hermes(source, outbox, device) == 0


def test_explicit_attachment_bytes_http_protection_and_missing(tmp_path):
    from fastapi.testclient import TestClient
    from awb.api import create_app
    import hashlib
    import base64

    payload = b'PNG-fixture\x00' + bytes(range(256)) * 3000
    image = tmp_path / 'input.png'
    image.write_bytes(payload)
    source, outbox, device = codex_fixture(tmp_path, [
        {'type': 'response_item', 'timestamp': AT, 'payload': {'type': 'message', 'role': 'user', 'content': [
            {'type': 'input_image', 'image_url': str(image)},
            {'type': 'input_image', 'image_url': str(tmp_path / 'gone.png')},
            {'type': 'input_text', 'text': 'inspect'}]}}
    ])
    scan_codex(source, outbox, device)
    captured = facts(outbox, 'artifact.observed')
    assert captured, 'path-only capture does not preserve attachment bytes'
    present = [c['payload'] for c in captured if c['payload']['status'] == 'captured']
    assert b''.join(base64.b64decode(p['data_base64']) for p in present) == payload
    assert present[0]['sha256'] == hashlib.sha256(payload).hexdigest()
    assert any(c['payload'].get('unavailable_reason') == 'not_found' for c in captured)
    app = create_app(tmp_path / 'server.db', desktop_mode=True)
    client = TestClient(app, base_url='http://127.0.0.1', client=('127.0.0.1', 10000))
    with app.state.db.tx() as db:
        db.execute('INSERT INTO devices(id,name,os,environment,token_hash,registered_at) VALUES(?,?,?,?,?,?)', (device, 'test', 'macOS', 'test', 'hash', AT))
        db.execute('INSERT INTO sources(id,device_id,agent,profile,execution_surface,capability_json,created_at) VALUES(?,?,?,?,?,?,?)', (source['id'], device, 'codex', 'default', 'local', json.dumps({'content_policy':'full_content'}), AT))
    from awb.ingest import receive_batch
    from awb.models import Batch
    batch = {'batch_id':str(uuid4()), 'collector_id':device, 'outbox_epoch':outbox.epoch(), 'entries': [
        {'seq':r['seq'], 'event':json.loads(r['event_json']), 'observation':json.loads(r['observation_json'])} for r in outbox.pending(500)]}
    result = receive_batch(app.state.db, device, Batch.model_validate(batch))
    assert all(r['status'] == 'accepted' for r in result['receipts'])
    session = client.get('/v1/sessions').json()['items'][0]['id']
    endpoint = f'/v1/local/sessions/{session}/artifacts/{present[0]["sha256"]}'
    response = client.get(endpoint)
    assert response.status_code == 200, response.text
    assert response.content == payload
    assert client.get(f'/v1/local/sessions/{session}/native-events').status_code == 200
    app.state.desktop_mode = False
    assert client.get(endpoint).status_code == 403


def test_output_snapshot_policy_and_owner_deletion(tmp_path):
    from fastapi.testclient import TestClient
    from awb.api import create_app
    from awb.auth import token_hash

    output = tmp_path / 'report.txt'
    output.write_text('output bytes')
    source, outbox, device = codex_fixture(tmp_path, [
        {'type':'response_item', 'timestamp':AT, 'payload':{'type':'custom_tool_call','name':'apply_patch','call_id':'p', 'input':'*** Begin Patch\n*** Add File: report.txt\n+output bytes\n*** End Patch'}},
        {'type':'response_item', 'timestamp':AT, 'payload':{'type':'custom_tool_call_output','call_id':'p','output':'Exit code: 0\nOutput:\nSuccess. Updated the following files:\nA report.txt\n'}}])
    scan_codex(source, outbox, device)
    assert facts(outbox, 'artifact.observed'), 'successful native output should preserve bytes'
    app = create_app(tmp_path / 'server.db', desktop_mode=True)
    client = TestClient(app, base_url='http://127.0.0.1', client=('127.0.0.1', 10000))
    with app.state.db.tx() as db:
        db.execute('INSERT INTO devices(id,name,os,environment,token_hash,registered_at) VALUES(?,?,?,?,?,?)', (device, 'fixture', 'macOS', 'test', token_hash('fixture-token'), AT))
        db.execute('INSERT INTO sources(id,device_id,agent,profile,execution_surface,capability_json,created_at) VALUES(?,?,?,?,?,?,?)', (source['id'], device, 'codex', 'default', 'local', json.dumps({'content_policy':'full_content'}), AT))
    batch = {'batch_id':str(uuid4()), 'collector_id':device, 'outbox_epoch':outbox.epoch(), 'entries': [
        {'seq':r['seq'], 'event':json.loads(r['event_json']), 'observation':json.loads(r['observation_json'])} for r in outbox.pending(500)]}
    response = client.post('/v1/ingest/batches', json=batch, headers={'Authorization':'Bearer fixture-token'})
    assert response.status_code == 200, response.text
    assert all(r['status']=='accepted' for r in response.json()['receipts'])
    session = client.get('/v1/sessions').json()['items'][0]['id']
    csrf = client.get('/auth/me').json()['csrf']
    response = client.request('DELETE', f'/v1/sessions/{session}/content', headers={'x-awb-csrf':csrf}, json={'confirmation':session})
    assert response.status_code == 200, response.text
    with app.state.db.read() as db:
        assert db.execute("SELECT count(*) FROM events WHERE fact_kind IN ('native.observed','artifact.observed')").fetchone()[0] == 0
        assert db.execute('SELECT count(*) FROM capture_blob_chunks').fetchone()[0] == 0
    source['content_policy'] = 'stats_only'
    other = Outbox(tmp_path / 'stats.db')
    scan_codex(source, other, device)
    assert not facts(other, 'native.observed') and not facts(other, 'artifact.observed')


def test_standalone_build_replays_policy_upgrade_without_old_hash_conflict(tmp_path):
    import subprocess
    import sys
    import importlib.util
    import hashlib
    repo = Path(__file__).resolve().parents[1]
    build = subprocess.run([sys.executable, str(repo/'packaging/build_collector.py'), '--output', str(tmp_path/'collector.pyz')], capture_output=True, text=True)
    assert build.returncode == 0, build.stderr
    build2 = subprocess.run([sys.executable, str(repo/'packaging/build_collector.py'), '--output', str(tmp_path/'second.pyz')], capture_output=True, text=True)
    assert build2.returncode == 0, build2.stderr
    assert hashlib.sha256((tmp_path/'collector.pyz').read_bytes()).digest() == hashlib.sha256((tmp_path/'second.pyz').read_bytes()).digest()
    help_result = subprocess.run([sys.executable, '-I', str(tmp_path/'collector.pyz'), '--help'], capture_output=True, text=True)
    assert help_result.returncode == 0, help_result.stderr
    spec = importlib.util.spec_from_file_location('fixture_runtime', repo/'packaging/collector_runtime.py')
    runtime = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runtime)
    source, unused, device = codex_fixture(tmp_path, [{'type':'response_item','timestamp':AT,'payload':{'type':'message','role':'assistant','content':[{'type':'output_text','text':'retained'}]}}], policy='stats_only')
    posted = []
    class Transport:
        def post(self, route, body):
            if route.endswith('/batches'):
                posted.extend(e['event'] for e in body['entries'])
                return {'receipts':[{'seq':e['seq'],'status':'accepted','receipt_id':'fixture'} for e in body['entries']], 'durable_ack_seq':body['entries'][-1]['seq']}
            return {}
    config = {'collector_id':device, 'sources':[source]}
    state = tmp_path/'confirmed.json'
    runtime.run_cycle(config, state, Transport())
    original = next(e for e in posted if e['content']['fact_kind']=='message.observed')
    source['content_policy']='full_content'
    result = runtime.run_cycle(config, state, Transport())
    revised = [e for e in posted if e['content']['fact_kind']=='message.observed'][-1]
    assert revised['content']['payload']['body']=='retained'
    assert revised['event_id'] != original['event_id'], 'never reuse immutable legacy ID with new bytes'
    assert not result['errors']
    before=len(posted)
    runtime.run_cycle(config, state, Transport())
    assert len(posted)==before
    assert 'retained' not in state.read_text()


def test_upgrade_backfill_preserves_live_cursor_usage_ids_and_revisions(tmp_path):
    from awb.collector import queue_capture_upgrade, process_content_backfill
    records = [
        {'type':'response_item','timestamp':AT,'payload':{'type':'message','role':'assistant','content':[{'type':'output_text','text':'whole history' * 3000}]}},
        {'type':'event_msg','timestamp':AT,'payload':{'type':'token_count','info':{'total_token_usage':{'total_tokens':50,'input_tokens':40,'output_tokens':10}}}},
        {'type':'event_msg','timestamp':AT,'payload':{'type':'agent_message','message':'native history'}}]
    source, outbox, device = codex_fixture(tmp_path, records, 'stats_only')
    scan_codex(source, outbox, device)
    cursor = dict(outbox.cursor(source['id'], 'one.jsonl'))
    usage_ids = [f['native_fact_id'] for f in facts(outbox,'usage.observed')]
    config={'collector_id':device,'sources':[source]}
    assert queue_capture_upgrade(config,outbox)==0
    source['content_policy']='full_content'
    assert queue_capture_upgrade(config,outbox)==1
    assert queue_capture_upgrade(config,outbox)==0
    process_content_backfill(config,outbox,max_units=1)
    assert dict(outbox.cursor(source['id'],'one.jsonl'))==cursor
    assert [f['native_fact_id'] for f in facts(outbox,'usage.observed')]==usage_ids
    revisions=facts(outbox,'message.observed')
    assert revisions[-1]['payload']['body']=='whole history'*3000
    assert revisions[-1]['supersedes_event_id'] is not None
    assert queue_capture_upgrade(config,outbox)==0
    outbox.request_content_backfill([source])
    process_content_backfill(config,outbox)
    assert len(facts(outbox,'message.observed'))==2


def test_large_native_event_crosses_http_limit_without_truncation(tmp_path):
    from fastapi.testclient import TestClient
    from awb.api import create_app
    from awb.auth import token_hash
    text='large-content-世界' * 260000
    source,outbox,device=codex_fixture(tmp_path,[{'type':'response_item','timestamp':AT,'payload':{'type':'message','role':'assistant','content':[{'type':'output_text','text':text}]}}])
    scan_codex(source,outbox,device)
    pending=outbox.pending(500)
    assert max(len(r['event_json'].encode()) for r in pending)<1024*1024, 'large immutable facts need durable transport fragments, not a permanent 413'
    app=create_app(tmp_path/'server.db')
    client=TestClient(app)
    with app.state.db.tx() as db:
        db.execute('INSERT INTO devices(id,name,os,environment,token_hash,registered_at) VALUES(?,?,?,?,?,?)',(device,'fixture','macOS','test',token_hash('fixture-token'),AT))
        db.execute('INSERT INTO sources(id,device_id,agent,profile,execution_surface,capability_json,created_at) VALUES(?,?,?,?,?,?,?)',(source['id'],device,'codex','default','local',json.dumps({'content_policy':'full_content'}),AT))
    for start in range(0,len(pending),5):
        batch={'batch_id':str(uuid4()),'collector_id':device,'outbox_epoch':outbox.epoch(),'entries':[{'seq':r['seq'],'event':json.loads(r['event_json']),'observation':json.loads(r['observation_json'])} for r in pending[start:start+5]]}
        response=client.post('/v1/ingest/batches',json=batch,headers={'Authorization':'Bearer fixture-token'})
        assert response.status_code==200,response.text
        assert all(r['status']=='accepted' for r in response.json()['receipts'])
    with app.state.db.read() as db:
        assert db.execute('SELECT body FROM messages').fetchone()[0]==text


def test_native_metadata_empty_messages_and_unknown_time_backfill(tmp_path):
    from awb.collector import process_content_backfill
    source,outbox,device=codex_fixture(tmp_path,[
        {'type':'response_item','timestamp':AT,'payload':{'type':'message','role':'user','content':[{'type':'input_image','image_url':'https://example.invalid/image.png'}]}},
        {'type':'new_no_time','payload':{'parent_session_id':'parent','request_id':'r'}}])
    log=Path(source['root'])/'one.jsonl'
    rows=log.read_text().splitlines()
    first=json.loads(rows[0]); first['payload']['source']={'subagent':{'parent_thread_id':'parent'}}
    log.write_text(json.dumps(first)+'\n'+rows[1]+'\nNOT JSON\n'+rows[2]+'\n')
    scan_codex(source,outbox,device)
    session=facts(outbox,'session.observed')[0]
    assert json.loads(session['payload']['native']['native_json'])['payload']['source']['subagent']['parent_thread_id']=='parent'
    assert facts(outbox,'message.observed')[0]['payload']['native']
    assert facts(outbox,'gap.observed')[0]['payload']['reason']=='invalid_native_json'
    assert len(facts(outbox,'native.observed'))==1
    outbox.request_content_backfill([source])
    process_content_backfill({'collector_id':device,'sources':[source]},outbox)
    assert len(facts(outbox,'native.observed'))==1
    assert len(facts(outbox,'message.observed'))==1


def test_hermes_extra_native_columns_and_optional_usage_schema(tmp_path):
    source,outbox,device=hermes_fixture(tmp_path)
    with sqlite3.connect(source['root']) as db:
        db.execute('ALTER TABLE messages ADD COLUMN reasoning_details TEXT')
        db.execute('ALTER TABLE messages ADD COLUMN display_identity BLOB')
        db.execute('ALTER TABLE messages ADD COLUMN custom_future_field TEXT')
        db.execute('UPDATE messages SET reasoning_details=?,display_identity=?,custom_future_field=? WHERE id=1',('{"duration_ms":0.5}',b'\x01\x02','not-in-allowlist'))
        db.execute('DROP TABLE session_model_usage')
    scan_hermes(source,outbox,device)
    native=facts(outbox,'message.observed')[0]['payload']['native']
    row=json.loads(native['native_json'])
    assert json.loads(row['reasoning_details'])['duration_ms']==0.5
    assert row['display_identity']=={'encoding':'base64','data':'AQI='}
    assert native['omitted_native_columns']==['api_key','custom_future_field']


def test_capture_credential_env_and_file_boundaries(tmp_path):
    from awb.capture import artifact_payloads, sanitized
    from awb.collector import _redact
    text='PATH=/bin\nHOME=/Users/test\nAPI_KEY=secret123456789\nSHELL=/bin/zsh'
    result=sanitized({'output':text,'nested':'{"token":"secret123456789"}','header':'Bearer abcdef12345678901234567890'},_redact)
    assert '/Users/test' not in json.dumps(result)
    assert 'secret123' not in json.dumps(result)
    assert 'abcdef123456' not in json.dumps(result)
    secret=tmp_path/'.env'
    secret.write_text('never-read-this')
    source={'artifact_roots':[str(tmp_path)]}
    assert artifact_payloads(str(secret),str(tmp_path),source,_redact)[0]['unavailable_reason']=='sensitive_path'
    outside=tmp_path.parent/'outside.txt'; outside.write_text('outside')
    link=tmp_path/'linked.txt'; link.symlink_to(outside)
    assert artifact_payloads(str(link),str(tmp_path),source,_redact)[0]['unavailable_reason']=='outside_authorized_roots'


def test_hermes_mutable_message_finalization_revises_without_rewinding(tmp_path):
    source,outbox,device=hermes_fixture(tmp_path)
    scan_hermes(source,outbox,device)
    original=dict(outbox.cursor(source['id'],'session:h'))
    with sqlite3.connect(source['root']) as db:
        db.execute("UPDATE messages SET content='final corrected answer',finish_reason='stop' WHERE id=1")
    assert scan_hermes(source,outbox,device)>0
    updated=facts(outbox,'message.observed')
    assert len(updated)==3
    assert updated[-1]['payload']['body']=='final corrected answer'
    assert updated[-1]['supersedes_event_id'] is not None
    assert dict(outbox.cursor(source['id'],'session:h'))==original
    assert scan_hermes(source,outbox,device)==0


def test_hermes_usage_native_bounds_and_backfilled_parent_no_double_count(tmp_path):
    from awb.collector import process_content_backfill
    source,outbox,device=hermes_fixture(tmp_path)
    source['content_policy']='stats_only'
    with sqlite3.connect(source['root']) as db:
        db.execute('ALTER TABLE session_model_usage ADD COLUMN first_seen REAL')
        db.execute('ALTER TABLE session_model_usage ADD COLUMN last_seen REAL')
        db.execute('ALTER TABLE session_model_usage ADD COLUMN api_call_count INTEGER')
        db.execute('INSERT INTO session_model_usage VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',('h','m','p',None,None,'chat',40,10,20,0,1794268800.125,1794268802.125,3))
    scan_hermes(source,outbox,device)
    before=len(facts(outbox,'usage.observed'))
    source['content_policy']='full_content'
    outbox.request_content_backfill([source])
    process_content_backfill({'collector_id':device,'sources':[source]},outbox)
    assert len(facts(outbox,'usage.observed'))==before
    native=facts(outbox,'native.observed')
    usage=next(json.loads(f['payload']['native_json']) for f in native if f['payload']['native_type']=='session_model_usage')
    assert usage['payload']['first_seen']==1794268800.125
    assert usage['payload']['api_call_count']==3
    sessions=facts(outbox,'session.observed')
    assert json.loads(sessions[-1]['payload']['native']['native_json'])['parent_session_id']=='p'
