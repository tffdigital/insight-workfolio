"""Regression tests for public_api_url.py.  python3 -m unittest discover -s deploy/docker -p 'test_*.py'"""
import ipaddress
import subprocess
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from public_api_url import Refused, canonical  # noqa: E402

PROD = "189.72.144.117"
no_dns = lambda host, port: None  # noqa: E731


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
        ]:
            self.assertEqual(canonical(raw, no_dns), want, raw)

    def test_resolving_elsewhere_is_fine(self):
        self.assertEqual(canonical("https://api.docker.example.com", lambda h, p: {ipaddress.ip_address("203.0.113.9")}), "https://api.docker.example.com")


class RefusedUrls(unittest.TestCase):
    def refused(self, raw, resolver=no_dns):
        with self.assertRaises(Refused, msg=raw):
            canonical(raw, resolver)

    def test_production_api_every_spelling(self):
        # The exact-text comparison of c5cbdd3 accepted every one of these.
        for raw in [
            f"https://{PROD}", f"https://{PROD}/", f"https://{PROD}:443", f"https://{PROD}:8443", f"HTTPS://{PROD}",
            f"https://{PROD}.", "https://3175649397", "https://0xbd489075", "https://0xBD.0x48.0x90.0x75",
            "https://0275.0110.0220.0165", "https://189.72.37237", "https://189.4755573", "https://0275.72.144.117",
            "https://189.072.144.117", f"https://[::ffff:{PROD}]", "https://[::ffff:bd48:9075]", "https://[0:0:0:0:0:ffff:bd48:9075]",
            f"https://[::{PROD}]", "https://189%2e72%2e144%2e117", "https://１８９.７２.１４４.１１７",
        ]:
            self.refused(raw)

    def test_any_ip_literal(self):
        for raw in ["https://203.0.113.9", "https://[2001:db8::1]", "https://[fe80::1%25eth0]", "https://127.0.0.1", "https://[::1]", "https://2130706433"]:
            self.refused(raw)

    def test_production_address_embedded_in_a_name(self):
        for raw in [f"https://{PROD}.nip.io", "https://189-72-144-117.sslip.io", "https://api-bd489075.nip.io", f"https://x.{PROD}.sslip.io"]:
            self.refused(raw)

    def test_name_resolving_to_production(self):
        to_prod = lambda h, p: {ipaddress.ip_address(PROD)}  # noqa: E731
        to_mapped = lambda h, p: {ipaddress.ip_address(f"::ffff:{PROD}")}  # noqa: E731
        self.refused("https://api.docker.example.com", to_prod)
        self.refused("https://api.docker.example.com", to_mapped)

    def test_structure(self):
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
            "https://api..example.com",
        ]:
            self.refused(raw)


class Cli(unittest.TestCase):
    def run_cli(self, *args):
        return subprocess.run([sys.executable, "-I", str(Path(__file__).parent / "public_api_url.py"), *args], capture_output=True, text=True)

    def test_cli(self):
        ok = self.run_cli("HTTPS://API.invalid-but-fine.example.com:443/")
        self.assertEqual((ok.returncode, ok.stdout.strip()), (0, "https://api.invalid-but-fine.example.com"), ok.stderr)
        bad = self.run_cli(f"https://{PROD}:443")
        self.assertEqual(bad.returncode, 1)
        self.assertIn("refused", bad.stderr)
        self.assertEqual(self.run_cli().returncode, 1)


if __name__ == "__main__":
    unittest.main()
