"""SSRF-guarded, DNS-rebinding-resistant read-only HTTP client for telemetry imports.

Enforces RFC 0005 §Security:
- Per-adapter read-only HTTP method allowlist (e.g. GET-only for Langfuse v1).
- Strict URL validation (rejects non-http(s), credentials, whitespace, control
  chars, backslashes, malformed ports, and numeric IPv4 bypass encodings).
- DNS resolution validation rejecting loopback, private, link-local, multicast,
  unspecified, reserved, and non-global IPv4/IPv6 addresses (including
  IPv4-mapped IPv6, 6to4, and Teredo) unless explicitly permitted by
  `AIVISION_TELEMETRY_IMPORT_ALLOWED_HOSTS`.
- HTTPS required unless the matching allowlist entry explicitly starts with
  `http://`.
- Connects directly to the validated IP socket address (preventing DNS
  rebinding between check and connect) while preserving the `Host` header.
  HTTPS requires TLS 1.2 or newer and preserves SNI.
- Manual bounded redirect following with full re-validation and cross-origin
  credential stripping.
"""

from __future__ import annotations

import http.client
import ipaddress
import os
import socket
import ssl
import time
import zlib
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Sequence
from urllib.parse import urlencode, urljoin, urlsplit, urlunsplit

from .contracts import (
    SOURCE_ADDRESS_BLOCKED,
    SOURCE_UNREACHABLE,
    SourceConnectionError,
    SourceHttpResponse,
)

DEFAULT_TIMEOUT_SECONDS = 30.0
DEFAULT_MAX_REDIRECTS = 5
DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
_READ_CHUNK_BYTES = 64 * 1024
_REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})
_SENSITIVE_REDIRECT_HEADERS = frozenset({"authorization", "cookie", "proxy-authorization"})

IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address
IPNetwork = ipaddress.IPv4Network | ipaddress.IPv6Network
ResolverFn = Callable[[str, int], list[tuple[int, int, int, str, tuple[Any, ...]]]]
SocketFactoryFn = Callable[[int, int, int, tuple[Any, ...], float], socket.socket]


class ResponseSizeLimitError(SourceConnectionError):
    """Raised when an upstream response exceeds `max_response_bytes`."""

    def __init__(self, message: str, *, details: Mapping[str, Any] | None = None) -> None:
        super().__init__(SOURCE_UNREACHABLE, message, details=details)


@dataclass(frozen=True)
class _AllowlistRule:
    allows_http: bool
    port: int | None
    exact_host: str | None = None
    wildcard_suffix: str | None = None
    network: IPNetwork | None = None

    def matches_port(self, port: int) -> bool:
        return self.port is None or self.port == port

    def matches_host(self, hostname: str, port: int) -> bool:
        if not self.matches_port(port):
            return False
        normalized = hostname.rstrip(".").lower()
        if self.exact_host is not None:
            return normalized == self.exact_host
        if self.wildcard_suffix is not None:
            # *.example.internal matches sub.example.internal, never example.internal
            return (
                normalized.endswith("." + self.wildcard_suffix)
                and len(normalized) > len(self.wildcard_suffix) + 1
            )
        return False

    def matches_ip(self, ip: IPAddress, port: int) -> bool:
        if self.network is None or not self.matches_port(port):
            return False
        candidates = [ip]
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
            candidates.append(ip.ipv4_mapped)
        return any(
            candidate.version == self.network.version and candidate in self.network
            for candidate in candidates
        )


def _has_forbidden_chars(value: str) -> bool:
    return any(
        ord(ch) < 0x20 or ord(ch) == 0x7F or ch.isspace() or ch == "\\"
        for ch in value
    )


def _parse_int_part(part: str) -> int | None:
    if not part:
        return None
    try:
        if part.startswith(("0x", "0X")):
            if len(part) == 2:
                return None
            return int(part, 16)
        if part.startswith("0") and len(part) > 1:
            return int(part, 8)
        if not part.isdigit():
            return None
        return int(part, 10)
    except ValueError:
        return None


def _parse_legacy_ipv4(hostname: str) -> ipaddress.IPv4Address | None:
    """Parse standard and POSIX/BSD numeric IPv4 encodings deterministically.

    Catches decimal integers (`2130706433`), hex (`0x7f000001`), octal
    (`0177.0.0.1`), and short forms (`127.1`, `127.0.1`) consistently across OSes.
    """
    if not hostname or ":" in hostname:
        return None
    parts = hostname.split(".")
    if not (1 <= len(parts) <= 4):
        return None
    nums: list[int] = []
    for part in parts:
        parsed = _parse_int_part(part)
        if parsed is None or parsed < 0:
            return None
        nums.append(parsed)

    if len(nums) == 1:
        value = nums[0]
        if value > 0xFFFFFFFF:
            return None
    elif len(nums) == 2:
        a, b = nums
        if a > 0xFF or b > 0xFFFFFF:
            return None
        value = (a << 24) | b
    elif len(nums) == 3:
        a, b, c = nums
        if a > 0xFF or b > 0xFF or c > 0xFFFF:
            return None
        value = (a << 24) | (b << 16) | c
    else:
        a, b, c, d = nums
        if any(octet > 0xFF for octet in (a, b, c, d)):
            return None
        value = (a << 24) | (b << 16) | (c << 8) | d
    return ipaddress.IPv4Address(value)


def _parse_ip_literal(hostname: str) -> IPAddress | None:
    stripped = hostname.strip("[]")
    try:
        return ipaddress.ip_address(stripped)
    except ValueError:
        pass
    return _parse_legacy_ipv4(stripped)


def is_blocked_ip(ip: IPAddress) -> bool:
    """Return True if an IP is non-global or belongs to any restricted range."""
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            return is_blocked_ip(ip.ipv4_mapped)
        if ip.sixtofour is not None and is_blocked_ip(ip.sixtofour):
            return True
        if ip.teredo is not None and any(is_blocked_ip(part) for part in ip.teredo):
            return True
    return bool(
        ip.is_loopback
        or ip.is_private
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_unspecified
        or ip.is_reserved
        or not ip.is_global
    )


def _parse_allowlist_entry(raw_entry: str) -> _AllowlistRule | None:
    entry = raw_entry.strip()
    if not entry:
        return None

    allows_http = False
    lower = entry.lower()
    if lower.startswith("http://"):
        allows_http = True
        remainder = entry[7:]
    elif lower.startswith("https://"):
        allows_http = False
        remainder = entry[8:]
    else:
        remainder = entry

    remainder = remainder.rstrip("/")
    if not remainder or "/" in remainder:
        # Either a CIDR block (no path) or a bare host with trailing path.
        try:
            network = ipaddress.ip_network(remainder, strict=False)
            return _AllowlistRule(allows_http=allows_http, port=None, network=network)
        except ValueError:
            # Strip path suffix if someone supplied http://host:port/subpath
            remainder = remainder.split("/", 1)[0]
            if not remainder:
                return None

    port: int | None = None
    host_part = remainder

    if host_part.startswith("["):
        end_bracket = host_part.find("]")
        if end_bracket == -1:
            return None
        inside = host_part[1:end_bracket]
        after = host_part[end_bracket + 1 :]
        if after:
            if not after.startswith(":") or not after[1:].isdigit():
                return None
            port = int(after[1:])
        host_part = inside
    else:
        # Distinguish bare IPv6 literal from host:port
        if host_part.count(":") == 1:
            candidate_host, candidate_port = host_part.rsplit(":", 1)
            if candidate_port.isdigit():
                host_part = candidate_host
                port = int(candidate_port)

    if port is not None and not (1 <= port <= 65535):
        return None

    # Check IP / CIDR first
    try:
        network = ipaddress.ip_network(host_part, strict=False)
        return _AllowlistRule(allows_http=allows_http, port=port, network=network)
    except ValueError:
        pass

    legacy_ipv4 = _parse_legacy_ipv4(host_part)
    if legacy_ipv4 is not None:
        network = ipaddress.ip_network(f"{legacy_ipv4}/32", strict=False)
        return _AllowlistRule(allows_http=allows_http, port=port, network=network)

    normalized_host = host_part.rstrip(".").lower()
    if normalized_host.startswith("*.") and len(normalized_host) > 2:
        return _AllowlistRule(
            allows_http=allows_http,
            port=port,
            wildcard_suffix=normalized_host[2:],
        )
    if not normalized_host or "*" in normalized_host:
        return None
    return _AllowlistRule(
        allows_http=allows_http,
        port=port,
        exact_host=normalized_host,
    )


def parse_allowlist(entries: Sequence[str] | None) -> tuple[_AllowlistRule, ...]:
    rules: list[_AllowlistRule] = []
    for raw in entries or ():
        if not isinstance(raw, str):
            continue
        parsed = _parse_allowlist_entry(raw)
        if parsed is not None:
            rules.append(parsed)
    return tuple(rules)


def _default_resolver(
    hostname: str, port: int
) -> list[tuple[int, int, int, str, tuple[Any, ...]]]:
    return socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)


def _default_socket_factory(
    family: int,
    socktype: int,
    proto: int,
    sockaddr: tuple[Any, ...],
    timeout: float,
) -> socket.socket:
    sock = socket.socket(family, socktype, proto)
    try:
        sock.settimeout(timeout)
        sock.connect(sockaddr)
    except Exception:
        sock.close()
        raise
    return sock


def _default_ssl_context() -> ssl.SSLContext:
    ca_bundle = os.getenv("REQUESTS_CA_BUNDLE") or os.getenv("CURL_CA_BUNDLE")
    if ca_bundle and os.path.isdir(ca_bundle):
        ctx = ssl.create_default_context(capath=ca_bundle)
    elif ca_bundle and os.path.isfile(ca_bundle):
        ctx = ssl.create_default_context(cafile=ca_bundle)
    else:
        ctx = ssl.create_default_context()
    # Preserve stricter platform defaults. CodeQL cannot infer the floor from max().
    ctx.minimum_version = (
        ssl.TLSVersion.TLSv1_2
        if ctx.minimum_version < ssl.TLSVersion.TLSv1_2
        else ctx.minimum_version
    )
    return ctx


class _PinnedHTTPConnection(http.client.HTTPConnection):
    """HTTPConnection bound to an already-connected, pre-validated socket."""

    def __init__(
        self,
        host: str,
        port: int,
        *,
        pinned_sock: socket.socket,
        timeout: float,
    ) -> None:
        super().__init__(host=host, port=port, timeout=timeout)
        self._pinned_sock = pinned_sock

    def connect(self) -> None:
        self.sock = self._pinned_sock


def _append_query_params(url: str, params: Mapping[str, Any] | None) -> str:
    if not params:
        return url
    filtered = [
        (str(key), str(value))
        for key, value in params.items()
        if value is not None
    ]
    if not filtered:
        return url
    parsed = urlsplit(url)
    extra = urlencode(filtered, doseq=False)
    query = f"{parsed.query}&{extra}" if parsed.query else extra
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, query, parsed.fragment))


def _format_host_header(hostname: str, scheme: str, port: int) -> str:
    try:
        ip_obj = ipaddress.ip_address(hostname)
        host_part = f"[{ip_obj.compressed}]" if ip_obj.version == 6 else ip_obj.compressed
    except ValueError:
        host_part = hostname
    default_port = 443 if scheme == "https" else 80
    if port == default_port:
        return host_part
    return f"{host_part}:{port}"


def _read_bounded_body(
    response: http.client.HTTPResponse,
    *,
    max_bytes: int,
    content_encoding: str,
) -> bytes:
    encoding = content_encoding.strip().lower()
    if encoding not in {"", "identity", "gzip"}:
        raise SourceConnectionError(
            SOURCE_UNREACHABLE,
            f"Unsupported upstream Content-Encoding: {encoding!r}",
        )
    if encoding == "gzip":
        decompressor = zlib.decompressobj(16 + zlib.MAX_WBITS)
        raw_total = 0
        out = bytearray()
        while True:
            chunk = response.read(_READ_CHUNK_BYTES)
            if not chunk:
                break
            raw_total += len(chunk)
            if raw_total > max_bytes:
                raise ResponseSizeLimitError(
                    f"Source response exceeded maximum allowed size of {max_bytes} bytes"
                )
            remaining = max_bytes - len(out) + 1
            try:
                piece = decompressor.decompress(chunk, remaining)
            except zlib.error as exc:
                raise SourceConnectionError(
                    SOURCE_UNREACHABLE, f"Corrupt gzip response from source: {exc}"
                ) from exc
            out.extend(piece)
            if len(out) > max_bytes or decompressor.unconsumed_tail:
                raise ResponseSizeLimitError(
                    f"Decompressed source response exceeded maximum allowed size of {max_bytes} bytes"
                )
        tail_budget = max_bytes - len(out) + 1
        tail = decompressor.flush(max(1, tail_budget))
        out.extend(tail)
        if len(out) > max_bytes:
            raise ResponseSizeLimitError(
                f"Decompressed source response exceeded maximum allowed size of {max_bytes} bytes"
            )
        return bytes(out)

    out = bytearray()
    while True:
        chunk = response.read(_READ_CHUNK_BYTES)
        if not chunk:
            break
        out.extend(chunk)
        if len(out) > max_bytes:
            raise ResponseSizeLimitError(
                f"Source response exceeded maximum allowed size of {max_bytes} bytes"
            )
    return bytes(out)


class GuardedSourceHttpClient:
    """SSRF-guarded HTTP client that pins each request to its validated IP."""

    def __init__(
        self,
        *,
        allowed_http_methods: frozenset[str] = frozenset({"GET"}),
        allowed_hosts: Sequence[str] | None = None,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        max_redirects: int = DEFAULT_MAX_REDIRECTS,
        max_response_bytes: int = DEFAULT_MAX_RESPONSE_BYTES,
        resolver: ResolverFn | None = None,
        socket_factory: SocketFactoryFn | None = None,
        ssl_context: ssl.SSLContext | None = None,
        before_request: Callable[[], None] | None = None,
    ) -> None:
        self._allowed_http_methods = frozenset(
            method.upper() for method in allowed_http_methods
        )
        self._explicit_allowed_hosts = (
            tuple(allowed_hosts) if allowed_hosts is not None else None
        )
        self._timeout = float(timeout)
        self._max_redirects = int(max_redirects)
        self._max_response_bytes = int(max_response_bytes)
        self._resolver = resolver or _default_resolver
        self._socket_factory = socket_factory or _default_socket_factory
        self._ssl_context = ssl_context
        self._before_request = before_request

    @property
    def allowed_http_methods(self) -> frozenset[str]:
        return self._allowed_http_methods

    def _current_rules(self) -> tuple[_AllowlistRule, ...]:
        if self._explicit_allowed_hosts is not None:
            return parse_allowlist(self._explicit_allowed_hosts)
        from django.conf import settings

        if not settings.configured:
            return ()
        configured = getattr(settings, "AIVISION_TELEMETRY_IMPORT_ALLOWED_HOSTS", ())
        return parse_allowlist(configured)

    def _validate_method(self, method: str) -> str:
        if not isinstance(method, str) or not method.strip():
            raise SourceConnectionError(
                SOURCE_ADDRESS_BLOCKED, "HTTP method must be a non-empty string"
            )
        normalized = method.strip().upper()
        if normalized not in self._allowed_http_methods:
            raise SourceConnectionError(
                SOURCE_ADDRESS_BLOCKED,
                f"HTTP method {normalized!r} is not permitted for this source adapter",
                details={
                    "method": normalized,
                    "allowed_methods": sorted(self._allowed_http_methods),
                },
            )
        return normalized

    def _parse_and_validate_url(
        self, url: str
    ) -> tuple[str, str, int, str, str]:
        if not isinstance(url, str) or not url:
            raise SourceConnectionError(
                SOURCE_ADDRESS_BLOCKED, "Request URL must be a non-empty string"
            )
        if _has_forbidden_chars(url):
            raise SourceConnectionError(
                SOURCE_ADDRESS_BLOCKED,
                "Request URL contains forbidden whitespace, backslash, or control characters",
            )
        try:
            parsed = urlsplit(url)
        except ValueError as exc:
            raise SourceConnectionError(
                SOURCE_ADDRESS_BLOCKED, f"Malformed request URL: {exc}"
            ) from exc

        scheme = (parsed.scheme or "").lower()
        if scheme not in {"http", "https"}:
            raise SourceConnectionError(
                SOURCE_ADDRESS_BLOCKED,
                f"Unsupported URL scheme {scheme!r}; only http and https are allowed",
            )
        if (
            parsed.username is not None
            or parsed.password is not None
            or "@" in parsed.netloc
        ):
            raise SourceConnectionError(
                SOURCE_ADDRESS_BLOCKED,
                "Embedded credentials in request URL are not allowed",
            )
        hostname = parsed.hostname
        if not hostname:
            raise SourceConnectionError(
                SOURCE_ADDRESS_BLOCKED, "Request URL is missing a hostname"
            )
        try:
            port = parsed.port
        except ValueError as exc:
            raise SourceConnectionError(
                SOURCE_ADDRESS_BLOCKED, f"Invalid port in request URL: {exc}"
            ) from exc
        if port is None:
            port = 443 if scheme == "https" else 80
        elif not (1 <= port <= 65535):
            raise SourceConnectionError(
                SOURCE_ADDRESS_BLOCKED, f"Port {port} is outside valid TCP range"
            )

        path = parsed.path or "/"
        target = f"{path}?{parsed.query}" if parsed.query else path
        return scheme, hostname.lower(), port, target, url

    def _resolve_and_authorize(
        self,
        *,
        scheme: str,
        hostname: str,
        port: int,
    ) -> list[tuple[int, int, int, tuple[Any, ...], IPAddress]]:
        rules = self._current_rules()
        require_http = scheme == "http"

        host_rules = [rule for rule in rules if rule.matches_host(hostname, port)]
        host_allows_private = bool(host_rules)
        host_allows_http = any(rule.allows_http for rule in host_rules)

        ip_literal = _parse_ip_literal(hostname)
        resolved: list[tuple[int, int, int, tuple[Any, ...], IPAddress]] = []

        if ip_literal is not None:
            family = socket.AF_INET6 if ip_literal.version == 6 else socket.AF_INET
            sockaddr: tuple[Any, ...] = (
                (ip_literal.compressed, port, 0, 0)
                if ip_literal.version == 6
                else (ip_literal.compressed, port)
            )
            resolved.append((family, socket.SOCK_STREAM, 0, sockaddr, ip_literal))
        else:
            try:
                infos = self._resolver(hostname, port)
            except OSError as exc:
                raise SourceConnectionError(
                    SOURCE_UNREACHABLE,
                    f"Failed to resolve source host {hostname!r}: {exc}",
                ) from exc
            seen_addrs: set[tuple[int, str]] = set()
            for family, socktype, proto, _canonname, sockaddr in infos:
                if family not in (socket.AF_INET, socket.AF_INET6):
                    continue
                ip_str = sockaddr[0]
                key = (family, ip_str)
                if key in seen_addrs:
                    continue
                seen_addrs.add(key)
                try:
                    ip_obj = ipaddress.ip_address(ip_str)
                except ValueError as exc:
                    raise SourceConnectionError(
                        SOURCE_ADDRESS_BLOCKED,
                        f"Resolved invalid IP address {ip_str!r} for host {hostname!r}",
                    ) from exc
                resolved.append((family, socktype, proto, sockaddr, ip_obj))

        if not resolved:
            raise SourceConnectionError(
                SOURCE_UNREACHABLE,
                f"DNS resolution returned no usable addresses for host {hostname!r}",
            )

        for _family, _socktype, _proto, _sockaddr, ip_obj in resolved:
            ip_rules = [rule for rule in rules if rule.matches_ip(ip_obj, port)]
            ip_allows_private = bool(ip_rules)
            ip_allows_http = any(rule.allows_http for rule in ip_rules)

            if require_http and not (host_allows_http or ip_allows_http):
                raise SourceConnectionError(
                    SOURCE_ADDRESS_BLOCKED,
                    f"Plain HTTP to {hostname}:{port} is blocked; HTTPS is required "
                    "unless explicitly allowed with http:// in AIVISION_TELEMETRY_IMPORT_ALLOWED_HOSTS",
                )

            if is_blocked_ip(ip_obj):
                if not (host_allows_private or ip_allows_private):
                    raise SourceConnectionError(
                        SOURCE_ADDRESS_BLOCKED,
                        f"Resolved address {ip_obj.compressed} for host {hostname!r} is blocked",
                    )

        return resolved

    def _open_pinned_connection(
        self,
        *,
        scheme: str,
        hostname: str,
        port: int,
        endpoints: Sequence[tuple[int, int, int, tuple[Any, ...], IPAddress]],
        timeout: float,
    ) -> _PinnedHTTPConnection:
        # A caller may share its context with other clients. Never mutate it here.
        if (
            scheme == "https"
            and self._ssl_context is not None
            and self._ssl_context.minimum_version < ssl.TLSVersion.TLSv1_2
        ):
            raise SourceConnectionError(
                SOURCE_UNREACHABLE, "Telemetry import requires TLS 1.2 or newer"
            )
        last_error: Exception | None = None
        for family, socktype, proto, sockaddr, _ip_obj in endpoints:
            sock: socket.socket | None = None
            try:
                sock = self._socket_factory(family, socktype, proto, sockaddr, timeout)
                if scheme == "https":
                    ctx = self._ssl_context or _default_ssl_context()
                    sock = ctx.wrap_socket(sock, server_hostname=hostname)
                return _PinnedHTTPConnection(
                    hostname, port, pinned_sock=sock, timeout=timeout
                )
            except (OSError, ssl.SSLError) as exc:
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass
                last_error = exc
        is_timeout = isinstance(last_error, (TimeoutError, socket.timeout))
        raise SourceConnectionError(
            SOURCE_UNREACHABLE,
            f"Unable to connect to {scheme}://{hostname}:{port}: {last_error}",
            details={"timeout": True} if is_timeout else None,
        ) from last_error

    def request(
        self,
        method: str,
        url: str,
        *,
        params: Mapping[str, Any] | None = None,
        headers: Mapping[str, str] | None = None,
        timeout: float | None = None,
        max_response_bytes: int | None = None,
    ) -> SourceHttpResponse:
        current_method = self._validate_method(method)
        # Validate base URL before appending query params so malformed or non-string
        # URLs always surface as SourceConnectionError(SOURCE_ADDRESS_BLOCKED).
        self._parse_and_validate_url(url)
        current_url = _append_query_params(url, params)
        effective_timeout = self._timeout if timeout is None else float(timeout)
        effective_max_bytes = (
            self._max_response_bytes
            if max_response_bytes is None
            else int(max_response_bytes)
        )
        current_headers = {str(k): str(v) for k, v in (headers or {}).items()}
        started = time.monotonic()

        for redirect_count in range(self._max_redirects + 1):
            current_method = self._validate_method(current_method)
            scheme, hostname, port, target, normalized_url = self._parse_and_validate_url(
                current_url
            )
            endpoints = self._resolve_and_authorize(
                scheme=scheme, hostname=hostname, port=port
            )

            if self._before_request is not None:
                self._before_request()
            conn = self._open_pinned_connection(
                scheme=scheme,
                hostname=hostname,
                port=port,
                endpoints=endpoints,
                timeout=effective_timeout,
            )
            try:
                conn.putrequest(
                    current_method,
                    target,
                    skip_host=True,
                    skip_accept_encoding=True,
                )
                conn.putheader("Host", _format_host_header(hostname, scheme, port))
                has_accept_encoding = False
                has_user_agent = False
                for key, value in current_headers.items():
                    lower_key = key.lower()
                    if lower_key == "host":
                        continue
                    if lower_key == "accept-encoding":
                        has_accept_encoding = True
                    elif lower_key == "user-agent":
                        has_user_agent = True
                    conn.putheader(key, value)
                if not has_accept_encoding:
                    conn.putheader("Accept-Encoding", "gzip, identity")
                if not has_user_agent:
                    conn.putheader("User-Agent", "aivision-telemetry-import/1")
                conn.endheaders()

                raw_response = conn.getresponse()
                status_code = int(raw_response.status)
                response_headers = {
                    key: value for key, value in raw_response.getheaders()
                }
                location = raw_response.getheader("Location")

                if status_code in _REDIRECT_STATUSES and location:
                    # Drain/close before following redirect
                    if redirect_count >= self._max_redirects:
                        raise SourceConnectionError(
                            SOURCE_UNREACHABLE,
                            f"Exceeded maximum redirects ({self._max_redirects})",
                        )
                    next_url = urljoin(normalized_url, location.strip())
                    next_scheme, next_host, next_port, _, _ = (
                        self._parse_and_validate_url(next_url)
                    )
                    if (next_scheme, next_host, next_port) != (scheme, hostname, port):
                        current_headers = {
                            k: v
                            for k, v in current_headers.items()
                            if k.lower() not in _SENSITIVE_REDIRECT_HEADERS
                        }
                    if status_code == 303:
                        current_method = "GET"
                    current_url = next_url
                    continue

                body = _read_bounded_body(
                    raw_response,
                    max_bytes=effective_max_bytes,
                    content_encoding=raw_response.getheader("Content-Encoding") or "",
                )
                rtt_ms = (time.monotonic() - started) * 1000.0
                return SourceHttpResponse(
                    status_code=status_code,
                    headers=response_headers,
                    body=body,
                    url=normalized_url,
                    rtt_ms=rtt_ms,
                )
            except SourceConnectionError:
                raise
            except ValueError as exc:
                raise SourceConnectionError(
                    SOURCE_ADDRESS_BLOCKED,
                    f"Invalid HTTP header or request parameter: {exc}",
                ) from exc
            except (TimeoutError, socket.timeout) as exc:
                raise SourceConnectionError(
                    SOURCE_UNREACHABLE,
                    f"Request to {scheme}://{hostname}:{port} timed out: {exc}",
                    details={"timeout": True},
                ) from exc
            except (http.client.HTTPException, OSError, ssl.SSLError) as exc:
                raise SourceConnectionError(
                    SOURCE_UNREACHABLE,
                    f"HTTP transport failure talking to {scheme}://{hostname}:{port}: {exc}",
                ) from exc
            finally:
                try:
                    conn.close()
                except OSError:
                    pass

        raise SourceConnectionError(
            SOURCE_UNREACHABLE,
            f"Exceeded maximum redirects ({self._max_redirects})",
        )
