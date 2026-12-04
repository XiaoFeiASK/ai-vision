"""Process-level cancellation coverage for the isolated release upgrade smoke."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest


class ReleaseUpgradeCancellationTest(unittest.TestCase):
    def test_sigterm_unwinds_deployment_and_removes_private_runtime(self):
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory)
            fixture = '''
import time
import release_upgrade_smoke as smoke

def run(baseline, target, runtime, summary, guide_dir=None):
    try:
        (baseline / 'started').write_text(str(runtime))
        time.sleep(60)
    finally:
        summary['deployment_cleanup'] = True

smoke.run = run
raise SystemExit(smoke.main())
'''
            with subprocess.Popen([sys.executable, '-B', '-c', fixture, '--baseline-dir', directory,
                                   '--target-dir', directory, '--out', directory], cwd=Path(__file__).parent,
                                  stdout=subprocess.DEVNULL, env={**os.environ, 'TMPDIR': directory}) as child:
                try:
                    for _ in range(250):
                        if (out / 'started').exists() or child.poll() is not None:
                            break
                        time.sleep(0.02)
                    runtime = Path((out / 'started').read_text())
                    child.terminate()
                    self.assertEqual(child.wait(timeout=5), 1)
                finally:
                    if child.poll() is None:
                        child.kill()
            summary = json.loads((out / 'summary.json').read_text())
            self.assertTrue(summary['deployment_cleanup'])
            self.assertEqual(summary['status'], 'failed')
            self.assertFalse(runtime.exists())
