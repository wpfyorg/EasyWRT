"""Subprocess timeouts kill and reap hanging test fixtures."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

from tests.test_addons_lock import UpdateFixture
from tests.test_addons_ops import Fixture


def hanging_tool(path, pidfile):
    path.write_text(
        '#!/bin/sh\n'
        f'echo $$ > {pidfile}\n'
        "/bin/echo 'partial output'\n"
        'exec sleep 30\n')
    path.chmod(0o700)
    return path


def wait_gone(pid, timeout=3):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.05)
    return False


class TimeoutSafetyTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.tmp = Path(self.folder.name)

    def tearDown(self):
        self.folder.cleanup()

    def test_addons_fixture_timeout_kills_child_and_reports_output(self):
        fx = Fixture(self.tmp)
        pidfile = self.tmp / 'addons.pid'
        exe = hanging_tool(self.tmp / 'hang-ucode', pidfile)
        started = time.monotonic()
        with self.assertRaises(AssertionError) as raised:
            fx.run(exe, 'review', timeout=2.0)
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 7)
        message = str(raised.exception)
        self.assertIn('review timed out after 2.0s', message)
        self.assertIn('partial output', message)
        self.assertTrue(pidfile.exists())
        pid = int(pidfile.read_text().strip())
        self.assertTrue(wait_gone(pid), f'child {pid} still alive')

    def test_updater_fixture_timeout_kills_child_and_reports_output(self):
        fx = Fixture(self.tmp)
        up = UpdateFixture(self.tmp, fx, self.tmp / 'unused-ucode')
        pidfile = self.tmp / 'updater.pid'
        exe = hanging_tool(self.tmp / 'hang-updater', pidfile)
        up.exe = exe
        started = time.monotonic()
        with self.assertRaises(AssertionError) as raised:
            up.run('start', timeout=2.0)
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 7)
        message = str(raised.exception)
        self.assertIn('updater start timed out after 2.0s', message)
        self.assertIn('partial output', message)
        self.assertTrue(pidfile.exists())
        pid = int(pidfile.read_text().strip())
        self.assertTrue(wait_gone(pid), f'child {pid} still alive')


if __name__ == '__main__':
    unittest.main()
