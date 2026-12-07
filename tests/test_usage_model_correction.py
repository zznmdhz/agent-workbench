import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from awb import raw_archive, usage_projection
from awb.db import Database


class UsageModelCorrectionTest(unittest.TestCase):
    def test_user_confirmed_batch_relabels_after_reduction_without_editing_rows(self):
        with tempfile.TemporaryDirectory() as root:
            db = Database(Path(root) / 'isolated.db')
            rule = dict(source_id='air-codex', native_id='session',
                        start_at='2026-11-30T05:34:35.265Z',
                        through_at='2026-11-30T07:59:29.711Z', model='gpt-6.2-astra')
            db.path.with_name('usage-model-corrections.json').write_text(json.dumps([rule]))
            hit = dict(agent='codex', source_id='air-codex', native_id='session', model='unknown',
                       precision='counter_interval', interval_start=rule['start_at'],
                       occurred_at=rule['through_at'], input_tokens=220, output_tokens=11)
            untouched = [{**hit, **change} for change in (
                {'interval_start': '2026-11-27T07:33:44Z'},
                {'occurred_at': '2026-11-30T07:59:29.712Z'},
                {'native_id': 'other'}, {'source_id': 'other'}, {'agent': 'hermes'},
                {'model': 'gpt-6.2-sol'}, {'precision': 'unallocated'},
            )]
            meta = {'same': True}
            with patch.object(usage_projection, 'enabled', return_value=True), \
                 patch.object(usage_projection, 'usage_range', return_value=([hit, *untouched], meta)):
                rows, info = raw_archive.usage_range(db, None, None)
            self.assertEqual(rows, [{**hit, 'model': rule['model']}, *untouched])
            self.assertEqual(hit['model'], 'unknown')
            self.assertIs(info, meta)
