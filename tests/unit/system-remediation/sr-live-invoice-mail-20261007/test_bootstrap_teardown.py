"""The hosted workflow gives preparation and cleanup what they need, always."""
import re
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[4]
WORKFLOWS = REPO / '.github/workflows'
FLOW = REPO / 'tests/e2e/system-remediation/sr-live-invoice-mail-20261007'
TEXT = (WORKFLOWS / 'live-invoice-mail-acceptance.yml').read_text()
MAIL_TEXT = (WORKFLOWS / 'live-mail-acceptance.yml').read_text()

# Everything a person still has to provide; all other values are prepared.
OWN_VARIABLES = {'DRTS_LIVE_INVOICE_MAIL_TEST_AUTHORIZED', 'DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_ID',
                 'DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_ACTOR_ID'}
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


def group(text):
    return re.search(r'(?m)^concurrency:\n  group: (\S+)\n  cancel-in-progress: (\S+)$', without_comments(text)).groups()


class WorkflowContractTest(unittest.TestCase):
    def test_never_runs_beside_the_mail_acceptance(self):
        """Both use the one mailbox and the one +approve account."""
        self.assertEqual(group(TEXT), group(MAIL_TEXT))
        self.assertEqual(group(TEXT)[1], 'false')
        self.assertNotIn('${{', group(TEXT)[0])

    def test_needs_only_its_authorization_and_the_second_tenant(self):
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
            'ROLE_SESSION_TOKEN', 'READ_ONLY_TOKEN', 'SECOND_TENANT_TOKEN', 'AUTHORIZED_RECIPIENT', 'INVOICE_ID',
            'SECOND_TENANT_INVOICE_ID', 'EFFECTIVE_ALLOWLIST')}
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
                     'INVOICE_MAIL_ALLOWED_TARGETS', 'INVOICE_MAIL_TEST_TENANT_ID', 'INVOICE_MAIL_TENANT_ACTOR_ID'):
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

    def test_a_hanging_step_leaves_time_for_the_cleanup(self):
        limits = [limit(step(name)) for name in ('sessions', 'runner', 'teardown')]
        job = limit(parts()[0])
        self.assertGreaterEqual(job - sum(limits), 20)
        # The browser test must reach its own limit first and write evidence.
        config = (REPO / 'playwright.live-invoice-mail.config.ts').read_text()
        test_minutes = int(re.search(r'timeout: (\d+)_000', config)[1]) / 60
        self.assertGreater(limits[1], test_minutes)

    def test_nothing_slow_runs_while_the_sessions_are_open(self):
        names = [re.match(r'(?:name|uses): ([^\n]+)', item)[1] for item in parts()[1]]
        self.assertLess(names.index('Install Playwright browsers'), position('session_guard'))
        self.assertEqual([position('session_guard') + 1, position('sessions') + 1],
                         [position('sessions'), position('runner')])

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

    def test_only_the_five_evidence_files_are_uploaded(self):
        upload = parts()[1][-1]
        self.assertIn('actions/upload-artifact@v4', upload)
        paths = re.search(r'path: \|\n((?: {12}\S+\n)+)', upload)[1].split()
        folder = '.artifacts/live-invoice-mail-acceptance/'
        self.assertEqual(paths, [folder + name for name in (
            'evidence-mail.json', 'evidence-provider.json', 'evidence-bootstrap.json', 'evidence-teardown.json',
            'run-status.json')])
        self.assertNotIn('RUNNER_TEMP', upload)


if __name__ == '__main__':
    unittest.main()
