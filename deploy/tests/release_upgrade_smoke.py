"""Verify a saved-state Docker upgrade using two checksum-verified Stable seekdb kits."""

import argparse
import base64
import json
from pathlib import Path
import re
import shutil
import tempfile
import uuid

from seekdb_deploy_smoke import (
    CANDIDATE_PLATFORM, CONTAINER_VARS, IMAGE_VARS, Smoke, TraceCanary, database_config, deployment_values,
    handle_termination,
)


def diagnosis_record(smoke, write=False):
    # Resolve the connection inside the service so its URL stays private.
    probe = """
import json, sys
from sqlalchemy import create_engine, text
from agentlens.config import Settings
options = json.load(sys.stdin)
try:
    with create_engine(Settings().ob_url, hide_parameters=True).begin() as db:
        if db.execute(text('SELECT DATABASE()')).scalar_one() != 'agentlens':
            raise ValueError('unexpected diagnosis database')
        if options['write']:
            db.execute(text('CREATE TABLE aiv_upgrade_probe (id VARCHAR(64) PRIMARY KEY)'))
            db.execute(text('INSERT INTO aiv_upgrade_probe (id) VALUES (:id)'), {'id': options['id']})
        record = db.execute(text('SELECT id FROM aiv_upgrade_probe WHERE id = :id'), {'id': options['id']})
        if record.scalar_one() != options['id']:
            raise ValueError('missing diagnosis record')
except Exception:
    raise SystemExit('could not verify the record through the diagnosis database configuration')
"""
    smoke.run('diagnosis-record-' + ('write' if write else 'read'),
              ['docker', 'exec', '-i', smoke.values['AGENTLENS_CONTAINER'], 'python', '-c', probe],
              stdin=json.dumps({'id': smoke.values['NAMESPACE'], 'write': write}))


def seekdb_release(kit, version):
    manifest = json.loads((kit / 'release-manifest.json').read_text())
    if (manifest['source_repository'], manifest['channel'], manifest['release_tag'], manifest['product_version']) != (
            'antgroup/ai-vision', 'stable', 'v' + version, version):
        raise ValueError('expected public Stable v' + version)
    # The publisher writes each public variable as a single JSON string scalar.
    values = {}
    for line in (kit / 'release-seekdb.vars.yaml').read_text().splitlines():
        if line.strip() and not line.lstrip().startswith('#'):
            key, _, encoded = line.partition(':')
            values[key] = json.loads(encoded)
    if set(values) != {*IMAGE_VARS.values(), 'OB_BACKEND', 'OB_IMAGE', 'AIVISION_RELEASE_MANIFEST_BASE64'}:
        raise ValueError('unexpected seekdb release variables')
    if (set(values[k] for k in IMAGE_VARS.values()) != set(manifest['images'].values())
            or values['OB_BACKEND'] != 'seekdb' or values['OB_IMAGE'] != manifest['databases']['seekdb']
            or json.loads(base64.b64decode(values['AIVISION_RELEASE_MANIFEST_BASE64'], validate=True)) != manifest):
        raise ValueError('seekdb release variables differ from the public manifest')
    return values


def run(baseline_dir, target_dir, runtime, summary, guide_dir=None):
    before = seekdb_release(baseline_dir, '0.6.0')
    after = seekdb_release(target_dir, '0.6.1')
    if before['OB_IMAGE'] != after['OB_IMAGE']:
        raise ValueError('this saved-state scenario requires the original seekdb image')
    upgrade_vars = target_dir / 'upgrade.vars.yaml'
    # A public kit for a saved-state upgrade must contain only the target
    # service pins and release identity. Never accept a host/volume override.
    expected = {key: after[key] for key in (*IMAGE_VARS.values(), 'AIVISION_RELEASE_MANIFEST_BASE64')}
    lines = upgrade_vars.read_text().splitlines()
    if sorted(lines) != sorted(f'{key}: {value}' for key, value in expected.items()):
        raise ValueError('expected saved-state upgrade.vars.yaml with only the target release pins and identity')

    namespace = 'aiv-release-upgrade-' + uuid.uuid4().hex[:12]
    database, volumes = database_config('seekdb', namespace)
    values = deployment_values(namespace, 'seekdb', database)
    values.update(before)
    logs = runtime / 'logs'
    logs.mkdir()
    smoke = Smoke(logs, runtime, values)
    summary.update(namespace=namespace, backend='seekdb')
    baseline, target = str(baseline_dir / 'aiv'), str(target_dir / 'aiv')
    original = ['--namespace', namespace, '--workdir', str(runtime / 'work')]
    if guide_dir:
        # Exercise an original blueprint whose metastore is not a saved CLI override.
        blueprint = runtime / 'original.yaml'
        smoke.run('export-original-blueprint', [baseline, 'gen', '-o', str(blueprint)])
        source = blueprint.read_text()
        default_path = '${STATE_DIR}/signoz-metastore'
        if source.count(default_path) != 1:
            raise ValueError('published blueprint has an unexpected metastore default')
        source = source.replace(default_path, '${STATE_DIR}/retained-metastore')
        blueprint.write_text(source)
        original.extend(['--file', str(blueprint)])
    upgrade = ['--target', 'docker', *original, '--vars-file', str(upgrade_vars)]
    server = smoke.run('docker-platform', ['docker', 'version', '--format', '{{.Server.Os}}/{{.Server.Arch}}'])
    summary['docker_platform'] = server.stdout.strip()
    if summary['docker_platform'] != CANDIDATE_PLATFORM:
        raise ValueError('expected native linux/amd64 Docker')
    for cli, version in [(baseline, '0.6.0'), (target, '0.6.1')]:
        if smoke.run('cli-' + version, [cli, '--version']).stdout.strip() != 'aiv ' + version:
            raise ValueError('unexpected CLI version in staged release')

    names = [values[key] for key in CONTAINER_VARS] + [values['OB_CONTAINER'] + '-initialize']
    networks = [values['DOCKER_NETWORK'], values['OB_CONTAINER'] + '-initialize-net']
    for kind, resources in [('container', names), ('volume', volumes), ('network', networks)]:
        for name in resources:
            result = smoke.run('check-absent-' + name, ['docker', kind, 'inspect', name], check=False)
            if result.returncode == 0 or not re.search(r'no such|not found', result.stdout, re.I):
                raise RuntimeError('cannot establish absence of ' + kind + ' ' + name)

    original_env = {'AIV_VAR_' + key: value for key, value in values.items()}
    try:
        smoke.run('create-network', ['docker', 'network', 'create', '--label',
                  'aivision.deploy-smoke=' + namespace, values['DOCKER_NETWORK']])
        for path in ('logs/be-runtime', 'logs/agentlens', 'state/retained-metastore' if guide_dir else 'state/signoz-metastore'):
            (runtime / 'work' / namespace / path).mkdir(parents=True)
        # First install uses environment and a flag with no private variables file.
        smoke.env.update(original_env)
        smoke.run('cast-baseline', [baseline, 'cast', *original, '--var', 'OB_BACKEND=seekdb'], timeout=1200)
        for key in original_env:
            del smoke.env[key]
        summary['initial_health'] = smoke.healthy([baseline, 'status', *original], 'initial-status')
        summary['initial_images'] = smoke.images('initial-images', require_pinned=True)
        trace = TraceCanary(smoke, namespace)
        trace.ingest()
        user = trace.management('/api/v1/auth/me')['user']['user_uuid']
        summary['initial_trace'] = trace.read()
        summary['initial_version'] = trace.version()
        summary['initial_identity'] = smoke.database_identity('initial')

        if guide_dir:
            diagnosis_record(smoke, write=True)
            smoke.env['AIV_RELEASE_DIR'] = str(target_dir)
            inputs = f"{runtime / 'work'}\n{namespace}\n{blueprint}\n{namespace}\n"
            # Keep the namespace confirmation empty in the negative check: a
            # regression must never change storage, even inside this fixture.
            old_mount = 'source=${SIGNOZ_METASTORE_DIR},target=/var/lib/signoz'
            old_telemetry = 'SIGNOZ_TELEMETRYSTORE_OCEANBASE_DSN: ${OCEANBASE_DSN}'
            old_network = 'containerName: ${BE_CONTAINER}\n    network: ${DOCKER_NETWORK}'
            old_port = '${BIND_ADDR}:${FE_PORT}:${FE_PORT}'
            other_port = '15174' if str(values['FE_PORT']) != '15174' else '15175'
            old_diagnosis = ('AGENTLENS_OB_URL: mysql+pymysql://${OB_USER_URL}:${OB_TENANT_PASSWORD}'
                             '@${OB_HOST}:${OB_HOST_PORT}/agentlens?charset=utf8mb4')
            other = runtime / 'different-metastore'
            other.mkdir()
            backend_identity = ['docker', 'container', 'inspect', '--format',
                                '{{.Id}} {{.State.Running}} {{.State.StartedAt}}', values['BE_CONTAINER']]
            original_backend = smoke.run('backend-before-preflight', backend_identity).stdout.strip()
            cases = [
                ('changed_metastore', old_mount, f'source={other},target=/var/lib/signoz',
                 'target metastore bind differs from the running container'),
                ('readonly_metastore', old_mount, old_mount + ',readonly',
                 'target data-backend mount must be writable at /var/lib/signoz'),
                ('changed_telemetry_connection', old_telemetry,
                 'SIGNOZ_TELEMETRYSTORE_OCEANBASE_DSN: ${OB_USER}:${OB_TENANT_PASSWORD}'
                 '@tcp(other.invalid:${OB_HOST_PORT})/signoz?charset=utf8mb4',
                 'target SigNoz telemetry-store connection differs from the running one'),
                ('changed_application_connection', 'DB_HOST: ${OB_HOST}', 'DB_HOST: other.invalid',
                 'target application database connection differs from the running one (DB_HOST)'),
                ('changed_backend_network', old_network, old_network.replace('${DOCKER_NETWORK}', 'bridge'),
                 'target backend network differs from the running container'),
                ('changed_backend_container_name', 'containerName: ${BE_CONTAINER}',
                 'containerName: ' + namespace + '-renamed-backend',
                 'target backend container name differs from the running container'),
                ('changed_frontend_binding', old_port, '${BIND_ADDR}:' + other_port + ':${FE_PORT}',
                 'target frontend published ports differ from the running container'),
                ('changed_diagnosis_schema', old_diagnosis, old_diagnosis.replace('/agentlens?', '/other?'),
                 'target diagnosis database connection differs from the running one'),
            ]
            try:
                for case, original_setting, changed_setting, reason in cases:
                    if source.count(original_setting) != 1:
                        raise ValueError(f'published blueprint has unexpected settings for {case}')
                    blueprint.write_text(source.replace(original_setting, changed_setting))
                    probe = smoke.run('version-page-reject-' + case, ['bash', str(guide_dir / 'cast.sh')],
                                      stdin=f"{runtime / 'work'}\n{namespace}\n{blueprint}\n\n", check=False)
                    if probe.returncode == 0 or 'Upgrade stopped: ' + reason not in probe.stdout:
                        raise AssertionError(f'guide did not reject {case} before namespace confirmation')
                    summary[case + '_rejected'] = True
                current_backend = smoke.run('backend-after-preflight', backend_identity).stdout.strip()
                if ' true ' not in current_backend or current_backend != original_backend:
                    raise AssertionError('a rejected upgrade replaced or restarted the running backend')
                summary['backend_unchanged_after_rejected_upgrades'] = True
            finally:
                blueprint.write_text(source)
            # Edit the original file at the operator confirmation prompt. An
            # upgrade that reopens it after preflight cannot parse the new YAML.
            change_at_confirmation = """
original_fixture_blueprint=$2
read() {
    if [[ "${!#}" == AIV_CONFIRM_EXISTING_NAMESPACE ]]; then
        printf 'incomplete: [' > "$original_fixture_blueprint"
    fi
    builtin read "$@"
}
source "$1"
"""
            try:
                smoke.run('version-page-cast', ['bash', '-c', change_at_confirmation, 'fixture',
                          str(guide_dir / 'cast.sh'), str(blueprint)], stdin=inputs, timeout=1200)
                if blueprint.read_text() != 'incomplete: [':
                    raise AssertionError('the original blueprint was not changed at confirmation')
                summary['verified_blueprint_retained_at_confirmation'] = True
            finally:
                blueprint.write_text(source)
        else:
            smoke.run('target-status', [target, 'status', *upgrade])
            smoke.run('target-gauge', [target, 'gauge', *upgrade], timeout=300)
            smoke.run('cast-target', [target, 'cast', *upgrade], timeout=1200)
        values.update(after)
        summary['target_health'] = smoke.healthy([target, 'status', '--target', 'docker', *original], 'upgraded-status')
        summary['target_images'] = smoke.images('target-images', require_pinned=True)
        if summary['target_images']['platforms']['database'] != summary['initial_images']['platforms']['database']:
            raise AssertionError('the running database image ID or platform changed across the upgrade')
        summary['target_version'] = trace.version()
        if guide_dir:
            diagnosis_record(smoke)
            summary['diagnosis_record_retained'] = True
            result = smoke.run('version-page-verify', ['bash', str(guide_dir / 'verify.sh')], stdin=trace.origin + '\n')
            summary['version_page_verification'] = result.stdout.strip().splitlines()
        summary['target_identity'] = smoke.database_identity('target')
        summary['retained_trace'] = trace.read()
        if summary['initial_identity'] != summary['target_identity'] or summary['initial_trace'] != summary['retained_trace']:
            raise AssertionError('organization, database volume, or saved trace changed across the upgrade')
        if not user or trace.management('/api/v1/auth/me')['user']['user_uuid'] != user:
            raise AssertionError('the original authenticated account was lost across the upgrade')
        summary['original_user_session_retained'] = True
        # The second trace must use the old Agent token and Space key.
        new_trace = TraceCanary(smoke, namespace + '-after')
        new_trace.ingest_token, new_trace.basic = trace.ingest_token, trace.basic
        new_trace.write_trace()
        summary['new_trace'] = new_trace.read()
    except Exception as error:
        # Only report sanitized messages from this fixture's failing command.
        failure = smoke.sanitize(error)
        failed_log = re.search(r'; see ([\w.-]+\.log)$', failure)
        if failed_log:
            summary['failed_command_tail'] = (logs / failed_log[1]).read_text().splitlines()[-12:]
        raise RuntimeError(failure) from error
    finally:
        # Even a partial first cast may lack persisted overrides.
        smoke.env.update(original_env)
        summary['cleanup_errors'] = smoke.cleanup(
            [baseline, 'destroy', *original, '--purge', '-y'], names, volumes, networks)
    if summary['cleanup_errors']:
        raise RuntimeError('fixture cleanup did not complete')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--baseline-dir', type=Path, required=True)
    parser.add_argument('--target-dir', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--guide-dir', type=Path, help='directory with the version page’s generated cast.sh and verify.sh')
    args = parser.parse_args()
    handle_termination()
    args.out.mkdir(parents=True, exist_ok=True)
    summary = {'status': 'failed'}
    runtime = Path(tempfile.mkdtemp(prefix='aiv-release-upgrade-'))
    try:
        run(args.baseline_dir.resolve(), args.target_dir.resolve(), runtime, summary, args.guide_dir.resolve() if args.guide_dir else None)
        summary['status'] = 'passed'
    except Exception as error:
        summary['error'] = str(error)
    finally:
        try:
            shutil.rmtree(runtime)
        except OSError as error:
            summary.update(status='failed', cleanup_error=str(error))
        evidence = json.dumps(summary, indent=2)
        (args.out / 'summary.json').write_text(evidence + '\n')
        print(evidence)
    return 0 if summary['status'] == 'passed' else 1


if __name__ == '__main__':
    raise SystemExit(main())
