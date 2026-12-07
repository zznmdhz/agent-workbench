import sqlite3

import pytest

from awb.codec import sha256
from awb.db import Database
from awb.projector import project


def setup_db(tmp_path):
    db = Database(tmp_path / 'fts.db')
    db.initialize()
    with db.tx() as conn:
        conn.execute("INSERT INTO devices(id,name,os,environment,token_hash,registered_at) VALUES('dev','dev','test','local','hash','2026-01-01')")
        conn.execute("INSERT INTO sources(id,device_id,agent,profile,created_at) VALUES('src','dev','hermes','default','2026-01-01')")
    return db


def fact(native, body, event_id, previous=None):
    return {'event_id': event_id, 'content': {
        'source_instance_id': 'src', 'native_session_id': 'session',
        'fact_kind': 'message.observed', 'occurred_at': '2026-01-01T00:00:00Z',
        'source_order': 1, 'supersedes_event_id': previous,
        'execution': {'physical_device_id': 'dev'},
        'payload': {'native_message_id': native, 'role': 'user', 'input_origin': 'human',
                    'content_state': 'full' if body is not None else 'stats_only',
                    'body': body, 'finalized': True}}}


def matches(conn, term):
    return [r[0] for r in conn.execute('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?', (term,))]


def test_new_and_revised_messages_never_delete_by_unindexed_id(tmp_path):
    db = setup_db(tmp_path)
    with db.tx() as conn:
        trace = []
        conn.set_trace_callback(trace.append)
        project(conn, fact('one', 'oldunique', 'e1'))
        assert len(matches(conn, 'oldunique')) == 1
        project(conn, fact('two', 'untouchedunique', 'other'))
        project(conn, fact('one', 'newunique', 'e2', 'e1'))
        assert not matches(conn, 'oldunique')
        assert len(matches(conn, 'newunique')) == 1
        assert len(matches(conn, 'untouchedunique')) == 1
        project(conn, fact('one', None, 'e3', 'e2'))
        assert not matches(conn, 'newunique')
        assert len(matches(conn, 'untouchedunique')) == 1
        deletes = [s for s in trace if s.upper().startswith('DELETE FROM MESSAGES_FTS WHERE')]
        assert deletes and all('rowid' in s.lower() for s in deletes), deletes


def test_legacy_migration_preserves_rowids_duplicates_and_is_idempotent(tmp_path):
    db = setup_db(tmp_path)
    with db.tx() as conn:
        conn.execute('DROP TABLE messages_fts_rows')
        conn.executemany('INSERT INTO messages_fts(rowid,message_id,body) VALUES(?,?,?)',
                         [(7, 'legacy', 'legacyunique'), (19, 'legacy', 'duplicateunique'),
                          (35, 'other', 'otherunique')])
        before = [tuple(r) for r in conn.execute('SELECT rowid,message_id,body FROM messages_fts')]
    db.initialize()
    db.initialize()
    with db.read() as conn:
        assert before == [tuple(r) for r in conn.execute('SELECT rowid,message_id,body FROM messages_fts')]
        assert [(7, 'legacy'), (19, 'legacy'), (35, 'other')] == [tuple(r) for r in conn.execute('SELECT * FROM messages_fts_rows ORDER BY fts_rowid')]
        assert matches(conn, 'legacyunique') == ['legacy']
        plan = [r[3] for r in conn.execute('EXPLAIN QUERY PLAN DELETE FROM messages_fts WHERE rowid IN (SELECT fts_rowid FROM messages_fts_rows WHERE message_id=?) AND message_id=?', ('legacy', 'legacy'))]
        assert any('ix_messages_fts_rows_message' in s for s in plan)
        assert any('VIRTUAL TABLE INDEX' in s and '=' in s for s in plan), plan
    # Legacy duplicates for a real projected identity must all be replaced.
    message_id = sha256([sha256(['src', 'session']), 'one'])
    with db.tx() as conn:
        conn.execute("UPDATE messages_fts SET message_id=? WHERE message_id='legacy'", (message_id,))
        conn.execute("UPDATE messages_fts_rows SET message_id=? WHERE message_id='legacy'", (message_id,))
        project(conn, fact('one', 'replacementunique', 'e1'))
        assert not matches(conn, 'legacyunique')
        assert not matches(conn, 'duplicateunique')
        assert matches(conn, 'replacementunique') == [message_id]
        assert matches(conn, 'otherunique') == ['other']


def test_external_deletion_and_reused_rowid_cannot_delete_another_message(tmp_path):
    db = setup_db(tmp_path)
    with db.tx() as conn:
        project(conn, fact('one', 'privateunique', 'e1'))
        old_rowid = conn.execute('SELECT rowid FROM messages_fts').fetchone()[0]
        # Existing owner-delete/identity-repair SQL does not know the lookup table.
        conn.execute('DELETE FROM messages_fts WHERE message_id IN (SELECT id FROM messages)')
        assert not matches(conn, 'privateunique')
        conn.execute('INSERT INTO messages_fts(rowid,message_id,body) VALUES(?,?,?)', (old_rowid, 'unrelated', 'preservedunique'))
        project(conn, fact('one', None, 'e2', 'e1'))
        assert matches(conn, 'preservedunique') == ['unrelated']
        assert not matches(conn, 'privateunique')


def test_projection_without_fts_and_rollback_keep_original_semantics(tmp_path):
    db = setup_db(tmp_path)
    with db.tx() as conn:
        conn.execute('DROP TABLE messages_fts')
        conn.execute('DROP TABLE messages_fts_rows')
        project(conn, fact('one', 'fallbackunique', 'e1'))
        assert conn.execute('SELECT body FROM messages').fetchone()[0] == 'fallbackunique'
    with pytest.raises(RuntimeError):
        with db.tx() as conn:
            project(conn, fact('one', 'rollbackunique', 'e2', 'e1'))
            raise RuntimeError('abort')
    with db.read() as conn:
        assert conn.execute('SELECT body FROM messages').fetchone()[0] == 'fallbackunique'


def test_fts_revision_rolls_back_with_message_transaction(tmp_path):
    db = setup_db(tmp_path)
    with db.tx() as conn:
        project(conn, fact('one', 'committedunique', 'e1'))
        before = [tuple(r) for r in conn.execute('SELECT * FROM messages_fts_rows')]
    with pytest.raises(RuntimeError):
        with db.tx() as conn:
            project(conn, fact('one', 'abortedunique', 'e2', 'e1'))
            raise RuntimeError('abort')
    with db.read() as conn:
        assert len(matches(conn, 'committedunique')) == 1
        assert not matches(conn, 'abortedunique')
        assert before == [tuple(r) for r in conn.execute('SELECT * FROM messages_fts_rows')]
        assert conn.execute('SELECT event_id FROM messages').fetchone()[0] == 'e1'


def test_initialize_when_fts5_is_unavailable(tmp_path):
    class NoFTS(sqlite3.Connection):
        def execute(self, sql, *args, **kwargs):
            if sql.startswith('CREATE VIRTUAL TABLE'):
                raise sqlite3.OperationalError('no such module: fts5')
            return super().execute(sql, *args, **kwargs)

    class NoFTSDatabase(Database):
        def connect(self):
            conn = sqlite3.connect(self.path, isolation_level=None, factory=NoFTS)
            conn.row_factory = sqlite3.Row
            return conn

    db = NoFTSDatabase(tmp_path / 'nofts.db')
    db.initialize()
    db.initialize()
    with db.read() as conn:
        assert conn.execute("SELECT count(*) FROM sqlite_master WHERE name='messages_fts_rows'").fetchone()[0] == 0
