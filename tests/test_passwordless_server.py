"""User-selected password-free web access on every network."""
import pytest
from fastapi import Depends
from fastapi.testclient import TestClient
from awb.auth import require_owner_write
from awb.api import create_app


def test_passwordless_opens_without_cookie(tmp_path, monkeypatch):
    monkeypatch.delenv('AWB_PASSWORDLESS', raising=False)
    app = create_app(tmp_path / 'passwordless.db')
    client = TestClient(app, base_url='http://127.0.0.1:8765', client=('127.0.0.1', 12345))
    response = client.get('/auth/me')
    assert response.status_code == 200, response.text
    assert response.json()['authenticated'] is True
    assert response.json()['csrf']
    assert not client.cookies
    assert client.get('/v1/devices').status_code == 200


@pytest.mark.parametrize('host', ['192.168.1.50', '100.65.32.58', '203.0.113.50', '2001:db8::50'])
def test_any_network_needs_no_password(tmp_path, host):
    app = create_app(tmp_path / 'network.db')
    client = TestClient(app, base_url='http://dashboard.example:8765', client=(host, 12345))
    assert client.get('/auth/me').status_code == 200
    assert client.get('/v1/devices').status_code == 200


@pytest.mark.parametrize('route', ['/auth/login', '/auth/setup', '/auth/logout'])
def test_password_endpoints_are_retired(tmp_path, route):
    client = TestClient(create_app(tmp_path / 'retired.db'))
    assert client.post(route).status_code == 410
    assert client.get('/auth/setup-status').json()['needs_setup'] is False


def test_csrf_and_collector_guards_remain(tmp_path):
    app = create_app(tmp_path / 'guards.db')

    @app.post('/test-write', dependencies=[Depends(require_owner_write)])
    def write_probe():
        return {'ok': True}

    client = TestClient(app, base_url='http://dashboard.example:8765')
    csrf = client.get('/auth/me').json()['csrf']
    assert client.post('/test-write').status_code == 403
    assert client.post('/test-write', headers={'x-awb-csrf': csrf}).status_code == 200
    assert client.post('/test-write', headers={'x-awb-csrf': csrf, 'origin': 'http://evil.example'}).status_code == 403
    assert client.post('/v1/ingest/batches', json={}).status_code == 401

