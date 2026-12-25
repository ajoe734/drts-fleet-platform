"""The gate must fail for every single wrong, missing or contradictory fact."""
import copy
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlencode

REPO = Path(__file__).resolve().parents[4]
ROOT = REPO / 'tests/e2e/system-remediation/sr-live-invoice-mail-20261007'


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


gate = load('gate-evidence')
metadata = load('provider-metadata')
SHA, OTHER_SHA = 'a' * 40, 'b' * 40
TENANT, ADMIN = '10000000-0000-0000-0000-000000000201', '10000000-0000-0000-0000-000000000901'
SECOND, SECOND_ADMIN = '20000000-0000-0000-0000-000000000777', '20000000-0000-0000-0000-000000000901'
INVOICE = 'invoice-30000000-0000-0000-0000-000000000001'
OLDER = 'invoice-30000000-0000-0000-0000-000000000002'
SECOND_INVOICE = 'invoice-40000000-0000-0000-0000-000000000001'
SECOND_OLDER = 'invoice-40000000-0000-0000-0000-000000000002'
VIEWER = 'tenant_user_50000000-0000-0000-0000-000000000001'
FIRST, AGAIN, REFUSED = (f'60000000-0000-0000-0000-00000000000{index}' for index in (1, 2, 3))
UNRELATED = '70000000-0000-0000-0000-000000000009'
PORTAL = 'https://portal.drts-unit.com'
MAIL_PATH = f'/api/tenant/invoices/{INVOICE}/mail'
# sha256 of '%PDF-test', the body the download helper test serves.
HASH = '3c87d37f1dbea6909f917ce437c390fb8e655a774387d9e69301c0b2283d5b63'
QUERY = {'manifest_hash': HASH, 'signed_at': '2026-10-07T19:00:00.000Z', 'expires_at': '2026-10-07T19:15:00.000Z',
         'key_id': 'k1', 'sig_v': '1', 'sig': 'REDACTED'}
READ, WRITE = 'tenant:billing:read', 'tenant:billing:write'
OUTCOMES = ('DEPLOYMENT_GUARD_OUTCOME', 'SESSION_GUARD_OUTCOME', 'INSTALL_OUTCOME', 'SOURCE_CHECKS_OUTCOME',
            'PREFLIGHT_OUTCOME', 'RESOURCES_OUTCOME', 'SESSIONS_OUTCOME', 'RUNNER_OUTCOME', 'TEARDOWN_OUTCOME')
FILES = ('mail', 'provider', 'bootstrap', 'teardown')


def environment():
    return {**dict.fromkeys(OUTCOMES, 'success'), 'CANDIDATE_SHA': SHA, 'WORKFLOW_SHA': SHA, 'BASE_SHA': OTHER_SHA,
            'GITHUB_RUN_ID': 'run-1', 'DRTS_LIVE_MAIL_TEST_TENANT_ID': TENANT, 'DRTS_LIVE_MAIL_TENANT_ACTOR_ID': ADMIN,
            'DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_ID': SECOND,
            'DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_ACTOR_ID': SECOND_ADMIN, 'DEV_TENANT_CONSOLE_ORIGIN': PORTAL}


def download_proof():
    return {'matched': True, 'manifestHash': HASH, 'downloadedHash': HASH, 'downloadedBytes': 9,
            'contentType': 'application/pdf', 'origin': PORTAL, 'path': f'/downloads/tenant-invoice/{INVOICE}',
            'query': '?' + urlencode(QUERY), 'status': 200, 'candidateSha': SHA, 'invoiceId': INVOICE,
            'tenantId': TENANT, 'browserObserved': True}


def session(key, role, tenant, actor, scopes):
    return {'exportKey': key, 'observed_roles': [role], 'observed_tenant_id': tenant, 'observed_actor_id': actor,
            'observed_scopes': scopes}


def selected(tenant, *invoices):
    return {'tenant_id': tenant, 'invoice_id': invoices[0], 'manifest_hash': HASH, 'source': 'existing',
            'tenant_invoice_ids': list(invoices)}


def received(delivery_id):
    return {'matched_content': True, 'candidate_sha': SHA, 'delivery_id': delivery_id, 'body_sha256': 'c' * 64,
            'rfc_message_id': f'<{delivery_id}@notification.drts.invalid>'}


def accepted(scenario, delivery_id, key):
    return {'scenario': scenario, 'deliveryId': delivery_id, 'idempotencyKey': key, 'status': 'sent',
            'attemptsCount': 1, 'acceptedAt': '2026-10-07T19:01:00Z', 'attemptOutcome': 'sent', 'errorCode': None}


def post(scenario, status, delivery_id=None, path=MAIL_PATH):
    return {'method': 'POST', 'path': path, 'scenario': scenario, 'status': status, 'delivery_id': delivery_id}


def get(path, status, **more):
    return {'method': 'GET', 'path': path, 'status': status, **more}


def documents():
    """A run with two invoices in each tenant, as the three steps record it."""
    return {
        'provider': {'candidate_sha': SHA, 'alias_revision_fresh': True},
        'bootstrap': {
            'runId': 'run-1', 'candidateSha': SHA, 'completed': True, 'failure': None, 'missing_inputs': [],
            'issued_sessions': [
                session(gate.PRIMARY, 'tenant_admin', TENANT, ADMIN, [READ, WRITE]),
                session(gate.SECOND, 'tenant_admin', SECOND, SECOND_ADMIN, [READ, WRITE]),
                session(gate.READ_ONLY, 'tenant_viewer', TENANT, VIEWER, [READ])],
            'recipient_sha256': 'd' * 64,
            'primary_invoice': selected(TENANT, INVOICE, OLDER),
            'second_tenant_invoice': selected(SECOND, SECOND_INVOICE, SECOND_OLDER),
            'viewer': {'user_id': VIEWER, 'role': 'tenant_viewer', 'scopes': [READ]}},
        'teardown': {
            'runId': 'run-1', 'candidateSha': SHA, 'deployed_sha': SHA, 'success': True, 'failures': [],
            'sessions': [{'key': key, 'status': 'success'}
                         for key in (gate.READ_ONLY, gate.SECOND, gate.PRIMARY, 'cleanup')],
            'billing_profile': {'status': 'restored', 'storedBefore': False},
            'approve_account': {'status': 'restored', 'role': 'tenant_ops_admin', 'activeSessions': 0}},
        'mail': {
            'status': 'passed', 'candidateSha': SHA, 'headSha': SHA, 'exitCode': 0, 'errors': [],
            'unimplementedLiveSurfaces': [], 'trackedResources': [{'type': 'delivery', 'id': FIRST}],
            'tenantId': TENANT, 'invoiceId': INVOICE,
            'invoiceData': {'tenantId': TENANT, 'invoiceId': INVOICE, 'manifestHash': HASH},
            'recipientSha256': 'd' * 64,
            'billingProfile': {'captured': True, 'stored_before': False, 'overrides': ['non_allowlisted', 'approve']},
            'mailboxEvidence': received(FIRST), 'resendMailboxEvidence': received(AGAIN),
            'downloadProof': download_proof(), 'durableHistoryCount': 3,
            'durableDeliveries': [
                {'scenario': 'non_allowlisted', 'deliveryId': REFUSED, 'invoiceId': INVOICE, 'tenantId': TENANT,
                 'status': 'failed', 'errorCode': 'SMTP_RECIPIENT_NOT_ALLOWLISTED', 'outcome': 'failed',
                 'acceptedAt': None, 'retryable': False, 'nextAttemptAt': None},
                {'scenario': 'idempotent_retry', 'deliveryId': FIRST, 'idempotencyKey': 'key-1',
                 'initialAttemptsCount': 1, 'afterRetryAttemptsCount': 1},
                accepted('first_send', FIRST, 'key-1'), accepted('intentional_resend', AGAIN, 'key-2')],
            'httpCalls': [
                get(f'/api/tenant/invoices/{INVOICE}', 200),
                post('wrong_tenant', 403), post('read_only', 403),
                post('wrong_invoice', 404, path=f'/api/tenant/invoices/{UNRELATED}/mail'),
                post('non_allowlisted', 201, REFUSED), get('tenant/billing/profile', 200),
                post('normal_send', 201, FIRST), post('idempotent_retry', 201, FIRST),
                post('intentional_resend', 201, AGAIN), get(MAIL_PATH, 200, scenario='durable_get'),
                get('artifactUrl', 200), get('bad_sig_api', 403),
                get('read_only_portal', 200, send_disabled=True, selected_identity=INVOICE, mutation_count=0,
                    tenant_invoice_ids=[INVOICE, OLDER], download_ids=[INVOICE, OLDER], foreign_download_count=0,
                    download_proof=download_proof()),
                get('wrong_tenant_portal', 404, ui_isolated=True, selected_identity=SECOND_OLDER,
                    forbidden_resource=INVOICE, mutation_count=0,
                    tenant_invoice_ids=[SECOND_INVOICE, SECOND_OLDER],
                    download_ids=[SECOND_INVOICE, SECOND_OLDER], foreign_download_count=0)]}}


def locate(root, path):
    """'mail.httpCalls.normal_send.status' -> (container, last key)."""
    *parents, last = path.split('.')
    for name in parents:
        if isinstance(root, list):
            root = next(item for item in root if name in (item.get('scenario'), item.get('path'), item.get('exportKey'),
                                                          item.get('key')))
        else:
            root = root[name]
    return root, last


DROP = object()


def changed(path, value, base=None):
    evidence = copy.deepcopy(base or documents())
    container, last = locate(evidence, path)
    if value is DROP:
        del container[last]
    else:
        container[last] = value
    return evidence


def judge(evidence, env=None):
    return gate.evaluate(env or environment(), *(evidence[name] for name in FILES))


CALLS, STORED = 'mail.httpCalls.', 'mail.durableDeliveries.'
ISSUED = 'bootstrap.issued_sessions.'
# check -> facts that must each fail it on their own
WRONG = {
    'candidate': [
        ('mail.candidateSha', OTHER_SHA), ('mail.headSha', OTHER_SHA), ('bootstrap.candidateSha', OTHER_SHA),
        ('teardown.candidateSha', OTHER_SHA), ('teardown.deployed_sha', OTHER_SHA), ('teardown.deployed_sha', None),
        ('provider.candidate_sha', OTHER_SHA), ('provider.alias_revision_fresh', False),
        ('provider.alias_revision_fresh', DROP)],
    'same_run': [('bootstrap.runId', 'run-0'), ('teardown.runId', 'run-0'), ('teardown.runId', DROP)],
    'bootstrap_completed': [
        ('bootstrap.completed', False), ('bootstrap.failure', {'stage': 'x', 'code': 'y'}),
        ('bootstrap.missing_inputs', ['DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_ID']), ('bootstrap.missing_inputs', DROP)],
    'browser_run_completed': [
        ('mail.status', 'failed'), ('mail.exitCode', 1), ('mail.exitCode', False), ('mail.errors', ['failed']),
        ('mail.unimplementedLiveSurfaces', ['second_tenant']), ('mail.unimplementedLiveSurfaces', DROP),
        ('mail.trackedResources', []), ('mail.trackedResources', [{'type': 'delivery', 'id': UNRELATED}])],
    'sessions': [
        *((ISSUED + key + '.' + field, value) for key in (gate.PRIMARY, gate.SECOND) for field, value in (
            ('observed_roles', ['tenant_viewer']), ('observed_roles', None), ('observed_scopes', [READ]),
            ('observed_scopes', None), ('observed_tenant_id', UNRELATED), ('observed_actor_id', UNRELATED))),
        ('bootstrap.issued_sessions', None), ('bootstrap.issued_sessions', [])],
    'read_only_account': [
        (ISSUED + gate.READ_ONLY + '.observed_roles', ['tenant_admin']),
        (ISSUED + gate.READ_ONLY + '.observed_roles', ['tenant_viewer', 'tenant_admin']),
        (ISSUED + gate.READ_ONLY + '.observed_scopes', [READ, WRITE]), (ISSUED + gate.READ_ONLY + '.observed_scopes', []),
        (ISSUED + gate.READ_ONLY + '.observed_scopes', f'{READ}'), (ISSUED + gate.READ_ONLY + '.observed_tenant_id', SECOND),
        (ISSUED + gate.READ_ONLY + '.observed_actor_id', VIEWER[:-1] + '2'), ('bootstrap.viewer', None),
        ('bootstrap.viewer.user_id', ADMIN), ('bootstrap.viewer.role', 'tenant_ops_admin'),
        ('bootstrap.viewer.scopes', [READ, WRITE]), ('bootstrap.viewer.scopes', [])],
    'selected_invoices': [
        *((f'bootstrap.{name}_invoice.{field}', value) for name in ('primary', 'second_tenant') for field, value in (
            ('tenant_id', UNRELATED), ('invoice_id', 'latest'), ('invoice_id', UNRELATED), ('manifest_hash', 'x'),
            ('manifest_hash', None), ('source', 'configured'), ('tenant_invoice_ids', []))),
        ('bootstrap.second_tenant_invoice', None),
        # One invoice listed by both tenants, now or later.
        ('bootstrap.second_tenant_invoice.tenant_invoice_ids', [SECOND_INVOICE, OLDER]),
        (CALLS + 'wrong_tenant_portal.tenant_invoice_ids', [SECOND_INVOICE, SECOND_OLDER, OLDER]),
        (CALLS + 'read_only_portal.tenant_invoice_ids', [INVOICE, OLDER, SECOND_OLDER])],
    'primary_invoice': [
        ('mail.tenantId', SECOND), ('mail.invoiceId', OLDER), ('mail.invoiceData.tenantId', SECOND),
        ('mail.invoiceData.invoiceId', OLDER), ('mail.invoiceData.manifestHash', 'e' * 64), ('mail.invoiceData', None),
        (CALLS + f'/api/tenant/invoices/{INVOICE}.status', 404),
        (CALLS + f'/api/tenant/invoices/{INVOICE}.path', f'/api/tenant/invoices/{OLDER}')],
    'recipient': [
        ('mail.recipientSha256', 'e' * 64), ('bootstrap.recipient_sha256', 'e' * 64), ('mail.recipientSha256', ''),
        (CALLS + 'tenant/billing/profile.status', 403), ('mail.billingProfile.captured', False),
        ('mail.billingProfile.overrides', ['approve']), ('mail.billingProfile.overrides', ['approve', 'non_allowlisted']),
        ('mail.billingProfile.overrides', ['non_allowlisted'])],
    'refused_sends': [
        (CALLS + 'wrong_tenant.status', 201), (CALLS + 'read_only.status', 404), (CALLS + 'wrong_invoice.status', 201),
        (CALLS + 'wrong_invoice.path', MAIL_PATH), (CALLS + 'read_only.path', f'/api/tenant/invoices/{OLDER}/mail')],
    'non_allowlisted_send': [
        (CALLS + 'non_allowlisted.status', 500), (CALLS + 'non_allowlisted.delivery_id', ''),
        (STORED + 'non_allowlisted.deliveryId', UNRELATED), (STORED + 'non_allowlisted.deliveryId', DROP),
        (STORED + 'non_allowlisted.tenantId', SECOND), (STORED + 'non_allowlisted.invoiceId', OLDER),
        (STORED + 'non_allowlisted.status', 'sent'), (STORED + 'non_allowlisted.outcome', 'sent'),
        (STORED + 'non_allowlisted.errorCode', 'SMTP_TIMEOUT'), (STORED + 'non_allowlisted.retryable', True),
        (STORED + 'non_allowlisted.retryable', DROP), (STORED + 'non_allowlisted.nextAttemptAt', '2026-10-07T19:05:00Z'),
        (STORED + 'non_allowlisted.nextAttemptAt', DROP), (STORED + 'non_allowlisted.acceptedAt', '2026-10-07T19:05:00Z')],
    'normal_send_and_resend': [
        *((CALLS + name + '.' + field, value) for name in ('normal_send', 'intentional_resend')
          for field, value in (('status', 200), ('delivery_id', UNRELATED), ('delivery_id', None))),
        *((STORED + name + '.' + field, value) for name in ('first_send', 'intentional_resend') for field, value in (
            ('deliveryId', UNRELATED), ('idempotencyKey', ''), ('status', 'queued'), ('attemptOutcome', 'failed'),
            ('errorCode', 'SMTP_TIMEOUT'), ('acceptedAt', None), ('attemptsCount', 0), ('attemptsCount', True))),
        (STORED + 'intentional_resend.idempotencyKey', 'key-1')],
    'idempotent_retry': [
        (CALLS + 'idempotent_retry.status', 200), (CALLS + 'idempotent_retry.delivery_id', AGAIN),
        (CALLS + 'idempotent_retry.path', f'/api/tenant/invoices/{OLDER}/mail'),
        (STORED + 'idempotent_retry.deliveryId', AGAIN), (STORED + 'idempotent_retry.idempotencyKey', 'key-2'),
        (STORED + 'idempotent_retry.afterRetryAttemptsCount', 2), (STORED + 'idempotent_retry.initialAttemptsCount', 0)],
    'durable_history': [
        (CALLS + 'durable_get.status', 500), (CALLS + 'durable_get.path', f'/api/tenant/invoices/{OLDER}/mail'),
        ('mail.durableHistoryCount', 2), ('mail.durableHistoryCount', None)],
    'mailbox': [(f'mail.{name}.{field}', value) for name in ('mailboxEvidence', 'resendMailboxEvidence')
                for field, value in (('matched_content', 'true'), ('candidate_sha', OTHER_SHA),
                                     ('delivery_id', UNRELATED), ('rfc_message_id', 'unrelated'),
                                     ('body_sha256', 'not-a-hash'), ('body_sha256', None))],
    'primary_download': [
        ('mail.downloadProof', 'no-download'), ('mail.downloadProof', None), (CALLS + 'artifactUrl.status', 302),
        (CALLS + 'bad_sig_api.status', 200)],
    'read_only_portal': [
        (CALLS + 'read_only_portal.' + field, value) for field, value in (
            ('status', 403), ('send_disabled', False), ('selected_identity', OLDER), ('selected_identity', ''),
            ('mutation_count', 1), ('mutation_count', None), ('mutation_count', False), ('foreign_download_count', 1),
            ('foreign_download_count', False),
            ('download_ids', [INVOICE, UNRELATED]), ('download_ids', []), ('tenant_invoice_ids', [INVOICE]),
            ('download_proof', DROP))],
    'second_tenant_portal': [
        (CALLS + 'wrong_tenant_portal.' + field, value) for field, value in (
            ('status', 200), ('ui_isolated', False), ('forbidden_resource', OLDER), ('selected_identity', INVOICE),
            ('selected_identity', ''), ('mutation_count', 1), ('foreign_download_count', 1),
            ('download_ids', [SECOND_INVOICE, SECOND_OLDER, INVOICE]), ('download_ids', [SECOND_INVOICE]),
            ('tenant_invoice_ids', [SECOND_INVOICE, SECOND_OLDER, INVOICE]), ('tenant_invoice_ids', [SECOND_OLDER]))],
    'restored': [
        ('teardown.success', False), ('teardown.failures', [{'step': 'x', 'code': 'y'}]),
        ('teardown.billing_profile.status', 'failed'), ('teardown.billing_profile.status', 'not_changed'),
        ('teardown.billing_profile.storedBefore', True), ('teardown.billing_profile.storedBefore', DROP),
        ('teardown.approve_account.status', 'not_changed'), ('teardown.approve_account.role', 'tenant_viewer'),
        ('teardown.approve_account.activeSessions', 1), ('teardown.approve_account.activeSessions', None),
        ('teardown.approve_account.activeSessions', False)],
    'sessions_revoked': [
        *(('teardown.sessions.' + key + '.status', status)
          for key in (gate.PRIMARY, gate.READ_ONLY, gate.SECOND, 'cleanup') for status in ('failed', 'not_issued')),
        ('teardown.sessions.' + gate.SECOND + '.key', gate.PRIMARY), ('teardown.sessions.cleanup.key', 'other'),
        ('teardown.sessions', []), ('teardown.sessions', None), ('teardown.sessions', [None])],
}


class HostedGateTest(unittest.TestCase):
    def test_a_complete_run_with_several_invoices_passes(self):
        result = judge(documents())
        self.assertEqual((result['failed_checks'], result['missing_inputs'], result['status']), ([], [], 'passed'))

    def test_every_single_wrong_fact_fails_the_check_that_covers_it(self):
        for check, cases in WRONG.items():
            for path, value in cases:
                with self.subTest(check=check, path=path, value='(removed)' if value is DROP else value):
                    result = judge(changed(path, value))
                    self.assertEqual(result['status'], 'failed')
                    self.assertIn(check, result['failed_checks'])

    def test_every_check_has_cases(self):
        names = [check.__name__ for check in gate.build_checks({}, {}, {}, {}, {})]
        self.assertEqual(sorted(names), sorted(WRONG))
        self.assertEqual(judge(dict.fromkeys(FILES, {}))['failed_checks'], names)

    def test_a_repeated_entry_cannot_hide_a_bad_one(self):
        for name in ('normal_send', 'read_only', 'read_only_portal', 'wrong_tenant_portal', 'bad_sig_api'):
            with self.subTest(name=name):
                evidence = documents()
                calls = evidence['mail']['httpCalls']
                original = next(call for call in calls if name in (call['path'], call.get('scenario')))
                calls.append({**original, 'status': 500})
                self.assertEqual(judge(evidence)['status'], 'failed')

    def test_identifiers_follow_the_run_not_the_configuration_or_one_file(self):
        """Every file rewritten to another invoice still has to match the rest."""
        text = json.dumps(documents()['mail']).replace(INVOICE, UNRELATED)
        self.assertEqual(judge({**documents(), 'mail': json.loads(text)})['status'], 'failed')
        everywhere = json.loads(json.dumps(documents()).replace(INVOICE, 'invoice-' + UNRELATED))
        self.assertEqual(judge(everywhere)['status'], 'passed')
        for name in ('DRTS_LIVE_MAIL_TEST_TENANT_ID', 'DRTS_LIVE_MAIL_TENANT_ACTOR_ID', 'DEV_TENANT_CONSOLE_ORIGIN',
                     'DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_ID', 'DRTS_LIVE_INVOICE_MAIL_SECOND_TENANT_ACTOR_ID',
                     'GITHUB_RUN_ID', 'CANDIDATE_SHA'):
            for value in (UNRELATED, ''):
                with self.subTest(name=name, value=value):
                    self.assertEqual(judge(documents(), {**environment(), name: value})['status'], 'failed')

    def test_files_that_agree_on_an_unusable_value_still_fail(self):
        """Agreement between the files is needed, but is no proof by itself."""
        def rewritten(old, new):
            env = {key: value.replace(old, new) for key, value in environment().items()}
            return json.loads(json.dumps(documents()).replace(old, new)), env

        for check, old, new in (
                ('candidate', SHA, 'latest'), ('same_run', 'run-1', ''), ('sessions', ADMIN, ''),
                ('sessions', SECOND_ADMIN, ''), ('sessions', TENANT, ''), ('selected_invoices', TENANT, ''),
                ('read_only_account', VIEWER, SECOND_ADMIN), ('selected_invoices', INVOICE, 'latest'),
                ('selected_invoices', HASH, 'x'), ('recipient', 'd' * 64, 'x'), ('non_allowlisted_send', REFUSED, 'd3'),
                ('normal_send_and_resend', FIRST, 'd1'), ('mailbox', AGAIN, 'd2'),
                ('normal_send_and_resend', AGAIN, REFUSED), ('primary_download', PORTAL, 'http://portal.drts-unit.com'),
                ('read_only_portal', PORTAL, '')):
            with self.subTest(check=check, old=old, new=new):
                evidence, env = rewritten(old, new)
                self.assertIn(check, judge(evidence, env)['failed_checks'])

        both = [
            ('restored', {'teardown.billing_profile.storedBefore': None, 'mail.billingProfile.stored_before': None}),
            ('idempotent_retry', {CALLS + 'idempotent_retry.delivery_id': AGAIN,
                                  STORED + 'idempotent_retry.deliveryId': AGAIN}),
            *(('idempotent_retry', {STORED + 'idempotent_retry.initialAttemptsCount': value,
                                    STORED + 'idempotent_retry.afterRetryAttemptsCount': value})
              for value in (0, True)),
            ('read_only_portal', {CALLS + 'read_only_portal.tenant_invoice_ids': [INVOICE],
                                  CALLS + 'read_only_portal.download_ids': [INVOICE]}),
            ('sessions', {'bootstrap.issued_sessions': documents()['bootstrap']['issued_sessions'] + [
                session('OTHER', 'tenant_admin', TENANT, ADMIN, [READ, WRITE])]}),
            *((check, {place + '.manifestHash': 'e' * 64, place + '.downloadedHash': 'e' * 64})
              for place, check in (('mail.downloadProof', 'primary_download'),
                                   (CALLS + 'read_only_portal.download_proof', 'read_only_portal')))]
        for check, changes in both:
            with self.subTest(check=check, changes=list(changes)):
                evidence = documents()
                for path, value in changes.items():
                    evidence = changed(path, value, evidence)
                self.assertIn(check, judge(evidence)['failed_checks'])

    def test_an_invoice_created_during_the_run_is_not_foreign(self):
        evidence = documents()
        page = next(call for call in evidence['mail']['httpCalls'] if call['path'] == 'read_only_portal')
        page['tenant_invoice_ids'].append(UNRELATED)
        page['download_ids'].append(UNRELATED)
        self.assertEqual(judge(evidence)['status'], 'passed')

    def test_missing_second_tenant_fails_and_is_named(self):
        tenant, actor = gate.SECOND_TENANT_INPUTS
        for values, missing in (({tenant: '', actor: ''}, [tenant, actor]), ({actor: ' '}, [actor]),
                                ({tenant: 'not-a-uuid'}, [tenant]), ({tenant: TENANT}, [tenant])):
            with self.subTest(values=values):
                # Even if every evidence file claims to be complete.
                result = judge(documents(), {**environment(), **values})
                self.assertEqual((result['status'], result['missing_inputs']), ('failed', missing))
                self.assertIn('second_tenant_inputs', result['failed_checks'])

    def test_any_step_that_did_not_succeed_fails_the_run(self):
        for name in OUTCOMES:
            for outcome in ('failure', 'cancelled', 'skipped', ''):
                with self.subTest(name=name, outcome=outcome):
                    result = judge(documents(), {**environment(), name: outcome})
                    self.assertEqual((result['status'], result['failed_checks']), ('failed', ['workflow_steps']))
            env = environment()
            del env[name]
            self.assertEqual(judge(documents(), env)['failed_checks'], ['workflow_steps'])

    def test_download_proof_fields_are_checked_for_both_sessions(self):
        cases = [('matched', False), ('browserObserved', False), ('status', 302), ('manifestHash', 'e' * 64),
                 ('downloadedHash', 'e' * 64), ('downloadedBytes', 0), ('downloadedBytes', None), ('downloadedBytes', True),
                 ('contentType', 'text/html'), ('candidateSha', OTHER_SHA), ('origin', 'https://other.drts-unit.com'),
                 ('path', f'/downloads/tenant-invoice/{OLDER}'), ('invoiceId', OLDER), ('tenantId', SECOND)]
        for place, check in (('mail.downloadProof', 'primary_download'),
                             (CALLS + 'read_only_portal.download_proof', 'read_only_portal')):
            for field, value in cases:
                with self.subTest(check=check, field=field):
                    self.assertEqual(judge(changed(f'{place}.{field}', value))['failed_checks'], [check])

    def test_actual_helper_output_and_malformed_claims(self):
        node_script = r'''
        const { stripTypeScriptTypes } = require('module');
        const fs = require('fs');
        const crypto = require('crypto');

        const spec = fs.readFileSync('tests/e2e/system-remediation/sr-live-invoice-mail-20261007/live-invoice-mail.spec.ts', 'utf8');
        const funcStr = spec.substring(spec.indexOf('export async function observeAndEvaluateDownload'));
        const jsCode = stripTypeScriptTypes(funcStr.replace(/export async function/g, 'async function').replace(/export function/g, 'function'));

        eval(jsCode);

        async function run() {
            const input = JSON.parse(fs.readFileSync(0, 'utf8'));
            const searchParams = new URLSearchParams();
            if (input.manifest_hash !== null) searchParams.append('manifest_hash', input.manifest_hash);
            if (input.signed_at !== null) searchParams.append('signed_at', input.signed_at);
            if (input.expires_at !== null) searchParams.append('expires_at', input.expires_at);
            if (input.key_id !== null) searchParams.append('key_id', input.key_id);
            if (input.sig_v !== null) searchParams.append('sig_v', input.sig_v);
            if (input.sig !== null) searchParams.append('sig', input.sig);

            if (input.duplicate_sig) {
                searchParams.append('sig', input.sig);
            }
            if (input.duplicate_hash) {
                searchParams.append('manifest_hash', input.manifest_hash);
            }

            const url = `https://portal.drts-unit.com/downloads/tenant-invoice/${input.invoiceId}?${searchParams.toString()}`;

            const popupResponse = {
                headers: () => ({'content-type': 'application/pdf', 'x-drts-candidate-sha': input.candidateSha}),
                body: async () => Buffer.from('%PDF-test'),
                url: () => url,
                status: () => 200
            };

            try {
                const proof = await evaluateDownloadResponse(popupResponse, input.candidateSha, input.manifest_hash, input.invoiceId, input.tenantId);
                console.log(JSON.stringify({ success: true, proof }));
            } catch (e) {
                console.log(JSON.stringify({ success: false, error: e.message }));
            }
        }

        run();
        '''

        def get_proof(**changes):
            claims = {**QUERY, 'sig': 'valid', **changes}
            request = {**claims, 'candidateSha': SHA, 'invoiceId': INVOICE, 'tenantId': TENANT}
            result = subprocess.run(['node', '-e', node_script], input=json.dumps(request), text=True,
                                    capture_output=True, check=True, cwd=REPO)
            return json.loads(result.stdout.splitlines()[-1])

        def with_proof(place, proof):
            return changed(place, proof)

        genuine = get_proof()
        self.assertTrue(genuine['success'])
        places = {'mail.downloadProof': 'primary_download',
                  CALLS + 'read_only_portal.download_proof': 'read_only_portal'}
        for place in places:
            self.assertEqual(judge(with_proof(place, genuine['proof']))['status'], 'passed')

        dates = ('2026-02-30T19:00:00.000Z', '2026-10-07', '2026-W41-3', '2026-10-07T19:00:00', 'invalid', '', None)
        negatives = [*({'signed_at': value} for value in dates), *({'expires_at': value} for value in dates),
                     *({name: value} for name in ('sig', 'key_id') for value in ('   ', '', None)),
                     *({'sig_v': value} for value in ('not_int', '', None)),
                     {'duplicate_sig': True}, {'duplicate_hash': True}]
        for negative in negatives:
            with self.subTest(negative=negative):
                self.assertFalse(get_proof(**negative)['success'])
                # The gate judges a stored proof on its own, whoever wrote it.
                pairs = [(name, value) for name, value in {**QUERY, **negative}.items()
                         if name in QUERY and value is not None]
                pairs += [('sig', 'REDACTED')] if negative.get('duplicate_sig') else []
                pairs += [('manifest_hash', HASH)] if negative.get('duplicate_hash') else []
                for place, check in places.items():
                    proof = {**genuine['proof'], 'query': '?' + urlencode(pairs)}
                    self.assertEqual(judge(with_proof(place, proof))['failed_checks'], [check])
        for query in (urlencode(QUERY), 'x' + urlencode(QUERY), '?' + urlencode({**QUERY, 'sig': 'valid'}), None,
                      '?' + urlencode({**QUERY, 'manifest_hash': 'e' * 64}),
                      '?' + urlencode({**QUERY, 'token': 'x'})):
            with self.subTest(query=query):
                self.assertFalse(gate.is_valid_download_query(query, HASH))

    def run_main(self, evidence):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder) / '.artifacts/live-invoice-mail-acceptance'
            directory.mkdir(parents=True)
            for name, value in evidence.items():
                (directory / f'evidence-{name}.json').write_text(value if isinstance(value, str) else json.dumps(value))
            result = subprocess.run([sys.executable, str(ROOT / 'gate-evidence.py')], cwd=folder, text=True,
                                    capture_output=True, env={'PATH': os.environ['PATH'], **environment()})
            return result, json.loads((directory / 'run-status.json').read_text())

    def test_command_reads_the_four_files_and_writes_the_verdict(self):
        result, status = self.run_main(documents())
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, 'Invoice mail acceptance: passed\n', ''))
        self.assertEqual((status['status'], status['candidate_sha'], status['run_id']), ('passed', SHA, 'run-1'))
        for name in FILES:
            for broken in (None, '', '{', '[]', 'null'):
                with self.subTest(name=name, broken=broken):
                    evidence = documents()
                    if broken is None:
                        del evidence[name]
                    else:
                        evidence[name] = broken
                    result, status = self.run_main(evidence)
                    self.assertEqual((result.returncode, status['status'], result.stderr), (1, 'failed', ''))

    def test_command_prints_fixed_names_only(self):
        private = 'fake-box+approve@drts-unit.com'
        evidence = changed('mail.errors', [private], changed('bootstrap.failure', private))
        evidence['mail'][private] = private
        result, status = self.run_main(evidence)
        self.assertEqual(result.returncode, 1)
        self.assertNotIn(private, result.stdout + result.stderr + json.dumps(status))
        self.assertIn('Failed checks: bootstrap_completed, browser_run_completed\n', result.stdout)


class ProviderMetadataTest(unittest.TestCase):
    def test_old_revision_and_split_traffic_fail_before_secret_payload_access(self):
        def gcloud(*args):
            if args[:3] == ('run', 'services', 'describe'):
                return {'status': {'traffic': [{'revisionName': 'old', 'percent': 50}, {'revisionName': 'new', 'percent': 50}]}}
            self.fail('No further metadata or secret access should occur')
        with patch.dict(metadata.os.environ, {'GITHUB_ACTIONS': 'true', 'DEV_GCP_PROJECT_ID': metadata.PROJECT}), patch.object(metadata, 'gcloud', gcloud):
            with self.assertRaisesRegex(ValueError, 'Ambiguous'):
                metadata.main()


if __name__ == '__main__':
    unittest.main()
