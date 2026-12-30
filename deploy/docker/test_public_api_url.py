"""Regression tests for public_api_url.py.  python3 -m unittest discover -s deploy/docker -p 'test_*.py'"""
import socket
import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
from public_api_url import Refused, canonical  # noqa: E402

PROD = "189.72.144.117"
CUSTOM = "https://api-docker.workfolio-example.com"


def dns(answer):
    """socket.getaddrinfo stand-in: NXDOMAIN (answer None) or every name resolving to <answer>."""
    def fake(host, *a, **k):
        if answer is None:
            raise socket.gaierror(socket.EAI_NONAME, "Name or service not known")
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (answer, 443))]
    return mock.patch("socket.getaddrinfo", side_effect=fake)


class CustomDomain(unittest.TestCase):
    """FIX 1: the Docker stack's own domain points at the shared VPS, i.e. the production IP. That is allowed."""

    def test_before_dns_is_configured(self):
        with dns(None) as m:
            self.assertEqual(canonical(CUSTOM), CUSTOM)
        m.assert_not_called()

    def test_after_it_resolves_to_the_vps_ip(self):
        with dns(PROD) as m:
            self.assertEqual(canonical(CUSTOM), CUSTOM)
            self.assertEqual(canonical(CUSTOM + ":443/"), CUSTOM)
        m.assert_not_called()

    def test_cli_with_real_dns(self):
        ok = subprocess.run([sys.executable, "-I", str(Path(__file__).parent / "public_api_url.py"), CUSTOM], capture_output=True, text=True)
        self.assertEqual((ok.returncode, ok.stdout.strip(), ok.stderr), (0, CUSTOM, ""))


class Accepted(unittest.TestCase):
    def test_canonical_forms(self):
        for raw, want in [
            ("https://api.docker.example.com", "https://api.docker.example.com"),
            ("https://api.docker.example.com/", "https://api.docker.example.com"),
            ("https://API.Docker.Example.COM", "https://api.docker.example.com"),
            ("HTTPS://api.docker.example.com", "https://api.docker.example.com"),
            ("https://api.docker.example.com:443", "https://api.docker.example.com"),
            ("https://api.docker.example.com:0443", "https://api.docker.example.com"),
            ("https://api.docker.example.com:8443", "https://api.docker.example.com:8443"),
            ("https://api.xn--bcher-kva.com", "https://api.xn--bcher-kva.com"),
            ("https://notnip.io.example.com", "https://notnip.io.example.com"),
        ]:
            self.assertEqual(canonical(raw), want, raw)


class RefusedUrls(unittest.TestCase):
    def refused(self, raw):
        with self.assertRaises(Refused, msg=raw):
            canonical(raw)

    def test_raw_production_ip_every_spelling(self):
        for raw in [
            f"https://{PROD}", f"https://{PROD}/", f"https://{PROD}:443", f"https://{PROD}:8443", f"HTTPS://{PROD}",
            f"https://{PROD}.", "https://3175649397", "https://0xbd489075", "https://0xBD.0x48.0x90.0x75",
            "https://0275.0110.0220.0165", "https://189.72.37237", "https://189.4755573", "https://0275.72.144.117",
            "https://189.072.144.117", "https://189%2e72%2e144%2e117", "https://１８９.７２.１４４.１１７",
        ]:
            self.refused(raw)

    def test_raw_ipv6(self):
        for raw in [
            f"https://[::ffff:{PROD}]", "https://[::ffff:bd48:9075]", "https://[0:0:0:0:0:ffff:bd48:9075]", f"https://[::{PROD}]",
            "https://[2001:db8::1]", "https://[2001:db8::1]:8443", "https://[fe80::1%25eth0]", "https://[::1]", "https://[::]",
        ]:
            self.refused(raw)

    def test_any_other_ipv4_literal(self):
        for raw in ["https://203.0.113.9", "https://127.0.0.1", "https://2130706433", "https://10.0.0.1:8443"]:
            self.refused(raw)

    def test_nip_io_and_sslip_io(self):
        for raw in [
            f"https://{PROD}.nip.io", "https://189-72-144-117.nip.io", "https://bd489075.nip.io", f"https://api.{PROD}.nip.io",
            f"https://{PROD}.sslip.io", "https://189-72-144-117.sslip.io", "https://api-bd489075.sslip.io", f"https://x.{PROD}.sslip.io",
            "https://189-072-144-117.sslip.io", "https://203.0.113.9.nip.io", "https://nip.io", "https://SSLIP.IO",
            f"https://{PROD}.traefik.me", f"https://{PROD}.xip.io", "https://api.lvh.me",
        ]:
            self.refused(raw)

    def test_production_address_embedded_in_any_name(self):
        for raw in [f"https://{PROD}.example.com", "https://189-72-144-117.example.com", "https://api-bd489075.example.com"]:
            self.refused(raw)

    def test_known_production_hostname(self):
        for raw in ["https://srv2130302.hstgr.cloud", "https://SRV2130302.HSTGR.CLOUD:443/", "https://srv2130302.hstgr.cloud:8443",
                    "https://api.srv2130302.hstgr.cloud"]:
            self.refused(raw)

    def test_retired_com_origin(self):
        for raw in ["https://workfolio.tffdigital.com", "https://WORKFOLIO.tffdigital.com:443/", "https://workfolio-app.tffdigital.com"]:
            self.refused(raw)
        self.assertEqual(canonical("https://workfolio.tffdigital.tech"), "https://workfolio.tffdigital.tech")

    def test_invalid_formats(self):
        for raw in [
            "", " https://api.example.com", "https://api.example.com ", "https://api.example.com\n", "http://api.example.com",
            "ftp://api.example.com", "//api.example.com", "api.example.com", "https:api.example.com", "https:///api.example.com",
            "https://user@api.example.com", "https://user:pw@api.example.com", f"https://api.example.com@{PROD}",
            f"https://api.example.com\\@{PROD}", "https://api.example.com/api", "https://api.example.com/api/v1",
            "https://api.example.com//", "https://api.example.com?x=1", "https://api.example.com?", "https://api.example.com#x",
            "https://api.example.com#", "https://api.example.com:", "https://api.example.com:0", "https://api.example.com:65536",
            "https://api.example.com:-1", "https://api.example.com:+443", "https://api.example.com:44 3", "https://api.example.com.",
            "https://localhost", "https://api.localhost", "https://api.internal", "https://api.local", "https://xn--bcher-kva.example",
            "https://api", "https://-api.example.com", "https://api_x.example.com", "https://api.exämple.com", "https://api.example.c0m",
            "https://api..example.com", "https://", "https://:443",
        ]:
            self.refused(raw)


class Cli(unittest.TestCase):
    def run_cli(self, *args):
        return subprocess.run([sys.executable, "-I", str(Path(__file__).parent / "public_api_url.py"), *args], capture_output=True, text=True)

    def test_cli(self):
        ok = self.run_cli("HTTPS://API.Docker.Example.com:443/")
        self.assertEqual((ok.returncode, ok.stdout.strip()), (0, "https://api.docker.example.com"), ok.stderr)
        for bad in [f"https://{PROD}:443", "https://srv2130302.hstgr.cloud", f"https://{PROD}.nip.io"]:
            r = self.run_cli(bad)
            self.assertEqual((r.returncode, r.stdout), (1, ""), bad)
            self.assertIn("refused", r.stderr)
        self.assertEqual(self.run_cli().returncode, 1)


if __name__ == "__main__":
    unittest.main()
