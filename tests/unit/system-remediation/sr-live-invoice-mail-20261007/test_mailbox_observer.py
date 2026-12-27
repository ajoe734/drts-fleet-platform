"""The public Actions log must never receive a mailbox value or a signed link.

Every value here is synthetic. gcloud, IMAP and pnpm are local stand-ins.
"""
import importlib.util
import io
import json
import os
import re
import subprocess
import tempfile
import textwrap
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

REPO = Path(__file__).resolve().parents[4]
WORKFLOW = REPO / '.github/workflows/live-invoice-mail-acceptance.yml'
spec = importlib.util.spec_from_file_location(
    'invoice_mailbox_observer',
    REPO / 'tests/e2e/system-remediation/sr-live-invoice-mail-20261007/mailbox_observer.py')
observer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(observer)

SHA = 'a' * 40
DELIVERY_ID = '11111111-1111-1111-1111-111111111111'
SECRETS = {
    'drts-dev-smtp-username': 'fake%25box@drts-unit.com',
    'drts-dev-smtp-password': 'fake pw%0A&\\x/%y$z',
    'drts-dev-smtp-from-email': 'fake-sender@drts-unit.com',
}
ALIAS = 'fake%25box+approve@drts-unit.com'
PRIVATE = {*SECRETS.values(), ALIAS}

AUTH = 'name: Authenticate with existing dev WIF'
SETUP = 'uses: google-github-actions/setup-gcloud@v2'
MASK = 'name: Register mailbox secret masks before any test output'
SESSIONS = 'name: Prepare sessions, the invoice and the read-only account'
RUNNER = 'name: Run invoice mail, mailbox and browser observations'
CROSS_TENANT = 'name: Check from another tenant that the invoice is out of reach'


def fake_gcloud(args, **_):
    name = next(arg for arg in args if arg.startswith('--secret=')).removeprefix('--secret=')
    return Mock(stdout=SECRETS[name] + '\n')


def workflow_steps(text):
    return re.split(r'(?m)^      - ', text.split('\n    steps:\n', 1)[1])[1:]


def rebuild(steps):
    return 'jobs:\n    steps:\n' + ''.join('      - ' + step.rstrip('\n') + '\n' for step in steps)


def step_index(steps, marker):
    found = [index for index, step in enumerate(steps) if marker in step]
    return found[0] if len(found) == 1 else None


def step_script(step):
    block = re.search(r'(?m)^        run: (?:\|\n((?:          .*\n|\n)+)|(.+))', step + '\n')
    return textwrap.dedent(block[1] or block[2])


def run_step(script, stub_name, stub, env=None):
    """Run a step as Actions does (bash -e), with one stand-in command."""
    with tempfile.TemporaryDirectory() as folder:
        command = Path(folder) / stub_name
        command.write_text('#!/bin/bash\n' + stub)
        command.chmod(0o755)
        return subprocess.run(['bash', '-e', '-c', script], capture_output=True, text=True, timeout=30,
                              env={'PATH': folder + os.pathsep + os.environ['PATH'], 'PROJECT': 'fake', **(env or {})})


def run_mask_step(script, secrets=SECRETS):
    cases = ''.join(f'*"--secret={name} "*) printf %s\\\\n "$V{index}";;\n' for index, name in enumerate(secrets))
    return run_step(script, 'gcloud', f'case "$* " in\n{cases}*) exit 1;;\nesac\n',
                    {f'V{index}': value for index, value in enumerate(secrets.values())})


def parse_actions_log(log):
    """Apply the runner's rule: only a line that starts with :: is a command."""
    masks, printed = set(), []
    for line in log.splitlines():
        command = re.fullmatch(r'\s*::add-mask::(.*)', line)
        if command:
            masks.add(command[1].replace('%0D', '\r').replace('%0A', '\n').replace('%25', '%'))
        else:
            printed.append(line)
    return masks, printed


def mask_problems(text):
    steps = workflow_steps(text)
    order = [step_index(steps, marker) for marker in (AUTH, SETUP, MASK, SESSIONS, RUNNER)]
    if None in order:
        return ['a required step is missing or duplicated']
    problems = [] if order == sorted(order) else ['the mask step runs at the wrong time']
    step = steps[order[2]]
    if re.search(r'(?m)^        (if|continue-on-error):', step):
        problems.append('the mask step can be skipped or can fail silently')
    result = run_mask_step(step_script(step))
    masks, _ = parse_actions_log(result.stdout + result.stderr)
    if result.returncode or masks != PRIVATE:
        problems.append('the registered masks are not exactly the mailbox values')
    return problems


class ObserverOutputTest(unittest.TestCase):
    def assert_silent(self, *streams):
        for text in streams:
            self.assertNotIn('::', text)
            for value in PRIVATE:
                self.assertNotIn(value, text)
                self.assertNotIn(value.replace('%', '%25'), text)

    def test_reading_a_secret_prints_nothing(self):
        for name, value in SECRETS.items():
            output, errors = io.StringIO(), io.StringIO()
            with self.subTest(name=name), patch.object(observer.mail.subprocess, 'run', fake_gcloud), \
                    redirect_stdout(output), redirect_stderr(errors):
                self.assertEqual(observer.mail.secret(name), value)
            self.assertEqual((output.getvalue(), errors.getvalue()), ('', ''))

    REQUEST = {'candidate_sha': SHA, 'api_origin': 'https://drts-dev-api-r6ykdme3wa-uc.a.run.app',
               'delivery_id': DELIVERY_ID, 'subject': 'DRTS monthly invoice', 'required_text': ['Your monthly invoice']}
    LINK = 'https://portal.drts-unit.com/invoices?invoiceId=inv-1'

    def run_cli(self, client, request=REQUEST, env=None):
        health = MagicMock(status=200, headers={'x-drts-candidate-sha': SHA})
        health.__enter__.return_value = health
        output, errors = io.StringIO(), io.StringIO()
        environment = {'GITHUB_ACTIONS': 'true', 'DEV_GCP_PROJECT_ID': observer.mail.PROJECT, **(env or {})}
        with patch.dict(observer.mail.os.environ, environment), \
                patch.object(observer.sys, 'stdin', io.StringIO(json.dumps(request))), \
                patch.object(observer.mail.subprocess, 'run', fake_gcloud), \
                patch.object(observer.mail.urllib.request, 'build_opener') as opener, \
                patch.object(observer.mail.imaplib, 'IMAP4_SSL', return_value=client) as connect, \
                patch.object(observer.mail.time, 'sleep'), \
                redirect_stdout(output), redirect_stderr(errors):
            opener.return_value.open.return_value = health
            code = observer.run_cli()
        self.assert_silent(output.getvalue(), errors.getvalue())
        self.connections = connect.call_count
        return code, json.loads(output.getvalue())

    def mailbox(self, recipient=ALIAS, links=(LINK,)):
        body = ''.join(link + '\r\n' for link in links)
        message = (f'From: {SECRETS["drts-dev-smtp-from-email"]}\r\nTo: {recipient}\r\n'
                   f'Message-ID: <{DELIVERY_ID}@notification.drts.invalid>\r\n'
                   'Subject: DRTS monthly invoice\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n'
                   f'Your monthly invoice\r\n{body}').encode()
        client = Mock()
        client.login.return_value = ('OK', [])
        client.list.return_value = ('OK', [b'(\\All) "/" "All"'])
        client.select.return_value = ('OK', [])
        client.response.return_value = ('UIDVALIDITY', [b'9'])
        client.uid.side_effect = lambda command, *_: (
            ('OK', [b'4']) if command.lower() == 'search' else ('OK', [(b'data', message)]))
        return client

    def test_successful_observation_prints_neither_values_nor_mask_commands(self):
        client = self.mailbox()
        code, evidence = self.run_cli(client)
        self.assertEqual((code, evidence['matched_content'], evidence['invoice_link']), (0, True, self.LINK))
        self.assertEqual((evidence['candidate_sha'], evidence['delivery_id']), (SHA, DELIVERY_ID))
        client.login.assert_called_once_with(SECRETS['drts-dev-smtp-username'], SECRETS['drts-dev-smtp-password'])

    def test_only_the_approve_address_receives_invoice_mail(self):
        for recipient in ('fake%25box+invite@drts-unit.com', 'fake%25box+invoice@drts-unit.com',
                          SECRETS['drts-dev-smtp-username']):
            with self.subTest(recipient=recipient):
                code, evidence = self.run_cli(self.mailbox(recipient))
                self.assertEqual((code, set(evidence)), (1, {'error'}))

    def test_missing_or_ambiguous_invoice_link_is_a_content_fault(self):
        for links in ((), (self.LINK, self.LINK + '2'), ('https://portal.drts-unit.com/bookings',)):
            with self.subTest(links=links):
                self.assertEqual(self.run_cli(self.mailbox(links=links)),
                                 (1, {'error': {'stage': 'content_mismatch'}}))

    def test_unexpected_request_never_reaches_the_mailbox(self):
        # An invoice mail can never be turned into accepting an invitation.
        changes = [{'acceptance': 'accepted'}, {'user_id': 'x'}, {'flow': 'invite'}, {'candidate_sha': 'x'},
                   {'delivery_id': '../1'}, {'api_origin': 'https://other.drts-unit.com'}, {'candidate_sha': 'b' * 40}]
        for change in changes:
            with self.subTest(change=change):
                self.assertEqual(self.run_cli(self.mailbox(), {**self.REQUEST, **change}),
                                 (1, {'error': {'stage': 'mailbox_preflight_failed'}}))
                self.assertEqual(self.connections, 0)
        for name in ('GITHUB_ACTIONS', 'DEV_GCP_PROJECT_ID'):
            with self.subTest(name=name):
                self.assertEqual(self.run_cli(self.mailbox(), env={name: 'other'})[0], 1)
                self.assertEqual(self.connections, 0)

    def test_failed_login_prints_only_the_fixed_stage(self):
        client = Mock()
        client.login.side_effect = RuntimeError('rejected ' + ' '.join(PRIVATE))
        self.assertEqual(self.run_cli(client), (1, {'error': {'stage': 'imap_login_failed'}}))


class WorkflowMaskTest(unittest.TestCase):
    def setUp(self):
        self.text = WORKFLOW.read_text()

    def move_mask_step(self, before):
        steps = workflow_steps(self.text)
        mask = steps.pop(step_index(steps, MASK))
        steps.insert(len(steps) if before is None else step_index(steps, before), mask)
        return rebuild(steps)

    def test_masks_are_registered_after_cloud_auth_and_before_sessions_and_playwright(self):
        self.assertEqual(mask_problems(self.text), [])

    def test_removed_or_misplaced_mask_step_is_detected(self):
        self.assertEqual(mask_problems(self.move_mask_step(SESSIONS)), [])
        for position in (AUTH, SETUP, RUNNER, None):
            with self.subTest(before=position):
                self.assertIn('the mask step runs at the wrong time', mask_problems(self.move_mask_step(position)))
        steps = workflow_steps(self.text)
        steps.pop(step_index(steps, MASK))
        self.assertEqual(mask_problems(rebuild(steps)), ['a required step is missing or duplicated'])

    def test_missing_value_alias_or_escape_is_detected(self):
        steps = workflow_steps(self.text)
        mask = steps[step_index(steps, MASK)]
        for old, new in ((' drts-dev-smtp-username', ''), (' drts-dev-smtp-password', ''),
                         (' drts-dev-smtp-from-email', ''), ('+approve@', '+invite@'),
                         ('${value//%/%25}', '${value}'), ('${alias//%/%25}', '${alias}')):
            self.assertIn(old, mask)
            with self.subTest(removed=old):
                self.assertIn('the registered masks are not exactly the mailbox values',
                              mask_problems(self.text.replace(mask, mask.replace(old, new, 1))))
        for line in ('        if: always()\n', '        continue-on-error: true\n'):
            with self.subTest(line=line):
                self.assertIn('the mask step can be skipped or can fail silently',
                              mask_problems(self.text.replace(MASK + '\n', MASK + '\n' + line)))

    def test_unreadable_empty_or_multiline_secret_stops_without_printing_it(self):
        steps = workflow_steps(self.text)
        script = step_script(steps[step_index(steps, MASK)])
        name = 'drts-dev-smtp-password'
        for value in ('', 'fake-first\nfake-second', 'fake-first\rfake-second', None):
            changed = {key: value if key == name else item for key, item in SECRETS.items()}
            if value is None:
                del changed[name]
            with self.subTest(value=value):
                result = run_mask_step(script, changed)
                self.assertNotEqual(result.returncode, 0)
                self.assertNotIn('fake-first', result.stdout + result.stderr)
                self.assertNotIn('fake-second', result.stdout + result.stderr)


class PlaywrightOutputTest(unittest.TestCase):
    """The API serves a signed download link without a login, so sig is a credential."""

    LEAKS = ('  - GET https://api.drts-unit.com/api/downloads/tenant-invoice/i?key_id=k&sig=FAKESIG01&sig_v=1',
             '\x1b[31m"/downloads/tenant-invoice/i?sig_v=1&sig=FAKESIG02"\x1b[39m',
             "waiting for locator('a[href=\"/downloads/tenant-invoice/i?sig=FAKESIG03&sig_v=1\"]')",
             '<a href="/downloads/tenant-invoice/i?sig_v=1&amp;sig=FAKESIG04">',
             'location: /login?next=%2Fdownloads%2Fi%3Fsig%3DFAKESIG05%26sig_v%3D1')

    PLAYWRIGHT = 'exec playwright test -c playwright.live-invoice-mail.config.ts '
    # step -> its command, and the arguments that command gets
    COMMANDS = {
        RUNNER: ('pnpm', PLAYWRIGHT + '--grep-invert @cross-tenant --timeout 600000 '
                         '--output .artifacts/live-invoice-mail-acceptance/playwright'),
        CROSS_TENANT: ('node', '--import tsx tests/e2e/shared-dev-second-tenant/second-tenant-session.ts run -- pnpm '
                               + PLAYWRIGHT + '--grep @cross-tenant --timeout 120000 '
                               '--output .artifacts/live-invoice-mail-acceptance/playwright-cross-tenant')}

    def run_step(self, step, code):
        steps = workflow_steps(WORKFLOW.read_text())
        lines = ''.join(f'printf "%s\\n" "$L{index}" >&{1 + index % 2}\n' for index in range(len(self.LEAKS)))
        return run_step(step_script(steps[step_index(steps, step)]), self.COMMANDS[step][0],
                        f'echo "args: $*"\n{lines}echo "::add-mask::FAKE-SESSION"\necho "1 failed"\nexit {code}\n',
                        {f'L{index}': line for index, line in enumerate(self.LEAKS)})

    def test_signature_is_removed_and_the_exit_code_is_kept(self):
        for step, (_, arguments) in self.COMMANDS.items():
            for code in (0, 1, 3):
                with self.subTest(step=step, code=code):
                    result = self.run_step(step, code)
                    log = result.stdout + result.stderr
                    self.assertEqual(result.returncode, code)
                    self.assertNotIn('FAKESIG', log)
                    self.assertEqual(log.count('REDACTED'), len(self.LEAKS))
                    self.assertIn(f'args: {arguments}\n', log)
                    self.assertIn('key_id=k&sig=REDACTED&sig_v=1', log)
                    self.assertIn('1 failed\n', log)
                    # A mask that the command registers still reaches Actions.
                    self.assertEqual(parse_actions_log(log)[0], {'FAKE-SESSION'})


if __name__ == '__main__':
    unittest.main()
