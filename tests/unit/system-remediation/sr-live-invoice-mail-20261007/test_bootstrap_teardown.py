"""The hosted workflow gives preparation and cleanup what they need, always."""
import json
import os
import re
import subprocess
import tempfile
import textwrap
import time
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[4]
WORKFLOWS = REPO / '.github/workflows'
FLOW = REPO / 'tests/e2e/system-remediation/sr-live-invoice-mail-20261007'
TEXT = (WORKFLOWS / 'live-invoice-mail-acceptance.yml').read_text()
MAIL_TEXT = (WORKFLOWS / 'live-mail-acceptance.yml').read_text()

SECOND_TENANT_TOOL = 'tests/e2e/shared-dev-second-tenant/second-tenant-session.ts'
# The mailbox alias and the dedicated tenant of the cross-tenant check.
SECOND_TENANT_GROUP = 'shared-dev-password-journey'
ENTRY_WORKFLOW = 'live-entry-map-acceptance.yml'
# Every status of an unfinished run, in the order a run passes through them.
UNFINISHED = ['requested', 'waiting', 'pending', 'queued', 'in_progress']

# Everything a person still has to provide; all other values are prepared.
OWN_VARIABLES = {'DRTS_LIVE_INVOICE_MAIL_TEST_AUTHORIZED'}
SHARED_VARIABLES = {'DRTS_LIVE_MAIL_API_ORIGIN', 'DRTS_LIVE_MAIL_ALLOWED_TARGETS', 'DRTS_LIVE_MAIL_TEST_TENANT_ID',
                    'DRTS_LIVE_MAIL_TENANT_ACTOR_ID', 'DEV_TENANT_CONSOLE_ORIGIN', 'DEV_GCP_PROJECT_ID',
                    'DEV_GCP_REGION'}


def without_comments(text):
    return re.sub(r'(?m)^\s*#.*\n', '', text)


def parts(text=TEXT):
    head, steps = without_comments(text).split('\n    steps:\n', 1)
    return head, re.split(r'(?m)^      - ', steps)[1:]


def step(identifier):
    found = [item for item in parts()[1] if re.search(rf'(?m)^        id: {identifier}$', item)]
    if len(found) != 1:
        raise AssertionError(f'{identifier}: {len(found)} steps')
    return found[0]


def position(identifier):
    return parts()[1].index(step(identifier))


def limit(text):
    return int(re.search(r'(?m)^ +timeout-minutes: (\d+)$', text)[1])


def groups(text):
    """Every concurrency group of a workflow, at both levels, with its rule."""
    found = re.findall(r'(?m)^( *)concurrency:\n\1  group: (.+)\n\1  cancel-in-progress: (\S+)$', without_comments(text))
    if len(found) != len(re.findall(r'(?m)^ *concurrency:', without_comments(text))):
        raise AssertionError('unreadable concurrency')
    return [(name, cancel) for _, name, cancel in found]


def entry_guard(answers):
    """Runs the step as written, with a gh that has these answers by status."""
    script = textwrap.dedent(step('entry_guard').split('        run: |\n')[1])
    with tempfile.TemporaryDirectory() as folder:
        root = Path(folder)
        for status, answer in answers.items():
            (root / f'{status}.json').write_text(answer if isinstance(answer, str) else json.dumps(answer))
        (root / 'gh').write_text(textwrap.dedent('''\
            #!/bin/bash
            [[ $# == 4 && $1 == api && $3 == --jq ]] || exit 64
            echo "$2" >> "${0%/*}/calls"
            status="${2##*[?&]status=}"
            answer="${0%/*}/${status%%&*}.json"
            if [[ ! -f $answer ]]; then
              echo '{"message": "Bad credentials ghs_fake"}'
              echo "gh: Bad credentials ghs_fake (HTTP 401)" >&2
              exit 1
            fi
            jq -r "$4" "$answer"
            '''))
        (root / 'gh').chmod(0o755)
        result = subprocess.run(['bash', '-e', '-c', script], capture_output=True, text=True, env={
            'PATH': f'{folder}:{os.environ["PATH"]}', 'GH_TOKEN': 'ghs_fake', 'GITHUB_REPOSITORY': 'owner/repo'})
        calls = (root / 'calls').read_text().splitlines()
    return result.returncode, result.stdout + result.stderr, calls


def names():
    return [re.match(r'(?:name|uses): ([^\n]+)', item)[1] for item in parts()[1]]


class WorkflowContractTest(unittest.TestCase):
    def test_never_runs_beside_another_user_of_its_accounts(self):
        """The mail acceptance: the +approve account. The two others: the
        +pwd-tenant alias, and with it the second tenant's one account."""
        self.assertEqual(groups(TEXT), [('live-mail-authorized-aliases', 'false'), (SECOND_TENANT_GROUP, 'false')])
        self.assertEqual(groups(MAIL_TEXT), [('live-mail-authorized-aliases', 'false')])
        journey = groups((WORKFLOWS / 'shared-dev-password-journey.yml').read_text())
        self.assertEqual(journey, [(SECOND_TENANT_GROUP, 'false')])
        documents = groups((WORKFLOWS / 'live-document-acceptance.yml').read_text())
        self.assertEqual([cancel for _, cancel in documents], ['false'])
        # Its live mode is the one with a target origin; other modes sign in nowhere.
        self.assertRegex(documents[0][0], r"^\$\{\{ github\.event\.inputs\.live_target_origin != '' && '"
                         + SECOND_TENANT_GROUP + "' \\|\\| ")

    def test_nobody_else_holds_both_groups_or_borrows_the_second_tenant_outside_them(self):
        """Two workflows that take both groups in turn could wait for each other."""
        for path in sorted(WORKFLOWS.glob('*.yml')):
            if path.name == 'live-invoice-mail-acceptance.yml':
                continue
            text = without_comments(path.read_text())
            with self.subTest(workflow=path.name):
                self.assertFalse('live-mail-authorized-aliases' in text and SECOND_TENANT_GROUP in text)
                if SECOND_TENANT_TOOL in text:
                    self.assertIn(SECOND_TENANT_GROUP, text)

    def test_does_not_start_beside_the_entry_check(self):
        """It signs in as the same administrator. Both groups are taken, so each
        of the two workflows refuses to start while the other is unfinished."""
        idle = dict.fromkeys(UNFINISHED, {'total_count': 0, 'workflow_runs': []})
        busy = {'total_count': 1, 'workflow_runs': [{'id': 1}]}
        with self.subTest('no run'):
            code, output, calls = entry_guard(idle)
            self.assertEqual((code, output), (0, 'No entry check is queued or running.\n'))
            # In this order a run that moves on between two questions is found.
            self.assertEqual(calls, [f'repos/owner/repo/actions/workflows/{ENTRY_WORKFLOW}/runs?status={status}&per_page=1'
                                     for status in UNFINISHED])
        for status in UNFINISHED:
            with self.subTest(unfinished=status):
                code, output, _ = entry_guard({**idle, status: busy})
                self.assertEqual(code, 1)
                self.assertIn(f'has a run with status {status};', output)
            with self.subTest(query_failed=status):
                code, output, _ = entry_guard({name: answer for name, answer in idle.items() if name != status})
                self.assertEqual((code, output), (1, 'Cannot verify that no entry check is queued or running; refused.\n'))
        for answer in ('', 'not json', '{}', '[]', 'null', '{"workflow_runs": null}', '{"workflow_runs": {}}',
                       '{"workflow_runs": 0}', '{"total_count": 0}'):
            with self.subTest(unreadable=answer):
                code, output, _ = entry_guard({**idle, 'in_progress': answer})
                self.assertEqual((code, output), (1, 'Cannot verify that no entry check is queued or running; refused.\n'))

    def test_the_entry_check_is_looked_for_before_any_login_and_looks_back(self):
        guard = step('entry_guard')
        self.assertIn('          GH_TOKEN: ${{ github.token }}\n', guard)
        self.assertIn('actions: read', parts()[0])
        self.assertIn('timeout 30 gh api ', guard)
        self.assertNotRegex(guard, r'(?i)cancel|--method|-X |        if:')
        # Before the installation: a refused run then skips the cleanups too,
        # which would sign in as well.
        self.assertLess(position('entry_guard'), position('install'))
        self.assertLess(position('install'), position('auth'))
        self.assertIn('vars.DRTS_LIVE_MAIL_TENANT_ACTOR_ID', (WORKFLOWS / ENTRY_WORKFLOW).read_text())
        # One look is enough only as long as the entry check looks for this one.
        entry = (REPO / 'tests/e2e/system-remediation/sr-live-entry-001/entry-session.ts').read_text()
        listed = re.search(r'export const CONFLICTING_WORKFLOWS = \[([^\]]+)\]', entry)[1]
        self.assertIn('"live-invoice-mail-acceptance.yml"', listed)
        statuses = re.search(r'export const ACTIVE_WORKFLOW_RUN_STATUSES = \[([^\]]+)\]', entry)[1]
        self.assertEqual(set(re.findall(r'"(\w+)"', statuses)), set(UNFINISHED))

    def test_needs_only_its_authorization_from_a_person(self):
        self.assertEqual(set(re.findall(r'vars\.(\w+)', TEXT)), OWN_VARIABLES | SHARED_VARIABLES)
        for name in SHARED_VARIABLES - {'DEV_TENANT_CONSOLE_ORIGIN'}:
            self.assertIn(f'{name}: ${{{{ vars.{name} }}}}', MAIL_TEXT)
        self.assertEqual(re.findall(r'(?m)^      (\w+):$', TEXT.split('    inputs:\n')[1].split('\npermissions')[0]),
                         ['candidate_sha'])

    def test_mail_authorization_does_not_reach_invoice_mail(self):
        self.assertNotIn('DRTS_LIVE_MAIL_TEST_AUTHORIZED', without_comments(TEXT))
        self.assertIn('DRTS_LIVE_INVOICE_MAIL_TEST_AUTHORIZED: ${{ vars.DRTS_LIVE_INVOICE_MAIL_TEST_AUTHORIZED }}', TEXT)

    def test_every_setting_the_code_reads_is_provided(self):
        code = ''.join(path.read_text() for path in FLOW.iterdir() if path.suffix in ('.ts', '.py'))
        used = set(re.findall(r'\b(?:DRTS_LIVE_INVOICE_MAIL|DEV)_[A-Z_]+[A-Z]\b', code))
        # Exported by an earlier step of the same run.
        prepared = {f'DRTS_LIVE_INVOICE_MAIL_{name}' for name in (
            'ROLE_SESSION_TOKEN', 'READ_ONLY_TOKEN', 'AUTHORIZED_RECIPIENT', 'INVOICE_ID', 'EFFECTIVE_ALLOWLIST')}
        given = set(re.findall(r'(?m)^ +(\w+): ', without_comments(TEXT)))
        self.assertEqual(used - prepared - given, set())
        self.assertEqual({name for name in given if name.startswith('DRTS_LIVE_INVOICE_MAIL')} - used, set())
        for name in prepared - {'DRTS_LIVE_INVOICE_MAIL_EFFECTIVE_ALLOWLIST'}:
            self.assertNotIn(name, TEXT)

    def test_nothing_of_the_old_manual_setup_is_left(self):
        code = TEXT + ''.join(path.read_text() for path in FLOW.iterdir() if path.suffix in ('.ts', '.py'))
        for name in ('+invoice', 'NON_ALLOWLISTED_TENANT', 'NON_ALLOWLISTED_INVOICE', 'NON_ALLOWLISTED_ACTOR',
                     'NON_ALLOWLISTED_TOKEN', 'READ_ONLY_TENANT', 'READ_ONLY_INVOICE', 'READ_ONLY_ACTOR',
                     'READ_ONLY_RECIPIENT', 'TEST_INVOICE_ID', 'INVOICE_MAIL_PORTAL_ORIGIN', 'INVOICE_MAIL_API_ORIGIN',
                     'INVOICE_MAIL_ALLOWED_TARGETS', 'INVOICE_MAIL_TEST_TENANT_ID', 'INVOICE_MAIL_TENANT_ACTOR_ID',
                     'INVOICE_MAIL_SECOND_TENANT', 'second_tenant_invoice"', 'missing_inputs', 'missingInputs'):
            with self.subTest(name=name):
                self.assertNotIn(name, code)

    def test_never_changes_the_allowlist_or_names_the_invite_account(self):
        code = without_comments(TEXT)
        self.assertNotIn('+invite', code)
        self.assertEqual(set(re.findall(r'gcloud (secrets versions \w+)', code)), {'secrets versions access'})
        for name in ('session-bootstrap.ts', 'session-teardown.ts', 'live-invoice-mail.spec.ts', 'mailbox_observer.py'):
            self.assertNotIn('"invite"', (FLOW / name).read_text())

    def test_cleanup_always_runs_after_the_changes_with_its_own_credentials(self):
        cleanup = step('teardown')
        self.assertIn("        if: always() && steps.install.outcome == 'success'\n", cleanup)
        self.assertIn('session-teardown.ts', cleanup)
        self.assertNotIn('continue-on-error', TEXT)
        for name in ('DRTS_LIVE_INVOICE_MAIL_WIF_SERVICE_ACCOUNT', 'DRTS_LIVE_INVOICE_MAIL_WIF_FEDERATED_TOKEN'):
            line = re.search(rf'(?m)^          {name}: .+$', step('sessions'))[0]
            self.assertIn(line, cleanup)
            self.assertNotIn(name, step('runner'))
        self.assertLess(position('sessions'), position('runner'))
        self.assertLess(position('runner'), position('teardown'))

    def test_the_second_login_is_closed_whatever_happens(self):
        cleanup = step('cross_tenant_cleanup')
        self.assertIn("        if: always() && steps.install.outcome == 'success'\n", cleanup)
        self.assertIn(f'        run: node --import tsx {SECOND_TENANT_TOOL} cleanup\n', cleanup)
        # The primary tenant is restored first: its cleanup never waits for this.
        self.assertEqual([position('teardown') + 1, position('cross_tenant') + 1],
                         [position('cross_tenant'), position('cross_tenant_cleanup')])
        # Without a condition of its own it is skipped after a failure, so that
        # a cancelled run has cleanups left to do and nothing else.
        self.assertNotIn('        if:', step('cross_tenant'))

    def test_the_second_login_comes_from_the_shared_command_only(self):
        """Its tokens go nowhere else; spec-guards.test.ts compares the audiences."""
        check, cleanup = step('cross_tenant'), step('cross_tenant_cleanup')
        self.assertIn(f'          node --import tsx {SECOND_TENANT_TOOL} run -- \\\n            pnpm exec playwright test ',
                      check)
        for name in ('api', 'admin'):
            minted = step(f'id_token_second_tenant_{name}')
            for line in ('uses: google-github-actions/auth@v2', 'token_format: id_token',
                         'id_token_include_email: true',
                         'create_credentials_file: false', 'export_environment_variables: false'):
                self.assertIn(line + '\n', minted)
            given = (f'          SECOND_TENANT_{name.upper()}_ID_TOKEN: '
                     f'${{{{ steps.id_token_second_tenant_{name}.outputs.id_token }}}}\n')
            self.assertEqual([text.count(given) for text in (check, cleanup, TEXT)], [1, 1, 2])
            # Before the first change, so the cleanup has it in every case.
            self.assertLess(position('auth'), position(f'id_token_second_tenant_{name}'))
            self.assertLess(position(f'id_token_second_tenant_{name}'), position('session_guard'))
        for text in (check, cleanup):
            self.assertIn('          EXPECTED_RUNTIME_SHA: ${{ inputs.candidate_sha }}\n', text)
            self.assertNotIn('GITHUB_ENV', text)
        self.assertEqual(TEXT.count('outputs.id_token'), 4)
        # The login itself exists inside that command only.
        self.assertNotIn('LIVE_SESSION_COOKIE', TEXT)

    def test_every_limit_fits_into_the_hour_of_the_google_tokens(self):
        """Preparation has no step limits; session_guard ends a slow one before
        anything shared is changed. Every step after it has its own limit."""
        items = parts()[1]
        later = items[position('session_guard') + 1:]
        self.assertEqual(len(later), 7)
        guard = re.search(r'PREPARATION_STARTED_AT > (\d+) \)\)', step('session_guard'))
        preparation = int(guard[1]) / 60
        self.assertIn('PREPARATION_STARTED_AT=$(date +%s)', items[0])
        job = limit(parts()[0])
        self.assertLess(preparation + sum(map(limit, later)), job)
        self.assertLess(job, 60)

    def test_each_test_ends_before_its_step_and_writes_evidence(self):
        def playwright_minutes(name):
            return int(re.search(r'--timeout (\d+)000 ', step(name))[1]) / 60
        self.assertGreater(limit(step('runner')), playwright_minutes('runner'))
        command = int(re.search(r'SECOND_TENANT_TIME_LIMIT_SECONDS: "(\d+)"', step('cross_tenant'))[1]) / 60
        self.assertGreater(command, playwright_minutes('cross_tenant'))
        # Invitation, mail, password and login take up to about 7 minutes.
        self.assertGreater(limit(step('cross_tenant')), 7 + command + 1)

    def test_preparation_that_took_too_long_stops_before_the_sessions(self):
        script = textwrap.dedent(step('session_guard').split('        run: |\n')[1])
        with tempfile.TemporaryDirectory() as folder:
            guard = Path(folder) / 'python3'
            for guard_code, age, expected in ((0, 0, 0), (0, 590, 0), (0, 620, 1), (3, 0, 3)):
                guard.write_text(f'#!/bin/sh\nexit {guard_code}\n')
                guard.chmod(0o755)
                with self.subTest(guard=guard_code, age=age):
                    result = subprocess.run(['bash', '-e', '-c', script], capture_output=True, text=True, env={
                        'PATH': f'{folder}:{os.environ["PATH"]}', 'PREPARATION_STARTED_AT': str(int(time.time()) - age)})
                    self.assertEqual(result.returncode, expected)

    def test_nothing_slow_runs_while_the_sessions_are_open(self):
        self.assertLess(names().index('Install Playwright browsers'), position('session_guard'))
        self.assertEqual([position('session_guard') + 1, position('sessions') + 1, position('runner') + 1],
                         [position('sessions'), position('runner'), position('teardown')])

    def test_the_gate_judges_every_step_and_runs_last(self):
        items = parts()[1]
        gate = next(index for index, item in enumerate(items) if 'gate-evidence.py' in item)
        self.assertIn('        if: always()\n', items[gate])
        outcomes = dict(re.findall(r'(\w+_OUTCOME): \$\{\{ steps\.(\w+)\.outcome \}\}', items[gate]))
        source = (FLOW / 'gate-evidence.py').read_text()
        self.assertEqual(set(outcomes), set(re.findall(r'"(\w+_OUTCOME)"', source)))
        for name, identifier in outcomes.items():
            self.assertEqual(name, identifier.upper() + '_OUTCOME')
            self.assertLess(position(identifier), gate)

    def test_only_the_eight_evidence_files_are_uploaded(self):
        upload = parts()[1][-1]
        self.assertIn('actions/upload-artifact@v4', upload)
        paths = re.search(r'path: \|\n((?: {12}\S+\n)+)', upload)[1].split()
        folder = '.artifacts/live-invoice-mail-acceptance/'
        self.assertEqual(paths, [folder + name for name in (
            'evidence-mail.json', 'evidence-provider.json', 'evidence-bootstrap.json', 'evidence-teardown.json',
            'evidence-cross-tenant.json', 'run-status.json')] + [
                f'.artifacts/shared-dev-second-tenant/{name}.json' for name in ('receipt', 'cleanup')])
        self.assertNotIn('RUNNER_TEMP', upload)


if __name__ == '__main__':
    unittest.main()
