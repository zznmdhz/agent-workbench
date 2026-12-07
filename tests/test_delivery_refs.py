from awb.capture import explicit_references


def test_hermes_native_attachment_and_delivery_markers():
    record = {'content': '请看\n@image:/allowed/screen.png\n[screenshot]\n\nMEDIA:/allowed/最终文档.docx\n'}
    assert explicit_references(record) == ['/allowed/screen.png', '/allowed/最终文档.docx']


def test_known_file_tool_json_arguments_are_explicit_refs_not_shell_paths():
    record = {'tool_calls': '[{"function":{"name":"write_file","arguments":"{\\"path\\":\\"/allowed/report.md\\",\\"content\\":\\"text\\"}"}}]'}
    assert explicit_references(record) == ['/allowed/report.md']
    assert explicit_references({'function': {'name': 'terminal', 'arguments': '{"command":"cat /not-an-artifact"}'}}) == []


def test_unrelated_nested_schema_fields_do_not_crash_reference_capture():
    record = {'content': '{"schema":{"name":{"kind":"field"},"type":{"shape":"object"}}}'}
    assert explicit_references(record) == []
