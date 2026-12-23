"""Bounded realtime metadata scan/transport, independent of artifact backfills."""
from __future__ import annotations
from contextlib import closing
from pathlib import Path
import datetime,json,os,sqlite3,stat,time
from collections import defaultdict
from .collector import (HERMES_MESSAGE_FIELDS,HERMES_SESSION_FIELDS,make_event,
    native_payload,_redact,iso_utc,sha256,unicode_codepoints,send_pending,hermes_usage_payload,
    hermes_content_size_event,scan_antigravity,scan_nexus,_nexus_summaries,_nexus_transcript_files)

_AG_SEEN_STAT: dict[tuple, dict[str, tuple[int, int, int, int]]] = {}
_AG_SEEN_MAX = 64

USAGE_NATIVE={'session_id','model','billing_provider','billing_mode','task','api_call_count',
 'input_tokens','output_tokens','cache_read_tokens','cache_write_tokens','reasoning_tokens',
 'estimated_cost_usd','actual_cost_usd','cost_status','cost_source','first_seen','last_seen'}

def message_fact(source,sid,m,device,available):
    policy=source.get('content_policy','stats_only');body=m['content'] or ''
    body=body if isinstance(body,str) else '';chars=unicode_codepoints(body)
    if policy=='stats_only':state,reason,body='stats_only','source_policy',None
    else:
        body,changed=_redact(body);state,reason=('redacted' if changed else 'full'),None
    p={'native_message_id':str(m['id']),'role':m['role'],
       'input_origin':'human' if m['role']=='user' else 'agent','content_state':state,
       'omission_reason':reason,'body':body,'source_text_char_count':chars,'finalized':True}
    if policy=='full_content':p['native']={**native_payload(dict(m),_redact),'omitted_native_columns':sorted(available-HERMES_MESSAGE_FIELDS)}
    return make_event(source['id'],sid,'message.observed',str(m['id']),'1',int(m['id']),iso_utc(m['timestamp']),p,device,source.get('environment_id'))

def _scan_antigravity_realtime(source,outbox,device):
    root=Path(source['root']).expanduser().resolve()
    if not root.is_dir():raise FileNotFoundError('Antigravity root unavailable')
    sid=source['id']
    brain_dir=root/'brain'
    if not brain_dir.is_dir():
        return {'queued':0,'native_message_at':None,'scan_backlog':False}
    current_stats={}
    latest_mtime=None
    with os.scandir(brain_dir) as entries:
        for entry in entries:
            try:
                if not entry.is_dir():continue
                tf=Path(entry.path)/'.system_generated'/'logs'/'transcript_full.jsonl'
                st=tf.stat()
                if not stat.S_ISREG(st.st_mode):continue
            except OSError:
                continue
            current_stats[str(tf)]=(st.st_dev,st.st_ino,st.st_size,st.st_mtime_ns)
            if latest_mtime is None or st.st_mtime>latest_mtime:latest_mtime=st.st_mtime
    latest_iso=iso_utc(latest_mtime) if latest_mtime is not None else None
    try:
        ost=outbox.path.resolve().stat()
        cache_key=(str(outbox.path.resolve()),ost.st_dev,ost.st_ino,sid)
    except OSError:
        cache_key=(str(outbox.path),0,0,sid)
    if not current_stats:
        _AG_SEEN_STAT[cache_key]={}
        return {'queued':0,'native_message_at':None,'scan_backlog':False}
    prev=_AG_SEEN_STAT.get(cache_key)
    if prev is not None and current_stats==prev:
        return {'queued':0,'native_message_at':latest_iso,'scan_backlog':False}
    with closing(outbox.connect()) as c:
        cursors={r['locator']:(r['offset'],r['fingerprint'])
                 for r in c.execute('SELECT locator,offset,fingerprint FROM cursors WHERE source_id=?',(sid,))}
    changed_files=[
        Path(loc)
        for loc,(dev,ino,size,_mtime) in current_stats.items()
        if loc not in cursors
        or cursors[loc][1]!=f'{dev}:{ino}'
        or cursors[loc][0]!=size
    ]
    queued=scan_antigravity(source,outbox,device,only_files=changed_files) if changed_files else 0
    if len(_AG_SEEN_STAT)>=_AG_SEEN_MAX and cache_key not in _AG_SEEN_STAT:
        _AG_SEEN_STAT.pop(next(iter(_AG_SEEN_STAT)),None)
    _AG_SEEN_STAT[cache_key]=current_stats
    return {'queued':queued,'native_message_at':latest_iso,'scan_backlog':False}

def _scan_nexus_realtime(source,outbox,device):
    root=Path(source['root']).expanduser().resolve()
    if not root.is_dir():raise FileNotFoundError('Antigravity CLI root unavailable for Nexus')
    sid=source['id']
    summaries=_nexus_summaries(root,source)
    transcript_files=_nexus_transcript_files(root,summaries)
    current_stats={}
    latest_mtime=None
    for tf in transcript_files:
        try:
            st=tf.stat()
            if not stat.S_ISREG(st.st_mode):continue
        except OSError:
            continue
        current_stats[str(tf)]=(st.st_dev,st.st_ino,st.st_size,st.st_mtime_ns)
        if latest_mtime is None or st.st_mtime>latest_mtime:latest_mtime=st.st_mtime
    latest_iso=iso_utc(latest_mtime) if latest_mtime is not None else None
    try:
        ost=outbox.path.resolve().stat()
        cache_key=(str(outbox.path.resolve()),ost.st_dev,ost.st_ino,sid)
    except OSError:
        cache_key=(str(outbox.path),0,0,sid)
    if not current_stats:
        _AG_SEEN_STAT[cache_key]={}
        return {'queued':0,'native_message_at':None,'scan_backlog':False}
    prev=_AG_SEEN_STAT.get(cache_key)
    if prev is not None and current_stats==prev:
        return {'queued':0,'native_message_at':latest_iso,'scan_backlog':False}
    with closing(outbox.connect()) as c:
        cursors={r['locator']:(r['offset'],r['fingerprint'])
                 for r in c.execute('SELECT locator,offset,fingerprint FROM cursors WHERE source_id=?',(sid,))}
    changed_files=[
        Path(loc)
        for loc,(dev,ino,size,_mtime) in current_stats.items()
        if loc not in cursors
        or cursors[loc][1]!=f'{dev}:{ino}'
        or cursors[loc][0]!=size
    ]
    # Bound realtime bursts so initial 1700-file backfill streams smoothly without stalling heartbeat
    backlog=len(changed_files)>24
    batch_files=changed_files[-24:] if backlog else changed_files
    queued=scan_nexus(source,outbox,device,only_files=batch_files) if batch_files else 0
    if not backlog:
        if len(_AG_SEEN_STAT)>=_AG_SEEN_MAX and cache_key not in _AG_SEEN_STAT:
            _AG_SEEN_STAT.pop(next(iter(_AG_SEEN_STAT)),None)
        _AG_SEEN_STAT[cache_key]=current_stats
    return {'queued':queued,'native_message_at':latest_iso,'scan_backlog':backlog}

def scan(source,outbox,device,limit=500):
    if source.get('content_policy')=='excluded':return {'queued':0}
    if source.get('agent')=='antigravity':return _scan_antigravity_realtime(source,outbox,device)
    if source.get('agent')=='nexus':return _scan_nexus_realtime(source,outbox,device)
    if source.get('agent')!='hermes':return {'queued':0}
    root=Path(source['root']).expanduser().resolve();root=root/'state.db' if root.is_dir() else root
    locator='realtime-messages-v1';prior=outbox.cursor(source['id'],locator)
    session_batches=[]
    with closing(sqlite3.connect(root.as_uri()+'?mode=ro',uri=True,timeout=10)) as c:
        c.row_factory=sqlite3.Row
        c.execute('BEGIN')  # Native rows and the cursor watermark share one snapshot.
        mc={r[1] for r in c.execute('PRAGMA table_info(messages)')};sc={r[1] for r in c.execute('PRAGMA table_info(sessions)')}
        tables={r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if prior:offset=int(prior['offset'])
        else:
            midnight=datetime.datetime.now().astimezone().replace(hour=0,minute=0,second=0,microsecond=0).timestamp()-21600
            offset=(c.execute('SELECT min(id) FROM messages WHERE timestamp>=?',(midnight,)).fetchone()[0] or 1)-1
        names=','.join('m.'+x for x in sorted(mc&HERMES_MESSAGE_FIELDS))
        rows=c.execute('SELECT '+names+" FROM messages m JOIN sessions s ON s.id=m.session_id WHERE m.id>? AND m.role IN ('user','assistant') AND coalesce(s.source,'')<>'tool' ORDER BY m.id LIMIT ?",(max(0,offset-64),limit)).fetchall()
        grouped=defaultdict(list)
        for row in rows:grouped[row['session_id']].append(row)
        has_usage='session_model_usage' in tables
        usage_available={r[1] for r in c.execute('PRAGMA table_info(session_model_usage)')} if has_usage else set()
        for sid,msgs in grouped.items():
            s=c.execute('SELECT '+','.join(sorted(sc&HERMES_SESSION_FIELDS))+' FROM sessions WHERE id=?',(sid,)).fetchone()
            at=iso_utc(s['started_at']);p={'title':s['title'],'cwd':s['cwd'],'created_at':at}
            if source.get('content_policy')=='full_content':
                p['native']={**native_payload(dict(s),_redact),'omitted_native_columns':sorted(sc-HERMES_SESSION_FIELDS),'unavailable_native_tables':[] if has_usage else ['session_model_usage']}
            facts=[make_event(source['id'],sid,'session.observed','session',sha256(p),0,at,p,device,source.get('environment_id'))]
            if max(m['id'] for m in msgs)>offset:
                size_fact=hermes_content_size_event(c,source,sid,device,mc)
                if size_fact:facts.append(size_fact)
            facts.extend(message_fact(source,sid,m,device,mc) for m in msgs)
            if has_usage:
                for u in c.execute('SELECT * FROM session_model_usage WHERE session_id=?',(sid,)):
                    if source.get('content_policy')=='full_content':
                        data={k:u[k] for k in sorted(usage_available&USAGE_NATIVE)};native=native_payload({'type':'session_model_usage','payload':data},_redact)
                        nid='usage:'+sha256([data.get(k) for k in ('model','billing_provider','billing_mode','task')])
                        facts.append(make_event(source['id'],sid,'native.observed',nid,sha256(native),None,None,native,device,source.get('environment_id')))
                    p=hermes_usage_payload(dict(u))
                    facts.append(make_event(source['id'],sid,'usage.observed',p['usage_key'],sha256(p),None,None,p,device,source.get('environment_id'),{'certainty':'recorded','rule_id':'hermes_session_model_aggregate','reason':'Native model counters; only attribute to buckets containing their complete native bounds'}))
            times=[iso_utc(m['timestamp']) for m in msgs if m['timestamp'] is not None]
            session_batches.append((sid,max(m['id'] for m in msgs),facts,times))
        cursor=max([offset,*[int(m['id']) for m in rows]])
        native_max=c.execute('SELECT coalesce(max(id),0) FROM messages').fetchone()[0]
        if len(rows)<limit:cursor=max(cursor,native_max)
    # state.db is now closed before any outbox I/O so Hermes WAL checkpoints are never pinned.
    queued=0;latest=None
    for sid,max_msg_id,facts,times in session_batches:
        if outbox.is_blocked(source['id'],sid):continue
        queued+=outbox.append(source['id'],'realtime-session:'+sid,max_msg_id,'realtime',sid,facts)
        if times:latest=max([latest or '',*times])
    if not (prior is not None and cursor==offset and queued==0):
        outbox.append(source['id'],locator,cursor,'realtime',None,[])
    return {'queued':queued,'scanned_message_id':cursor,'native_message_at':latest,'scan_backlog':cursor<native_max,'native_highwatermark':native_max}

def queue_state(outbox):
    with closing(outbox.connect()) as c:
        rows=c.execute("SELECT traffic_class,receipt_id IS NOT NULL,count(*) FROM outbox WHERE state='pending' GROUP BY traffic_class,receipt_id IS NOT NULL").fetchall()
    return {'realtime_pending':sum(n for lane,received,n in rows if not received and (lane or 100)<=20),
            'history_pending':sum(n for lane,received,n in rows if not received and (lane or 100)>20),
            'received_waiting_ack':sum(n for _,received,n in rows if received)}

_UNREACHABLE_ERRORS = frozenset({'ConnectError', 'ConnectTimeout', 'RemoteProtocolError'})

def _sleep_seconds(record, consecutive_errors):
    if record.get('status') == 'ok':
        if record.get('realtime_pending'):
            return 0.3
        if record.get('history_pending') or record.get('received_waiting_ack'):
            return 0.5
        return 3.0
    exp = min(max(int(consecutive_errors) - 1, 0), 4)
    if record.get('error_class') in _UNREACHABLE_ERRORS:
        # Cap at 25s so reconnect stays within freshness.py's 30s boot_grace window.
        return float(min(25, 3 * (2 ** exp)))
    return float(min(15, 3 * (2 ** min(exp, 3))))

def run(config,outbox,runtime,guard,blocked):
    counter=0;total=0;last_native=None;last_ok_at=None;consecutive_errors=0
    while True:
        start=time.time();record={'started_at':iso_utc(start),'status':'ok','collector_device_id':config['collector_id']}
        scans=[];sent_cycle=0
        try:
            guard()
            for source in config['sources']:
                if blocked(source['root']):raise RuntimeError('Retired source forbidden')
                result=scan(source,outbox,config['collector_id']);scans.append({'source_id':source['id'],**result})
                if result.get('native_message_at'):last_native=max(last_native or '',result['native_message_at'])
            record.update(scans=scans,scan_backlog=any(s.get('scan_backlog',False) for s in scans),native_message_at=last_native)
            q=queue_state(outbox)
            # Bounded catch-up burst: drain up to 4 batches / 10s per cycle while keeping status fresh.
            burst_deadline=time.monotonic()+10.0
            for _ in range(4):
                if not (q['realtime_pending'] or q['history_pending'] or q['received_waiting_ack']):
                    break
                counter+=1
                prefer_rt=(q['realtime_pending']>0) and (counter%5!=0)
                batch=send_pending(config,outbox,prefer_realtime=prefer_rt)
                sent_cycle+=batch['sent'];total+=batch['sent']
                q=queue_state(outbox)
                if batch['sent']==0 or time.monotonic()>=burst_deadline:
                    break
            consecutive_errors=0
            last_ok_at=iso_utc(time.time())
            record.update(sent=sent_cycle,sent_total=total,last_ok_at=last_ok_at,consecutive_errors=0,**q)
        except Exception as exc:
            consecutive_errors+=1
            record.update(status='error',error_class=type(exc).__name__,sent=sent_cycle,sent_total=total,
                          last_ok_at=last_ok_at,consecutive_errors=consecutive_errors)
            if scans:
                record.setdefault('scans',scans)
                record.setdefault('scan_backlog',any(s.get('scan_backlog',False) for s in scans))
            if last_native:
                record.setdefault('native_message_at',last_native)
            try:
                record.update(queue_state(outbox))
            except Exception:
                pass
        sleep_sec=_sleep_seconds(record,consecutive_errors)
        if record.get('status')=='error':
            record['next_retry_seconds']=sleep_sec
        record['finished_at']=iso_utc(time.time());record['seconds']=round(time.time()-start,3)
        target=Path(runtime)/'logs/realtime-status.json';tmp=target.with_suffix('.json.tmp');tmp.write_text(json.dumps(record,ensure_ascii=False,indent=2)+'\n');tmp.replace(target)
        time.sleep(sleep_sec)
