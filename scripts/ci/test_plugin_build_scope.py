"""Exercise plugin scope selection and real build/merge shell construction.

Controlled producers/verifiers replace compilation and artifact inspection;
these checks do not build plugins or establish runtime compatibility.
"""

import fnmatch
import itertools
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

import yaml

from test_native_workflow_scope import evaluate_condition


ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / '.github/workflows/release-plugins.yml'
EXPRESSION = re.compile(r'\$\{\{\s*(.*?)\s*\}\}', re.DOTALL)
DEFAULT_ROWS = [
    dict(runner='ubuntu-22.04', target='x86_64-unknown-linux-gnu',
         platform='linux-gnu/x64', container='quay.io/pypa/manylinux_2_28_x86_64', glibc='2.28'),
    dict(runner='ubuntu-22.04-arm', target='aarch64-unknown-linux-gnu',
         platform='linux-gnu/arm64', container='quay.io/pypa/manylinux_2_28_aarch64', glibc='2.28'),
    dict(runner='macos-15', target='aarch64-apple-darwin',
         platform='darwin/arm64', container='', glibc=''),
    dict(runner='macos-15-intel', target='x86_64-apple-darwin',
         platform='darwin/x64', container='', glibc=''),
]


def workflow():
    return yaml.safe_load(WORKFLOW.read_text())


def scope_value(expression, selected):
    """Evaluate the limited Actions input/JSON syntax used by this workflow."""
    if type(selected) is not bool:
        raise AssertionError('Scope input must be a typed boolean')
    if expression == 'inputs.linux_amd64_only':
        return selected
    choice = re.fullmatch(
        r"fromJSON\(inputs\.linux_amd64_only\s*&&\s*'([^']+)'\s*\|\|\s*'([^']+)'\)",
        expression, re.DOTALL)
    if not choice:
        raise AssertionError('Unexpected scope expression: ' + expression)
    return json.loads(choice[1] if selected else choice[2])


def matrix_rows(selected):
    value = workflow()['jobs']['rust-hooks']['strategy']['matrix']['include']
    if isinstance(value, list):
        return value
    match = EXPRESSION.fullmatch(value)
    if not match:
        raise AssertionError('Matrix must be a complete typed expression')
    return scope_value(match[1], selected)


def render(value, selected):
    def replace(match):
        if match[1] == 'matrix.target':
            return 'x86_64-unknown-linux-gnu'
        resolved = scope_value(match[1], selected)
        return json.dumps(resolved) if isinstance(resolved, bool) else resolved
    return EXPRESSION.sub(replace, value)


def step_named(job, name):
    return next(step for step in workflow()['jobs'][job]['steps'] if step.get('name') == name)


def shell_step(step, root, selected, **environment):
    env = dict(os.environ, **environment)
    env['PATH'] = str(Path(sys.executable).parent) + os.pathsep + env['PATH']
    env.update({key: render(value, selected) for key, value in step.get('env', {}).items()})
    return subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', render(step['run'], selected)],
                          cwd=root, env=env, text=True, capture_output=True, timeout=10, check=False)


def merge_fixture(selected, *, reject=False, windows=True):
    with tempfile.TemporaryDirectory(prefix='aiv-plugin-merge-') as directory:
        root = Path(directory)
        scripts = root / 'plugins/scripts'
        scripts.mkdir(parents=True)
        (root / 'fragments/fixture').mkdir(parents=True)
        # The fake merge models complete platform fragments; verification must
        # select the same scope, rather than silently accepting partial output.
        (scripts / 'merge_plugin_dist.py').write_text(
            'import json,os\nfrom pathlib import Path\n'
            'Path("dist").mkdir()\n'
            'Path("dist/platforms.json").write_text(os.environ["AVAILABLE_PLATFORMS"])\n')
        (scripts / 'verify_plugin_dist.py').write_text(
            'import argparse,json,os\nfrom pathlib import Path\n'
            'p=argparse.ArgumentParser()\n'
            'p.add_argument("--dist", required=True)\n'
            'p.add_argument("--require-privacy", action="store_true", required=True)\n'
            'p.add_argument("--max-glibc", choices=["2.28"])\n'
            'p.add_argument("--platform", choices=["linux-gnu/x64","linux-gnu/arm64","darwin/arm64","darwin/x64","windows/x64"])\n'
            'p.add_argument("--agent", choices=["codex"])\n'
            'a=p.parse_args()\n'
            'expected=[a.platform] if a.platform else ["linux-gnu/x64","linux-gnu/arm64","darwin/arm64","darwin/x64"]\n'
            'available=json.loads((Path(a.dist)/"platforms.json").read_text())\n'
            'if (a.platform == "windows/x64") != (a.agent == "codex"):\n'
            '    raise SystemExit("Windows is a Codex-only hook")\n'
            'if a.platform != "windows/x64" and a.max_glibc != "2.28":\n'
            '    raise SystemExit("missing Linux binary compatibility baseline")\n'
            'if not set(expected) <= set(available) or os.environ["REJECT_VERIFICATION"] == "true":\n'
            '    raise SystemExit("incomplete or invalid plugin scope")\n'
            'verified=Path(a.dist)/"verified.json"\n'
            'previous=json.loads(verified.read_text()) if verified.exists() else []\n'
            'verified.write_text(json.dumps(previous + expected))\n')
        platforms = ['linux-gnu/x64'] if selected else [
            'linux-gnu/x64', 'linux-gnu/arm64', 'darwin/arm64', 'darwin/x64']
        if not selected and windows:
            platforms.append('windows/x64')
        result = shell_step(step_named('merge', 'Merge fragments'), root, selected,
                            PLUGINS_DIR='plugins', AVAILABLE_PLATFORMS=json.dumps(platforms),
                            REJECT_VERIFICATION=json.dumps(reject))
        verified = root / 'dist/verified.json'
        return result, json.loads(verified.read_text()) if verified.exists() else None, (root / 'plugin-dist.tar.gz').exists()


def build_fixture(job, *, fail_agent=''):
    with tempfile.TemporaryDirectory(prefix='aiv-plugin-build-') as directory:
        root = Path(directory)
        (root / 'scripts').mkdir()
        log = root / 'commands.jsonl'
        (root / 'scripts/build_plugins.py').write_text(
            'import json,os,sys\n'
            'with open(os.environ["COMMAND_LOG"], "a") as output:\n'
            '    output.write(json.dumps(sys.argv[1:])+"\\n")\n'
            'agent=sys.argv[sys.argv.index("--agent")+1]\n'
            'if agent == os.environ["FAIL_AGENT"]: raise SystemExit(9)\n')
        name = 'Build Rust hooks' if job == 'rust-hooks' else 'Build Node plugins'
        result = shell_step(step_named(job, name), root, True,
                            COMMAND_LOG=str(log), FAIL_AGENT=fail_agent)
        return result, [json.loads(line) for line in log.read_text().splitlines()]


class PluginBuildScopeTests(unittest.TestCase):
    def test_manual_and_reusable_scope_are_optional_typed_booleans(self):
        document = workflow()
        triggers = document.get('on', document.get(True))
        for event in ('workflow_dispatch', 'workflow_call'):
            with self.subTest(event=event):
                inputs = (triggers[event] or {}).get('inputs', {})
                self.assertIn('linux_amd64_only', inputs)
                scope = inputs['linux_amd64_only']
                self.assertEqual(scope['type'], 'boolean')
                self.assertIs(scope['default'], False)
                self.assertFalse(scope.get('required', False))

    def test_selected_scope_preserves_exact_linux_x64_baseline(self):
        self.assertEqual(matrix_rows(True), [DEFAULT_ROWS[0]])

    def test_existing_callers_still_receive_all_four_platforms(self):
        self.assertEqual(matrix_rows(False), DEFAULT_ROWS)
        caller = yaml.safe_load((ROOT / '.github/workflows/release-images.yml').read_text())
        plugin_job = caller['jobs']['plugins']
        self.assertEqual(plugin_job['uses'], './.github/workflows/release-plugins.yml')
        self.assertNotIn('linux_amd64_only', plugin_job.get('with', {}))

    def test_only_the_release_planner_can_supply_a_reused_hook_fragment(self):
        document = workflow()
        events = document.get('on', document.get(True))
        self.assertNotIn('reuse_hooks', events['workflow_dispatch']['inputs'])
        option = events['workflow_call']['inputs']['reuse_hooks']
        self.assertEqual(option['type'], 'boolean')
        self.assertIs(option['default'], False)
        caller = yaml.safe_load((WORKFLOW.parent / 'release-images.yml').read_text())
        self.assertNotIn('reuse_hooks', caller.get('on', caller.get(True))['workflow_dispatch']['inputs'])
        prepare = caller['jobs']['prepare']
        self.assertEqual(prepare['outputs']['reuse_hooks'], '${{ steps.reuse.outputs.reuse_hooks }}')
        self.assertEqual(caller['jobs']['plugins']['with']['reuse_hooks'],
                         "${{ needs.prepare.outputs.reuse_hooks == 'true' }}")
        upload, = [s for s in prepare['steps'] if s.get('with', {}).get('path') == '${{ runner.temp }}/reused-hooks/']
        self.assertEqual(upload['uses'], 'actions/upload-artifact@v4')
        self.assertEqual(upload['with']['if-no-files-found'], 'error')
        self.assertEqual(upload['with']['name'], 'plugin-dist-${{ github.run_attempt }}-reused-hooks')
        download, = [s for s in document['jobs']['merge']['steps'] if s.get('uses') == 'actions/download-artifact@v4']
        self.assertTrue(fnmatch.fnmatchcase(upload['with']['name'], download['with']['pattern']))
        for output in ('true', 'false', ''):
            self.assertEqual(evaluate_condition(upload['if'], {'steps.reuse.outputs.reuse_hooks': output}),
                             output == 'true')

    def test_planner_receives_the_hook_directory_and_rebuild_option(self):
        caller = yaml.safe_load((WORKFLOW.parent / 'release-images.yml').read_text())
        step, = [s for s in caller['jobs']['prepare']['steps'] if s.get('id') == 'reuse']
        capture = """python3() { printf '%s\\n' "$@"; }\n"""
        for force, release in (('', ''), ('false', 'v0.8.0'), ('true', 'v0.8.0')):
            result = subprocess.run(['bash', '-c', capture + step['run']], text=True, capture_output=True,
                                    env=dict(os.environ, FORCE_REBUILD=force, REUSE_RELEASE=release,
                                             RUNNER_TEMP='/runner temp'), check=True, timeout=10)
            expected = ['scripts/ci/release_reuse.py', 'prepare', '--directory', '/runner temp/release-plan',
                        '--release', release, '--hooks-dir', '/runner temp/reused-hooks']
            self.assertEqual(result.stdout.splitlines(), expected + (['--force'] if force == 'true' else []))

    def test_merge_requires_the_exact_build_results_for_each_scope(self):
        jobs = workflow()['jobs']
        self.assertNotIn('if', jobs['node-plugins'])
        producers = ('rust-hooks', 'windows-codex', 'node-plugins')
        self.assertEqual(set(jobs['merge']['needs']), set(producers))
        statuses = ('success', 'skipped', 'failure', 'cancelled')
        for linux_only, reuse, expected in (
            (False, False, ('success', 'success', 'success')),
            (False, True, ('skipped', 'skipped', 'success')),
            (True, False, ('success', 'skipped', 'success')),
            (True, True, ('success', 'skipped', 'success')),
        ):
            values = {'inputs.linux_amd64_only': linux_only, 'inputs.reuse_hooks': reuse}
            with self.subTest(linux_only=linux_only, reuse=reuse):
                for job, status in zip(producers[:2], expected[:2]):
                    condition = EXPRESSION.fullmatch(jobs[job]['if'])[1]
                    self.assertEqual(evaluate_condition(condition, values), status == 'success')
                for results in itertools.product(statuses, repeat=len(producers)):
                    values.update({'needs.' + job + '.result': status for job, status in zip(producers, results)})
                    self.assertEqual(evaluate_condition(jobs['merge']['if'], values), results == expected, results)
                    if results == expected:
                        self.assertFalse(evaluate_condition(jobs['merge']['if'], values, cancelled=True))

    def test_onboarding_runs_with_node_even_when_hooks_are_reused(self):
        jobs = workflow()['jobs']
        checks = [(name, step) for name, job in jobs.items() for step in job['steps']
                  if step.get('run') == 'make test-onboarding']
        self.assertEqual([name for name, _ in checks], ['node-plugins'])
        step = checks[0][1]
        self.assertNotIn('if', step)
        self.assertFalse(step.get('continue-on-error'))
        steps = jobs['node-plugins']['steps']
        self.assertTrue(any(s.get('uses', '').startswith('actions/setup-node@') and 'if' not in s
                            for s in steps[:steps.index(step)]))

    def test_only_shared_hook_checks_are_limited_to_linux_x64(self):
        steps = workflow()['jobs']['rust-hooks']['steps']
        for command in ('make test-privacy-replay', 'make test-metrics-auth'):
            step, = [s for s in steps if s.get('run') == command]
            self.assertEqual(step['if'], "matrix.target == 'x86_64-unknown-linux-gnu'")
        for command in ('make test-privacy-hooks', 'make verify-hook-dist'):
            step, = [s for s in steps if s.get('run', '').startswith(command)]
            self.assertNotIn('if', step)

    def test_only_manual_formal_builds_can_override_the_arm64_runner(self):
        workflows = ROOT / '.github/workflows'
        caller = yaml.safe_load((workflows / 'release-images.yml').read_text())
        caller_jobs = caller['jobs']
        option = 'use_macos_15_arm64'
        manual = caller.get('on', caller.get(True))['workflow_dispatch']['inputs']
        self.assertEqual(manual[option]['type'], 'boolean')
        self.assertIs(manual[option]['default'], False)
        self.assertNotIn('formal_release', manual)
        self.assertEqual(
            {job for job, definition in caller_jobs.items() if option in definition.get('with', {})},
            {'plugins', 'cli'},
        )
        for caller_job, filename, build_job, platform_key in (
            ('plugins', 'release-plugins.yml', 'rust-hooks', 'platform'),
            ('cli', 'release-cli.yml', 'build', 'hook_platform'),
        ):
            with self.subTest(workflow=filename):
                document = yaml.safe_load((workflows / filename).read_text())
                events = document.get('on', document.get(True))
                for key in ('formal_release', option):
                    declaration = events['workflow_call']['inputs'][key]
                    self.assertEqual(declaration['type'], 'boolean')
                    self.assertIs(declaration['default'], False)
                    self.assertFalse(declaration.get('required', False))
                    self.assertNotIn(key, (events['workflow_dispatch'] or {}).get('inputs', {}))
                self.assertEqual(caller_jobs[caller_job]['uses'], './.github/workflows/' + filename)
                passed = caller_jobs[caller_job]['with']
                self.assertEqual(passed['formal_release'], "${{ needs.prepare.outputs.tier == 'release' }}")
                self.assertEqual(passed[option], "${{ github.event_name == 'workflow_dispatch' && "
                                 "needs.prepare.outputs.tier == 'release' && inputs.use_macos_15_arm64 == true }}")
                job = document['jobs'][build_job]
                rows = matrix_rows(False) if caller_job == 'plugins' else job['strategy']['matrix']['include']
                self.assertEqual([row['runner'] for row in rows if row[platform_key] == 'darwin/arm64'],
                                 ['macos-15'])
                self.assertEqual(
                    job['runs-on'],
                    "${{ matrix." + platform_key + " == 'darwin/arm64' && "
                    "inputs.formal_release && !inputs.use_macos_15_arm64 && 'macos-26' || matrix.runner }}",
                )

    def test_both_formal_runners_check_the_shipped_arm64_binaries(self):
        prepare = step_named('rust-hooks', 'Preserve the macOS ARM64 deployment target')
        verify = step_named('rust-hooks', 'Verify the shipped ARM64 macOS deployment target')
        for step in (prepare, verify):
            self.assertEqual(step['if'], "matrix.platform == 'darwin/arm64' && inputs.formal_release")
        self.assertIn('test "$(uname -m)" = arm64', prepare['run'])
        self.assertIn('MACOSX_DEPLOYMENT_TARGET=11.0', prepare['run'])
        self.assertIn('test "${#binaries[@]}" -eq 3', verify['run'])
        self.assertIn('check_macos_arm64_release.py "${binaries[@]}"', verify['run'])

        cli = yaml.safe_load((WORKFLOW.parent / 'release-cli.yml').read_text())
        build = next(step for step in cli['jobs']['build']['steps'] if step.get('name') == 'Test and build')
        self.assertEqual(build['env']['VERIFY_MACOS_ARM64_BASELINE'],
                         "${{ matrix.hook_platform == 'darwin/arm64' && inputs.formal_release }}")
        self.assertIn('check_macos_arm64_release.py --artifact cli dist/aiv', build['run'])

    def test_real_merge_shell_verifies_selected_or_complete_scope_before_archiving(self):
        for selected, expected in ((True, ['linux-gnu/x64']), (False, [
                'linux-gnu/x64', 'linux-gnu/arm64', 'darwin/arm64', 'darwin/x64', 'windows/x64'])):
            with self.subTest(selected=selected):
                result, verified, archive = merge_fixture(selected)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(verified, expected)
                self.assertTrue(archive)

    def test_complete_merge_requires_windows_codex_before_archiving(self):
        result, verified, archive = merge_fixture(False, windows=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn('windows/x64', verified)
        self.assertFalse(archive)

    def test_verifier_failure_cannot_produce_archive(self):
        for selected in (False, True):
            with self.subTest(selected=selected):
                result, verified, archive = merge_fixture(selected, reject=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIsNone(verified)
                self.assertFalse(archive)

    def test_all_agents_build_individually_and_first_failure_stops_each_loop(self):
        for job, agents in (('rust-hooks', ['claude-code', 'codex', 'kimi']),
                            ('node-plugins', ['opencode', 'openclaw', 'pi', 'dsh'])):
            with self.subTest(job=job):
                result, commands = build_fixture(job)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual([command[command.index('--agent') + 1] for command in commands], agents)
                for command in commands:
                    self.assertEqual(command[-2:], ['--output', 'dist'])
                    if job == 'rust-hooks':
                        self.assertEqual(command[2:4], ['--target', 'x86_64-unknown-linux-gnu'])
                    else:
                        self.assertIn('--install-deps', command)
                result, commands = build_fixture(job, fail_agent=agents[1])
                self.assertEqual(result.returncode, 9)
                self.assertEqual([command[command.index('--agent') + 1] for command in commands], agents[:2])

    def test_checkouts_and_artifacts_need_no_secrets_or_private_fetch(self):
        document = workflow()
        self.assertEqual(document['permissions'], {'contents': 'read'})
        self.assertNotIn('secrets.', WORKFLOW.read_text())
        for job in document['jobs'].values():
            for step in job['steps']:
                if step.get('uses', '').startswith('actions/checkout@'):
                    self.assertIs(step.get('with', {}).get('persist-credentials'), False)
                    self.assertNotIn('repository', step.get('with', {}))
        uploads = [step['with']['name'] for job in document['jobs'].values()
                   for step in job['steps'] if step.get('uses', '').startswith('actions/upload-artifact@')]
        self.assertEqual(uploads, [
            'plugin-dist-${{ github.run_attempt }}-${{ matrix.target }}',
            'plugin-dist-${{ github.run_attempt }}-x86_64-pc-windows-msvc',
            'plugin-dist-${{ github.run_attempt }}-node',
            'plugin-dist-${{ github.run_attempt }}',
            'plugin-release-${{ github.run_attempt }}'])


if __name__ == '__main__':
    unittest.main()
