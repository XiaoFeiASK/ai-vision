"""Tests for RFC 0005 SSRF-guarded, DNS-rebinding-resistant GuardedSourceHttpClient."""

from __future__ import annotations

import os
import socket
import ssl
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from unittest.mock import Mock, patch

from django.test import SimpleTestCase, override_settings

from apps.core.telemetry_import.contracts import (
    SOURCE_ADDRESS_BLOCKED,
    SOURCE_UNREACHABLE,
    SourceConnectionError,
)
from apps.core.telemetry_import.outbound_guard import (
    GuardedSourceHttpClient,
    ResponseSizeLimitError,
    _default_ssl_context,
)


def _start_test_server(handler_cls: type[BaseHTTPRequestHandler]):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
    thread = threading.Thread(
        target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True
    )
    thread.start()
    return server, thread


def _stop_test_server(server: ThreadingHTTPServer, thread: threading.Thread) -> None:
    server.shutdown()
    server.server_close()
    thread.join(timeout=5.0)


class GuardedSourceHttpClientTests(SimpleTestCase):
    def test_tls_minimum_is_enforced_for_each_ca_source(self) -> None:
        directory = os.path.dirname(__file__)
        for bundle, fallback, expected in (
            ("", "", {}),
            (__file__, directory, {"cafile": __file__}),
            ("", directory, {"capath": directory}),
        ):
            with (
                self.subTest(expected=expected),
                patch.dict(
                    os.environ, REQUESTS_CA_BUNDLE=bundle, CURL_CA_BUNDLE=fallback
                ),
                patch("ssl.create_default_context") as create,
            ):
                # Exercise the policy independently of the local OpenSSL defaults.
                ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                ctx.minimum_version = ssl.TLSVersion.MINIMUM_SUPPORTED
                create.return_value = ctx
                result = _default_ssl_context()
                create.assert_called_once_with(**expected)
                self.assertGreaterEqual(result.minimum_version, ssl.TLSVersion.TLSv1_2)
                self.assertTrue(result.check_hostname)
                self.assertEqual(result.verify_mode, ssl.CERT_REQUIRED)

    def test_preserves_stricter_system_tls_minimum(self) -> None:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_3
        with patch("ssl.create_default_context", return_value=ctx):
            self.assertEqual(
                _default_ssl_context().minimum_version, ssl.TLSVersion.TLSv1_3
            )

    def test_rejects_weak_caller_context_before_https_connect(self) -> None:
        ctx = Mock(spec=ssl.SSLContext, minimum_version=ssl.TLSVersion.MINIMUM_SUPPORTED)
        connect = Mock()
        client = GuardedSourceHttpClient(
            allowed_hosts=["127.0.0.1"], ssl_context=ctx, socket_factory=connect
        )
        with self.assertRaises(SourceConnectionError) as error:
            client.request("GET", "https://127.0.0.1/")
        self.assertEqual(error.exception.code, SOURCE_UNREACHABLE)
        connect.assert_not_called()
        self.assertEqual(ctx.minimum_version, ssl.TLSVersion.MINIMUM_SUPPORTED)

    def test_enforces_allowed_http_methods_get_only(self) -> None:
        client = GuardedSourceHttpClient(
            allowed_http_methods=frozenset({"GET"}),
            allowed_hosts=["http://127.0.0.1"],
        )
        for forbidden_method in ("POST", "PUT", "PATCH", "DELETE", "HEAD"):
            with self.subTest(method=forbidden_method):
                with self.assertRaises(SourceConnectionError) as ctx:
                    client.request(forbidden_method, "http://127.0.0.1:8080/api")
                self.assertEqual(ctx.exception.code, SOURCE_ADDRESS_BLOCKED)

    def test_blocks_loopback_private_link_local_ipv6_mapped_and_numeric_ipv4_variants(
        self,
    ) -> None:
        # Mock resolver never gets called for IP literals, and returns blocked IPs for hostnames
        def fake_resolver(hostname: str, port: int):
            mapping = {
                "loopback.test": [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", port))],
                "private10.test": [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("10.0.0.5", port))],
                "private172.test": [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("172.16.1.2", port))],
                "private192.test": [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("192.168.1.10", port))],
                "metadata.test": [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("169.254.169.254", port))],
                "cgnat.test": [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("100.64.0.1", port))],
                "ipv6-loopback.test": [(socket.AF_INET6, socket.SOCK_STREAM, 0, "", ("::1", port, 0, 0))],
                "ipv6-ula.test": [(socket.AF_INET6, socket.SOCK_STREAM, 0, "", ("fd12:3456::1", port, 0, 0))],
                "ipv6-mapped.test": [(socket.AF_INET6, socket.SOCK_STREAM, 0, "", ("::ffff:127.0.0.1", port, 0, 0))],
                "ipv6-linklocal.test": [(socket.AF_INET6, socket.SOCK_STREAM, 0, "", ("fe80::1", port, 0, 0))],
                "multicast.test": [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("224.0.0.1", port))],
                "unspecified.test": [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("0.0.0.0", port))],
                "dual-record.test": [
                    (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", port)),
                    (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", port)),
                ],
            }
            return mapping[hostname]

        client = GuardedSourceHttpClient(
            allowed_http_methods=frozenset({"GET"}),
            allowed_hosts=[],
            resolver=fake_resolver,
        )

        blocked_urls = [
            "https://127.0.0.1/api",
            "https://10.1.2.3/api",
            "https://172.20.0.1/api",
            "https://192.168.0.1/api",
            "https://169.254.169.254/latest/meta-data/",
            "https://[::1]/api",
            "https://[::ffff:127.0.0.1]/api",
            "https://[::ffff:7f00:1]/api",
            "https://[fe80::1]/api",
            "https://[fc00::1]/api",
            "https://[2002:7f00:0001::1]/api",  # 6to4 loopback
            "https://0x7f000001/api",  # hex IPv4 loopback
            "https://2130706433/api",  # decimal integer IPv4 loopback
            "https://0177.0.0.1/api",  # octal IPv4 loopback
            "https://127.1/api",  # short IPv4 loopback
            "https://0.0.0.0/api",
            "https://loopback.test/api",
            "https://private10.test/api",
            "https://private172.test/api",
            "https://private192.test/api",
            "https://metadata.test/api",
            "https://cgnat.test/api",
            "https://ipv6-loopback.test/api",
            "https://ipv6-ula.test/api",
            "https://ipv6-mapped.test/api",
            "https://ipv6-linklocal.test/api",
            "https://multicast.test/api",
            "https://unspecified.test/api",
            "https://dual-record.test/api",
            # URL validation edge cases
            "https://user:secret@example.com/api",
            "http://93.184.216.34/api",  # plain HTTP disallowed without http:// allowlist
            "ftp://example.com/api",
            "https://example.com/a\\b",
            "https://example.com/a b",
        ]

        for url in blocked_urls:
            with self.subTest(url=url):
                with self.assertRaises(SourceConnectionError) as ctx:
                    client.request("GET", url)
                self.assertEqual(ctx.exception.code, SOURCE_ADDRESS_BLOCKED)

    def test_allowlist_https_vs_explicit_http_and_wildcards_and_cidrs(self) -> None:
        class OkHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def do_GET(self) -> None:
                body = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)

        server, thread = _start_test_server(OkHandler)
        self.addCleanup(_stop_test_server, server, thread)
        port = server.server_address[1]

        # Bare host/CIDR without http:// requires HTTPS -> blocks plain HTTP
        with override_settings(AIVISION_TELEMETRY_IMPORT_ALLOWED_HOSTS=["127.0.0.1", "127.0.0.0/8"]):
            client = GuardedSourceHttpClient()
            with self.assertRaises(SourceConnectionError) as ctx:
                client.request("GET", f"http://127.0.0.1:{port}/ping")
            self.assertEqual(ctx.exception.code, SOURCE_ADDRESS_BLOCKED)

        # Explicit http:// allowlist entry permits plain HTTP
        with override_settings(AIVISION_TELEMETRY_IMPORT_ALLOWED_HOSTS=["http://127.0.0.0/8"]):
            client = GuardedSourceHttpClient()
            resp = client.request("GET", f"http://127.0.0.1:{port}/ping")
            self.assertEqual(resp.status_code, 200)
            self.assertEqual(resp.json(), {"ok": True})

        # Wildcard suffix allowlist matches subdomain, NOT apex or suffix-spoofed domain
        def wildcard_resolver(hostname: str, p: int):
            return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", p))]

        client_wc = GuardedSourceHttpClient(
            allowed_hosts=["http://*.internal.test"],
            resolver=wildcard_resolver,
        )
        resp = client_wc.request("GET", f"http://lf.internal.test:{port}/ping")
        self.assertEqual(resp.status_code, 200)

        for disallowed_host in ("internal.test", "evilinternal.test"):
            with self.assertRaises(SourceConnectionError) as ctx:
                client_wc.request("GET", f"http://{disallowed_host}:{port}/ping")
            self.assertEqual(ctx.exception.code, SOURCE_ADDRESS_BLOCKED)

    def test_prevents_dns_rebinding_by_connecting_to_validated_ip_with_host_header(
        self,
    ) -> None:
        observed_hosts: list[str] = []

        class HostCaptureHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def do_GET(self) -> None:
                observed_hosts.append(self.headers.get("Host", ""))
                body = b'{"pinned":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)

        server, thread = _start_test_server(HostCaptureHandler)
        self.addCleanup(_stop_test_server, server, thread)
        port = server.server_address[1]

        # Simulate DNS rebinding: first resolution returns the allowed IP (127.0.0.1),
        # while any second DNS lookup would return an attacker-controlled private IP (169.254.169.254).
        resolve_calls = 0
        connected_sockaddrs: list[tuple[Any, ...]] = []

        def rebinding_resolver(hostname: str, p: int):
            nonlocal resolve_calls
            resolve_calls += 1
            if resolve_calls == 1:
                return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("127.0.0.1", p))]
            return [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("169.254.169.254", p))]

        def tracking_socket_factory(family, socktype, proto, sockaddr, timeout):
            connected_sockaddrs.append(sockaddr)
            sock = socket.socket(family, socktype, proto)
            sock.settimeout(timeout)
            sock.connect(sockaddr)
            return sock

        client = GuardedSourceHttpClient(
            allowed_hosts=["http://127.0.0.1"],
            resolver=rebinding_resolver,
            socket_factory=tracking_socket_factory,
        )
        resp = client.request("GET", f"http://rebind.example.test:{port}/api/public/projects")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), {"pinned": True})
        # DNS was resolved ONCE; socket connected directly to the validated IP; Host header preserved.
        self.assertEqual(resolve_calls, 1)
        self.assertEqual(connected_sockaddrs, [("127.0.0.1", port)])
        self.assertEqual(observed_hosts, [f"rebind.example.test:{port}"])

    def test_redirect_revalidates_target_blocks_ssrf_and_strips_auth_cross_origin(
        self,
    ) -> None:
        received_auth_headers: list[str | None] = []

        class TargetHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def do_GET(self) -> None:
                received_auth_headers.append(self.headers.get("Authorization"))
                body = b'{"landed":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)

        target_srv, target_thr = _start_test_server(TargetHandler)
        self.addCleanup(_stop_test_server, target_srv, target_thr)
        target_port = target_srv.server_address[1]

        class RedirectHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def do_GET(self) -> None:
                if self.path == "/to-blocked":
                    location = "http://169.254.169.254/latest/meta-data/"
                elif self.path == "/to-cross-origin":
                    location = f"http://127.0.0.1:{target_port}/final"
                elif self.path == "/loop":
                    location = "/loop"
                else:
                    location = "/final"
                self.send_response(302)
                self.send_header("Location", location)
                self.send_header("Content-Length", "0")
                self.send_header("Connection", "close")
                self.end_headers()

        redir_srv, redir_thr = _start_test_server(RedirectHandler)
        self.addCleanup(_stop_test_server, redir_srv, redir_thr)
        redir_port = redir_srv.server_address[1]

        client = GuardedSourceHttpClient(
            allowed_hosts=["http://127.0.0.1"],
            max_redirects=2,
        )

        # Redirect to blocked metadata IP is rejected
        with self.assertRaises(SourceConnectionError) as ctx:
            client.request("GET", f"http://127.0.0.1:{redir_port}/to-blocked")
        self.assertEqual(ctx.exception.code, SOURCE_ADDRESS_BLOCKED)

        # Redirect loop stops after max_redirects
        with self.assertRaises(SourceConnectionError) as ctx:
            client.request("GET", f"http://127.0.0.1:{redir_port}/loop")
        self.assertEqual(ctx.exception.code, SOURCE_UNREACHABLE)

        # Cross-origin redirect strips Authorization header
        resp = client.request(
            "GET",
            f"http://127.0.0.1:{redir_port}/to-cross-origin",
            headers={"Authorization": "Basic c2VjcmV0"},
        )
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(received_auth_headers, [None])

    def test_enforces_response_size_limit(self) -> None:
        class LargeHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def do_GET(self) -> None:
                body = b"x" * 2048
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)

        server, thread = _start_test_server(LargeHandler)
        self.addCleanup(_stop_test_server, server, thread)
        port = server.server_address[1]

        client = GuardedSourceHttpClient(
            allowed_hosts=["http://127.0.0.1"],
            max_response_bytes=512,
        )
        with self.assertRaises(ResponseSizeLimitError) as ctx:
            client.request("GET", f"http://127.0.0.1:{port}/big")
        self.assertEqual(ctx.exception.code, SOURCE_UNREACHABLE)

    def test_connect_timeout_sets_timeout_detail_and_header_injection_blocked(
        self,
    ) -> None:
        def timing_out_socket_factory(_family, _socktype, _proto, _sockaddr, _timeout):
            raise TimeoutError("connect timed out")

        client = GuardedSourceHttpClient(
            allowed_hosts=["http://127.0.0.1"],
            socket_factory=timing_out_socket_factory,
        )
        with self.assertRaises(SourceConnectionError) as timeout_ctx:
            client.request("GET", "http://127.0.0.1:8080/slow")
        self.assertEqual(timeout_ctx.exception.code, SOURCE_UNREACHABLE)
        self.assertIs(timeout_ctx.exception.details.get("timeout"), True)

        class OkHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:
                return

            def do_GET(self) -> None:
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(b"{}")

        server, thread = _start_test_server(OkHandler)
        self.addCleanup(_stop_test_server, server, thread)
        port = server.server_address[1]
        real_client = GuardedSourceHttpClient(allowed_hosts=["http://127.0.0.1"])
        with self.assertRaises(SourceConnectionError) as hdr_ctx:
            real_client.request(
                "GET",
                f"http://127.0.0.1:{port}/ok",
                headers={"X-Custom": "bad\r\nInjected: yes"},
            )
        self.assertEqual(hdr_ctx.exception.code, SOURCE_ADDRESS_BLOCKED)

    def test_malformed_url_with_query_params_raises_source_connection_error(self) -> None:
        client = GuardedSourceHttpClient()
        for bad_url in ("http://[::1/api", "ftp://example.com/api", ""):
            with self.subTest(bad_url=bad_url):
                with self.assertRaises(SourceConnectionError) as ctx:
                    client.request("GET", bad_url, params={"limit": 1})
                self.assertEqual(ctx.exception.code, SOURCE_ADDRESS_BLOCKED)
