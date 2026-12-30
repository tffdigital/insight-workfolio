#!/usr/bin/env python3
"""Checks DOCKER_PUBLIC_API_URL (the API origin baked into the Docker dashboard) and prints its canonical form.

    python3 deploy/docker/public_api_url.py "$DOCKER_PUBLIC_API_URL"   # stdout: https://host[:port]; exit 1 refused

Accepted: https://<DNS name>[:port][/], nothing else. The name is lowercased and :443 and a trailing / are dropped.
Refused: any scheme but https, credentials, a path, query or fragment, any IP literal in any spelling (dotted,
integer, hex, octal, short forms, IPv6, IPv4-mapped IPv6), a trailing-dot name, non-ASCII, reserved TLDs,
wildcard-DNS services (nip.io, sslip.io, ...), the production address embedded in any name, and the known
production hostnames.
DNS is deliberately NOT consulted: the Docker stack runs on the same VPS as production, so its own custom domain
legitimately resolves to the production IP. Names are judged by their text only, so the result never depends on
whether DNS is configured yet.
Tests: deploy/docker/test_public_api_url.py.
"""
import ipaddress
import re
import sys
from urllib.parse import urlsplit

# The systemd production API. The Docker dashboard must never be built against it.
PRODUCTION_IPS = {ipaddress.ip_address("189.72.144.117")}
# Names that reach the systemd production API (and their subdomains). srv2130302.hstgr.cloud is the VPS's
# Hostinger hostname. Add production's own domain here when it gets one.
PRODUCTION_HOSTS = {"srv2130302.hstgr.cloud"}
# Retired staging domain (and its subdomains): no DNS (staging moved to tffdigital.tech). A dashboard baked with it is dead.
RETIRED_HOSTS = {"tffdigital.com"}
# Wildcard-DNS services: <any address>.<service> resolves to that address, in more spellings than can be listed.
WILDCARD_DNS = {"nip.io", "sslip.io", "xip.io", "traefik.me", "localtest.me", "lvh.me", "vcap.me", "local.gd", "nip.direct"}
LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
TLD = re.compile(r"[a-z]{2,63}|xn--[a-z0-9-]{1,59}")
RESERVED_TLDS = {"localhost", "local", "internal", "invalid", "test", "example", "home", "lan", "arpa"}


class Refused(ValueError):
    pass


def _embedded_forms(ip):
    """How wildcard-DNS services (nip.io, sslip.io, ...) spell an address inside a name."""
    if ip.version != 4:
        return set()
    o = str(ip).split(".")
    return {".".join(o), "-".join(o), "%08x" % int(ip)}


def canonical(raw):
    if not isinstance(raw, str) or not raw or not raw.isascii() or not raw.isprintable() or any(c in raw for c in " \\"):
        raise Refused("must be a plain ASCII https URL without spaces or backslashes")
    if "?" in raw or "#" in raw:
        raise Refused("must not have a query or fragment")
    u = urlsplit(raw)
    if u.scheme != "https" or not raw[:8].lower() == "https://":
        raise Refused("must use https://")
    if "@" in u.netloc or u.username is not None or u.password is not None:
        raise Refused("must not contain credentials")
    if u.netloc.endswith(":"):
        raise Refused("has an empty port")
    if u.path not in ("", "/"):
        raise Refused("must be an origin, without a path")
    try:
        port = u.port
    except ValueError as e:
        raise Refused(f"invalid port: {e}") from None
    if port == 0:
        raise Refused("invalid port 0")
    host = u.hostname or ""
    if not host:
        raise Refused("has no host")
    try:
        ipaddress.ip_address(host.split("%")[0])
    except ValueError:
        pass
    else:
        raise Refused("must be a DNS name, not an IP address")
    if host.endswith("."):
        raise Refused("must not end with a dot")
    labels = host.split(".")
    if len(labels) < 2 or not all(LABEL.fullmatch(lb) for lb in labels) or not TLD.fullmatch(labels[-1]):
        # Also catches every numeric/hex/octal address spelling: its last label is never alphabetic.
        raise Refused("must be a DNS name (letters, digits and -, with an alphabetic top-level domain)")
    if labels[-1] in RESERVED_TLDS:
        raise Refused(f"must not use the reserved top-level domain .{labels[-1]}")
    within = lambda names: any(host == n or host.endswith("." + n) for n in names)  # noqa: E731
    if within(PRODUCTION_HOSTS):
        raise Refused("is the systemd production API")
    if within(RETIRED_HOSTS):
        raise Refused("is under the retired tffdigital.com staging domain (use https://workfolio.tffdigital.tech)")
    if within(WILDCARD_DNS):
        raise Refused("is a wildcard-DNS name (it can point at any address, production included)")
    for ip in PRODUCTION_IPS:
        if any(f in host for f in _embedded_forms(ip)):
            raise Refused("embeds the systemd production API address")
    return f"https://{host}" + (f":{port}" if port not in (None, 443) else "")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: public_api_url.py <url>")
    try:
        out = canonical(sys.argv[1])
    except Refused as e:
        print(f"DOCKER_PUBLIC_API_URL refused: {e}", file=sys.stderr)
        sys.exit(1)
    print(out)
