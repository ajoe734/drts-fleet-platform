"""The gate must fail for every single wrong, missing or contradictory fact."""
import copy
import importlib.util
import itertools
import json
import os
import re
import subprocess
import sys
import tempfile
import textwrap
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
# The candidate, the commit it left dev at, and the one the workflow file came from.
SHA, OTHER_SHA, DISPATCH_SHA = 'a' * 40, 'b' * 40, 'c' * 40
TENANT, ADMIN = '10000000-0000-0000-0000-000000000201', '10000000-0000-0000-0000-000000000901'
SECOND, OTHER_ACTOR = 'tenant-sr-live-doc-second-tenant', '20000000-0000-0000-0000-000000000901'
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
OUTCOMES = ('DEPLOYMENT_GUARD_OUTCOME', 'ENTRY_GUARD_OUTCOME', 'SESSION_GUARD_OUTCOME', 'INSTALL_OUTCOME',
            'SOURCE_CHECKS_OUTCOME', 'PREFLIGHT_OUTCOME', 'RESOURCES_OUTCOME', 'SESSIONS_OUTCOME', 'RUNNER_OUTCOME',
            'TEARDOWN_OUTCOME', 'CROSS_TENANT_OUTCOME', 'CROSS_TENANT_CLEANUP_OUTCOME')
FILES = ('mail', 'provider', 'bootstrap', 'teardown', 'cross', 'receipt', 'closing')
# Every check that says nothing about the second tenant.
PRIMARY_CHECKS = ('candidate', 'same_run', 'bootstrap_completed', 'browser_run_completed', 'sessions',
                  'read_only_account', 'selected_invoices', 'primary_invoice', 'recipient', 'refused_sends',
                  'non_allowlisted_send', 'normal_send_and_resend', 'idempotent_retry', 'durable_history', 'mailbox',
                  'primary_download', 'read_only_portal', 'restored', 'sessions_revoked')


def environment():
    return {**dict.fromkeys(OUTCOMES, 'success'), 'CANDIDATE_SHA': SHA, 'WORKFLOW_SHA': SHA, 'BASE_SHA': OTHER_SHA,
            'DISPATCH_WORKFLOW_SHA': DISPATCH_SHA, 'GITHUB_RUN_ID': 'run-1', 'DRTS_LIVE_MAIL_TEST_TENANT_ID': TENANT,
            'DRTS_LIVE_MAIL_TENANT_ACTOR_ID': ADMIN, 'DEV_TENANT_CONSOLE_ORIGIN': PORTAL}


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


def receipt(command, **more):
    """What second-tenant-session.ts writes; bootstrap.test.ts uses the real one."""
    return {'schema': 'shared-dev-second-tenant-session/v1', 'command': command, 'evidenceClass': 'shared_dev_run',
            'formalAcceptance': 'not_decided_here', 'expectedSha': SHA, 'tenantCode': 'sr_live_doc_second_tenant',
            'tenantId': SECOND, 'tenant': 'not_touched', 'role': 'tenant_viewer', 'outcome': 'passed', 'failure': None,
            'completedSteps': ['deployment', 'recipient'], 'member': 'not_touched',
            'readBack': None, 'commandExitCode': None,
            'cleanup': {'session': 'not_checked', 'member': 'suspended', 'adminSessions': 'closed', 'confirmed': True},
            **more}


def other_tenant(*own):
    """The other tenant's part; without an invoice it is what the live run meets."""
    served = {'served_sha': SHA}
    return {
        'cross': {
            'status': 'passed', 'candidateSha': SHA, 'runId': 'run-1', 'exitCode': 0, 'errors': [],
            'httpCalls': [
                get('cross_tenant_session', 200, active=True, tenant_id=SECOND, roles=['tenant_viewer'],
                    billing_read=True, **served),
                get('cross_tenant_invoice_list', 200, own_only=True, tenant_invoice_ids=list(own), **served),
                get('wrong_tenant_portal', 404, error_code='NOT_FOUND', ui_isolated=True,
                    page_states=['invoice' if own else 'tenant_invoice_not_provisioned'] * 2,
                    selected_identity=own[-1] if own else None, forbidden_resource=INVOICE, mutation_count=0,
                    tenant_invoice_ids=list(own), download_ids=list(own), foreign_download_count=0, **served)]},
        'receipt': receipt(
            'run', tenant='reused', member='taken_over', commandExitCode=0,
            completedSteps=['deployment', 'recipient', 'tenant', 'member', 'mail', 'password', 'sign_in', 'read_back',
                            'command'],
            readBack={'tenant': True, 'role': True, 'billingRead': True},
            cleanup={'session': 'revoked', 'member': 'suspended', 'adminSessions': 'closed', 'confirmed': True}),
        'closing': receipt('cleanup')}


def documents(*own):
    """A run with two invoices in the primary tenant, as the steps record it."""
    return {
        **other_tenant(*own),
        'provider': {'candidate_sha': SHA, 'alias_revision_fresh': True},
        'bootstrap': {
            'runId': 'run-1', 'candidateSha': SHA, 'completed': True, 'failure': None,
            'issued_sessions': [
                session(gate.PRIMARY, 'tenant_admin', TENANT, ADMIN, [READ, WRITE]),
                session(gate.READ_ONLY, 'tenant_viewer', TENANT, VIEWER, [READ])],
            'recipient_hmac': 'd' * 64,
            'primary_invoice': selected(TENANT, INVOICE, OLDER),
            'viewer': {'user_id': VIEWER, 'role': 'tenant_viewer', 'scopes': [READ]}},
        'teardown': {
            'runId': 'run-1', 'candidateSha': SHA, 'deployed_sha': SHA, 'success': True, 'failures': [],
            'sessions': [{'key': key, 'status': 'success'}
                         for key in (gate.READ_ONLY, gate.PRIMARY, 'cleanup')],
            'billing_profile': {'status': 'restored', 'storedBefore': False},
            'approve_account': {'status': 'restored', 'role': 'tenant_ops_admin', 'activeSessions': 0}},
        'mail': {
            'status': 'passed', 'candidateSha': SHA, 'headSha': SHA, 'exitCode': 0, 'errors': [],
            'unimplementedLiveSurfaces': [], 'trackedResources': [{'type': 'delivery', 'id': FIRST}],
            'tenantId': TENANT, 'invoiceId': INVOICE,
            'invoiceData': {'tenantId': TENANT, 'invoiceId': INVOICE, 'manifestHash': HASH},
            'recipientHmac': 'd' * 64,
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
                    download_proof=download_proof())]}}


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


def recorded(node, *kinds, path=''):
    """Every value of these exact types, with the path that locate() takes."""
    if type(node) in kinds:
        yield path, node
    elif isinstance(node, dict):
        for name, item in node.items():
            yield from recorded(item, *kinds, path=f'{path}.{name}'.strip('.'))
    elif isinstance(node, list):
        for item in (item for item in node if isinstance(item, dict)):
            name = next((item[key] for key in ('scenario', 'path', 'exportKey', 'key') if key in item), None)
            if name:
                yield from recorded(item, *kinds, path=f'{path}.{name}')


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


OWN = (SECOND_INVOICE, SECOND_OLDER)
CALLS, STORED = 'mail.httpCalls.', 'mail.durableDeliveries.'
SEEN = 'cross.httpCalls.'
ISSUED = 'bootstrap.issued_sessions.'
PROOF = [('status', 302), ('downloadedBytes', 0), ('matched', False), ('browserObserved', False),
         ('candidateSha', OTHER_SHA)]
# check -> facts that must each fail it on their own
WRONG = {
    'candidate': [
        ('mail.candidateSha', OTHER_SHA), ('mail.headSha', OTHER_SHA), ('bootstrap.candidateSha', OTHER_SHA),
        ('teardown.candidateSha', OTHER_SHA), ('teardown.deployed_sha', OTHER_SHA), ('teardown.deployed_sha', None),
        ('provider.candidate_sha', OTHER_SHA), ('provider.alias_revision_fresh', False),
        ('provider.alias_revision_fresh', DROP)],
    'same_run': [('bootstrap.runId', 'run-0'), ('teardown.runId', 'run-0'), ('teardown.runId', DROP)],
    'bootstrap_completed': [
        ('bootstrap.completed', False), ('bootstrap.failure', {'stage': 'x', 'code': 'y'}), ('bootstrap.failure', DROP)],
    'browser_run_completed': [
        ('mail.status', 'failed'), ('mail.exitCode', 1), ('mail.exitCode', False), ('mail.errors', ['failed']),
        ('mail.unimplementedLiveSurfaces', ['second_tenant']), ('mail.unimplementedLiveSurfaces', DROP),
        ('mail.trackedResources', []), ('mail.trackedResources', [{'type': 'delivery', 'id': UNRELATED}])],
    'sessions': [
        *((ISSUED + gate.PRIMARY + '.' + field, value) for field, value in (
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
        *((f'bootstrap.primary_invoice.{field}', value) for field, value in (
            ('tenant_id', UNRELATED), ('invoice_id', 'latest'), ('invoice_id', UNRELATED), ('manifest_hash', 'x'),
            ('manifest_hash', None), ('source', 'configured'), ('tenant_invoice_ids', []))),
        ('bootstrap.primary_invoice', None)],
    'primary_invoice': [
        ('mail.tenantId', SECOND), ('mail.invoiceId', OLDER), ('mail.invoiceData.tenantId', SECOND),
        ('mail.invoiceData.invoiceId', OLDER), ('mail.invoiceData.manifestHash', 'e' * 64), ('mail.invoiceData', None),
        (CALLS + f'/api/tenant/invoices/{INVOICE}.status', 404),
        (CALLS + f'/api/tenant/invoices/{INVOICE}.path', f'/api/tenant/invoices/{OLDER}')],
    'recipient': [
        ('mail.recipientHmac', 'e' * 64), ('bootstrap.recipient_hmac', 'e' * 64), ('mail.recipientHmac', ''),
        (CALLS + 'tenant/billing/profile.status', 403), ('mail.billingProfile.captured', False),
        ('mail.billingProfile.overrides', ['approve']), ('mail.billingProfile.overrides', ['approve', 'non_allowlisted']),
        ('mail.billingProfile.overrides', ['non_allowlisted'])],
    'refused_sends': [
        (CALLS + 'wrong_tenant.status', 201), (CALLS + 'read_only.status', 404), (CALLS + 'wrong_invoice.status', 201),
        (CALLS + 'wrong_invoice.path', MAIL_PATH), (CALLS + 'read_only.path', f'/api/tenant/invoices/{OLDER}/mail'),
        *((CALLS + 'wrong_invoice.path', value) for value in (None, '', DROP, '/api/tenant/invoices', '/mail')),
        # Refused, and yet a mail was accepted.
        *((CALLS + name + '.delivery_id', UNRELATED) for name in ('wrong_tenant', 'wrong_invoice', 'read_only'))],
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
            ('errorCode', 'SMTP_TIMEOUT'), ('errorCode', DROP), ('attemptsCount', 0), ('idempotencyKey', True),
            ('idempotencyKey', DROP), *(('acceptedAt', value) for value in (
                None, DROP, '', True, 1, 'yes', '2026-10-07', '2026-02-30T19:01:00Z')))),
        (STORED + 'intentional_resend.idempotencyKey', 'key-1')],
    'idempotent_retry': [
        (CALLS + 'idempotent_retry.status', 200), (CALLS + 'idempotent_retry.delivery_id', AGAIN),
        (CALLS + 'idempotent_retry.path', f'/api/tenant/invoices/{OLDER}/mail'),
        (STORED + 'idempotent_retry.deliveryId', AGAIN), (STORED + 'idempotent_retry.idempotencyKey', 'key-2'),
        (STORED + 'idempotent_retry.afterRetryAttemptsCount', 2), (STORED + 'idempotent_retry.initialAttemptsCount', 0),
        (STORED + 'idempotent_retry.initialAttemptsCount', 2),
        # The last readback of the same delivery shows one more attempt.
        (STORED + 'first_send.attemptsCount', 2)],
    'durable_history': [
        (CALLS + 'durable_get.status', 500), (CALLS + 'durable_get.path', f'/api/tenant/invoices/{OLDER}/mail'),
        ('mail.durableHistoryCount', 2), ('mail.durableHistoryCount', None), ('mail.durableHistoryCount', 3.5),
        ('mail.durableDeliveries', None)],
    'mailbox': [(f'mail.{name}.{field}', value) for name in ('mailboxEvidence', 'resendMailboxEvidence')
                for field, value in (('matched_content', 'true'), ('candidate_sha', OTHER_SHA),
                                     ('delivery_id', UNRELATED), ('rfc_message_id', 'unrelated'),
                                     ('body_sha256', 'not-a-hash'), ('body_sha256', None))],
    'primary_download': [
        ('mail.downloadProof', 'no-download'), ('mail.downloadProof', None), (CALLS + 'artifactUrl.status', 302),
        (CALLS + 'bad_sig_api.status', 200),
        *(('mail.downloadProof.' + field, value) for field, value in PROOF)],
    'read_only_portal': [
        (CALLS + 'read_only_portal.' + field, value) for field, value in (
            ('status', 403), ('send_disabled', False), ('selected_identity', OLDER), ('selected_identity', ''),
            ('mutation_count', 1), ('mutation_count', None), ('mutation_count', False), ('foreign_download_count', 1),
            ('foreign_download_count', False),
            ('download_ids', [INVOICE, UNRELATED]), ('download_ids', []), ('tenant_invoice_ids', [INVOICE]),
            ('download_proof', DROP), *(('download_proof.' + field, value) for field, value in PROOF))],
    'cross_tenant_run_completed': [
        ('cross.status', 'failed'), ('cross.exitCode', 1), ('cross.exitCode', False), ('cross.errors', ['failed']),
        ('cross.errors', DROP), ('cross.candidateSha', OTHER_SHA), ('cross.runId', 'run-0'), ('cross.runId', DROP)],
    'second_tenant_session': [
        *(('receipt.' + field, value) for field, value in (
            ('schema', 'shared-dev-second-tenant-session/v2'), ('command', 'cleanup'),
            ('evidenceClass', 'offline_test'), ('evidenceClass', DROP), ('expectedSha', OTHER_SHA), ('expectedSha', ''),
            ('outcome', 'failed'), ('outcome', 'unfinished'), ('failure', {'step': 'sign_in', 'code': 'x'}),
            ('failure', DROP), ('tenantCode', 'other'), ('tenantId', TENANT), ('tenantId', None),
            ('tenant', 'unknown'), ('tenant', 'not_touched'), ('member', 'unknown'), ('member', 'not_touched'),
            ('role', 'tenant_admin'), ('commandExitCode', 1), ('commandExitCode', None), ('commandExitCode', False),
            ('completedSteps', []), ('completedSteps', ['deployment', 'recipient', 'command']),
            ('readBack.tenant', False), ('readBack.role', None), ('readBack.billingRead', False), ('readBack', DROP))),
        *((SEEN + 'cross_tenant_session.' + field, value) for field, value in (
            ('status', 401), ('served_sha', OTHER_SHA), ('served_sha', None), ('active', False),
            ('tenant_id', TENANT), ('tenant_id', None), ('roles', ['tenant_admin']), ('roles', None), ('roles', []),
            ('roles', ['tenant_viewer', 'tenant_admin']), ('billing_read', False), ('billing_read', DROP)))],
    'second_tenant_invoices': [
        *((SEEN + 'cross_tenant_invoice_list.' + field, value) for field, value in (
            ('status', 403), ('served_sha', OTHER_SHA), ('own_only', False), ('own_only', DROP),
            ('tenant_invoice_ids', None), ('tenant_invoice_ids', DROP), ('tenant_invoice_ids', ''),
            ('tenant_invoice_ids', ['']), ('tenant_invoice_ids', [None]), ('tenant_invoice_ids', [7]),
            # One invoice listed by both tenants, now or later.
            ('tenant_invoice_ids', [SECOND_INVOICE, OLDER]), ('tenant_invoice_ids', [INVOICE]))),
        (CALLS + 'read_only_portal.tenant_invoice_ids', [INVOICE, OLDER, SECOND_OLDER])],
    'second_tenant_portal': [
        (SEEN + 'wrong_tenant_portal.' + field, value) for field, value in (
            ('status', 200), ('status', 403), ('error_code', None), ('error_code', DROP),
            ('error_code', 'TENANT_CONSOLE_PROXY_PATH_NOT_ALLOWED'), ('served_sha', OTHER_SHA), ('served_sha', DROP),
            ('ui_isolated', False), ('forbidden_resource', OLDER), ('selected_identity', INVOICE),
            ('selected_identity', ''), ('selected_identity', None), ('page_states', ['invoice']),
            ('page_states', ['tenant_invoice_no_data'] * 2), ('mutation_count', 1), ('mutation_count', False),
            ('foreign_download_count', 1), ('foreign_download_count', None),
            ('download_ids', [SECOND_INVOICE, SECOND_OLDER, INVOICE]), ('download_ids', [SECOND_INVOICE]),
            ('tenant_invoice_ids', [SECOND_INVOICE, SECOND_OLDER, INVOICE]), ('tenant_invoice_ids', [SECOND_OLDER]),
            ('tenant_invoice_ids', [*OWN, UNRELATED]), ('tenant_invoice_ids', []))],
    'second_tenant_closed': [
        *((name + '.cleanup.' + field, value) for name in ('receipt', 'closing') for field, value in (
            ('confirmed', False), ('confirmed', 'true'), ('confirmed', DROP), ('member', 'still_active'),
            ('member', 'not_found'), ('member', 'unknown'), ('adminSessions', 'may_be_open'))),
        ('receipt.cleanup.session', 'still_open'), ('receipt.cleanup.session', 'unknown'),
        ('receipt.cleanup.session', 'not_opened'), ('receipt.cleanup', DROP), ('closing.cleanup', DROP),
        *(('closing.' + field, value) for field, value in (
            ('schema', 'other'), ('command', 'run'), ('evidenceClass', 'offline_test'), ('expectedSha', OTHER_SHA),
            ('outcome', 'failed'), ('failure', {'step': 'cleanup', 'code': 'cleanup_not_confirmed'}),
            ('tenantCode', 'other'), ('tenantId', None), ('commandExitCode', 0), ('commandExitCode', DROP)))],
    'restored': [
        ('teardown.success', False), ('teardown.failures', [{'step': 'x', 'code': 'y'}]),
        ('teardown.billing_profile.status', 'failed'), ('teardown.billing_profile.status', 'not_changed'),
        ('teardown.billing_profile.storedBefore', True), ('teardown.billing_profile.storedBefore', DROP),
        ('mail.billingProfile.stored_before', True), ('mail.billingProfile.stored_before', 0),
        ('teardown.approve_account.status', 'not_changed'), ('teardown.approve_account.role', 'tenant_viewer'),
        ('teardown.approve_account.activeSessions', 1), ('teardown.approve_account.activeSessions', None),
        ('teardown.approve_account.activeSessions', False)],
    'sessions_revoked': [
        *(('teardown.sessions.' + key + '.status', status)
          for key in (gate.PRIMARY, gate.READ_ONLY, 'cleanup') for status in ('failed', 'not_issued')),
        ('teardown.sessions.' + gate.READ_ONLY + '.key', gate.PRIMARY), ('teardown.sessions.cleanup.key', 'other'),
        ('teardown.sessions', []), ('teardown.sessions', None), ('teardown.sessions', [None])],
}
# The same page for a tenant that has none, which is what the live run meets.
WRONG_WHEN_EMPTY = [
    (SEEN + 'wrong_tenant_portal.' + field, value) for field, value in (
        ('status', 200), ('error_code', None), ('served_sha', OTHER_SHA), ('ui_isolated', False),
        ('forbidden_resource', OLDER), ('selected_identity', INVOICE), ('selected_identity', ''),
        ('page_states', []), ('page_states', None), ('page_states', [None, None]), ('page_states', ['invoice'] * 2),
        ('page_states', ['tenant_invoice_no_data']), ('page_states', ['tenant_invoice_no_data', None]),
        ('page_states', ['tenant_invoice_filtered_empty'] * 2), ('mutation_count', 1), ('mutation_count', None),
        ('foreign_download_count', 1), ('download_ids', [INVOICE]), ('download_ids', ''), ('download_ids', {}),
        ('tenant_invoice_ids', [INVOICE]),
        ('tenant_invoice_ids', None))]


class HostedGateTest(unittest.TestCase):
    def test_a_complete_run_passes_whether_or_not_the_second_tenant_has_invoices(self):
        for own in ((), (SECOND_INVOICE,), OWN):
            with self.subTest(own=own):
                result = judge(documents(*own))
                self.assertEqual((result['failed_checks'], result['status']), ([], 'passed'))
        no_data = changed(SEEN + 'wrong_tenant_portal.page_states', ['tenant_invoice_no_data'] * 2)
        self.assertEqual(judge(no_data)['status'], 'passed')
        new_account = changed('receipt.member', 'created', changed('receipt.tenant', 'created'))
        self.assertEqual(judge(new_account)['status'], 'passed')

    def test_every_single_wrong_fact_fails_the_check_that_covers_it(self):
        cases = [(check, OWN, case) for check, listed in WRONG.items() for case in listed]
        cases += [('second_tenant_portal', (), case) for case in WRONG_WHEN_EMPTY]
        for check, own, (path, value) in cases:
            with self.subTest(check=check, own=own, path=path, value='(removed)' if value is DROP else value):
                result = judge(changed(path, value, documents(*own)))
                self.assertEqual(result['status'], 'failed')
                self.assertIn(check, result['failed_checks'])

    def test_every_check_has_cases(self):
        names = [check.__name__ for check in gate.build_checks({}, *({} for _ in FILES))]
        self.assertEqual(sorted(names), sorted(WRONG))
        self.assertEqual(judge(dict.fromkeys(FILES, {}))['failed_checks'], names)

    def test_every_recorded_value_has_to_be_of_its_own_type(self):
        """1 == True == 1.0 in Python, so each field gets each look-alike."""
        covering = {}
        for check, listed in WRONG.items():
            for path, _ in listed:
                covering.setdefault(path, set()).add(check)
        # Fields in which a larger number is just as good.
        larger = {'mail.durableHistoryCount', STORED + 'intentional_resend.attemptsCount',
                  'mail.downloadProof.downloadedBytes', CALLS + 'read_only_portal.download_proof.downloadedBytes'}
        seen = dict.fromkeys((int, bool, str), 0)
        for path, value in recorded(documents(*OWN), int, bool, str):
            if type(value) is int:
                wrong = [True, False, float(value), value + 0.5, str(value), [value], -1, -value or -2, float('nan')]
                self.assertEqual(judge(changed(path, value + 1, documents(*OWN)))['status'],
                                 'passed' if path in larger else 'failed', path)
            elif type(value) is bool:
                wrong = [not value, int(value), float(value), str(value).lower(), [value]]
            elif value == SHA:
                wrong = [OTHER_SHA, SHA.upper(), SHA[:12], '', [SHA]]
            else:
                continue
            seen[type(value)] += 1
            for other in (None, DROP, *wrong):
                with self.subTest(path=path, value='(removed)' if other is DROP else other):
                    result = judge(changed(path, other, documents(*OWN)))
                    self.assertEqual(result['status'], 'failed')
                    # Every number, flag and version needs a case in WRONG.
                    self.assertTrue(covering[path] & set(result['failed_checks']))
        # The walk above found the numbers, flags and versions it is about.
        self.assertGreaterEqual((seen[int], seen[bool], seen[str]), (30, 18, 14))

    def test_the_checkout_has_to_be_the_candidate(self):
        for value in (DROP, '', OTHER_SHA, DISPATCH_SHA, SHA.upper(), SHA[:12], f'{SHA}\n'):
            env = {**environment(), 'WORKFLOW_SHA': value}
            if value is DROP:
                del env['WORKFLOW_SHA']
            with self.subTest(checkout=env.get('WORKFLOW_SHA')):
                self.assertEqual(judge(documents(), env)['failed_checks'], ['candidate'])
                result, status = self.run_main(documents(), env)
                self.assertEqual((result.returncode, status['failed_checks']), (1, ['candidate']))
        # Checkout and candidate agree with each other, but not with the evidence.
        moved = {**environment(), 'CANDIDATE_SHA': OTHER_SHA, 'WORKFLOW_SHA': OTHER_SHA}
        self.assertIn('candidate', judge(documents(), moved)['failed_checks'])

    def test_workflow_source_and_base_are_recorded_and_not_compared(self):
        for dispatch, base in itertools.product((SHA, OTHER_SHA, DISPATCH_SHA), repeat=2):
            with self.subTest(dispatch=dispatch, base=base):
                result = judge(documents(), {**environment(), 'DISPATCH_WORKFLOW_SHA': dispatch, 'BASE_SHA': base})
                self.assertEqual([result[name] for name in ('status', 'candidate_sha', 'checkout_sha', 'workflow_sha',
                                                            'base_sha')], ['passed', SHA, SHA, dispatch, base])

    def test_the_workflow_step_binds_the_checkout_that_the_gate_expects(self):
        workflow = (REPO / '.github/workflows/live-invoice-mail-acceptance.yml').read_text()
        script = re.search(r'- name: Bind checkout and base SHAs\n        run: \|\n((?: {10}.*\n)+)', workflow)[1]
        self.assertIn('DISPATCH_WORKFLOW_SHA: ${{ github.workflow_sha }}\n', workflow)
        with tempfile.TemporaryDirectory() as folder:
            base_env = {'PATH': os.environ['PATH'], 'HOME': folder, 'GIT_CONFIG_NOSYSTEM': '1'}

            def git(*args):
                return subprocess.run(['git', '-c', 'user.name=unit', '-c', 'user.email=unit@drts-unit.com', *args],
                                      cwd=folder, env=base_env, text=True, capture_output=True,
                                      check=True).stdout.strip()

            git('init', '-q')
            git('commit', '-q', '--allow-empty', '-m', 'base')
            base = git('rev-parse', 'HEAD')
            git('update-ref', 'refs/remotes/origin/dev', base)
            git('commit', '-q', '--allow-empty', '-m', 'candidate')
            head = git('rev-parse', 'HEAD')

            def bound(candidate):
                written = Path(folder) / 'github-env'
                written.write_text('')
                result = subprocess.run(['bash', '-e', '-c', textwrap.dedent(script)], cwd=folder, capture_output=True,
                                        env={**base_env, 'CANDIDATE_SHA': candidate, 'GITHUB_ENV': str(written)})
                env = {**environment(), 'CANDIDATE_SHA': candidate}
                del env['WORKFLOW_SHA'], env['BASE_SHA']
                env.update(line.split('=', 1) for line in written.read_text().splitlines())
                evidence = json.loads(json.dumps(documents()).replace(SHA, candidate))
                return result.returncode, judge(evidence, env)

            code, result = bound(head)
            self.assertEqual((code, result['failed_checks'], result['checkout_sha'], result['base_sha'],
                              result['workflow_sha']), (0, [], head, base, DISPATCH_SHA))
            # Another commit is checked out: the step stops, and so does the gate.
            code, result = bound(base)
            self.assertNotEqual(code, 0)
            self.assertEqual((result['failed_checks'], result['checkout_sha']), (['candidate'], None))

    def test_one_delivery_keeps_one_number_of_attempts(self):
        fields = [STORED + name for name in ('idempotent_retry.initialAttemptsCount',
                                             'idempotent_retry.afterRetryAttemptsCount', 'first_send.attemptsCount')]
        for counts in itertools.product((1, 2), repeat=3):
            # The intentional resend is a delivery of its own, with its own number.
            for resend in (1, 2, 3):
                with self.subTest(counts=counts, resend=resend):
                    evidence = changed(STORED + 'intentional_resend.attemptsCount', resend)
                    for path, count in zip(fields, counts):
                        evidence = changed(path, count, evidence)
                    self.assertEqual(judge(evidence)['failed_checks'],
                                     [] if len(set(counts)) == 1 else ['idempotent_retry'])

    def test_earlier_deliveries_are_fine_but_every_one_is_counted(self):
        for count in (3, 4, 20):
            self.assertEqual(judge(changed('mail.durableHistoryCount', count))['status'], 'passed')
        for count, failed in ((3, ['durable_history']), (4, []), (20, [])):
            with self.subTest(count=count):
                evidence = changed('mail.durableHistoryCount', count)
                evidence['mail']['durableDeliveries'].append(accepted('earlier_run', UNRELATED, 'key-0'))
                self.assertEqual(judge(evidence)['failed_checks'], failed)

    def test_a_repeated_entry_cannot_hide_a_bad_one(self):
        for file, name in (('mail', 'httpCalls'), ('mail', 'durableDeliveries'), ('cross', 'httpCalls')):
            for index, original in enumerate(documents()[file][name]):
                for again in ({}, {'status': 500}, {'attemptsCount': 2}):
                    with self.subTest(name=name, entry=original.get('scenario') or original['path'], again=again):
                        evidence = documents()
                        evidence[file][name].insert(index, {**original, **again})
                        self.assertEqual(judge(evidence)['status'], 'failed')
        # Nor may a delivery of this run be described again under another name.
        for original in documents()['mail']['durableDeliveries']:
            with self.subTest(renamed=original['scenario']):
                evidence = documents()
                evidence['mail']['durableDeliveries'].append({**original, 'scenario': 'earlier_run'})
                self.assertEqual(judge(evidence)['failed_checks'], ['durable_history'])

    def test_identifiers_follow_the_run_not_the_configuration_or_one_file(self):
        """Every file rewritten to another invoice still has to match the rest."""
        text = json.dumps(documents()['mail']).replace(INVOICE, UNRELATED)
        self.assertEqual(judge({**documents(), 'mail': json.loads(text)})['status'], 'failed')
        everywhere = json.loads(json.dumps(documents()).replace(INVOICE, 'invoice-' + UNRELATED))
        self.assertEqual(judge(everywhere)['status'], 'passed')
        for name in ('DRTS_LIVE_MAIL_TEST_TENANT_ID', 'DRTS_LIVE_MAIL_TENANT_ACTOR_ID', 'DEV_TENANT_CONSOLE_ORIGIN',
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
                # Everybody names one other tenant, or the primary tenant is the second one.
                ('second_tenant_session', SECOND, UNRELATED), ('second_tenant_closed', SECOND, UNRELATED),
                ('second_tenant_session', TENANT, SECOND), ('sessions', TENANT, ''), ('selected_invoices', TENANT, ''),
                ('read_only_account', VIEWER, OTHER_ACTOR), ('selected_invoices', INVOICE, 'latest'),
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
            ('second_tenant_portal', {
                SEEN + 'cross_tenant_invoice_list.tenant_invoice_ids': [INVOICE],
                **{SEEN + 'wrong_tenant_portal.' + field: value for field, value in (
                    ('tenant_invoice_ids', [INVOICE]), ('download_ids', [INVOICE]), ('selected_identity', INVOICE),
                    ('page_states', ['invoice'] * 2))}}),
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

    def test_a_failed_second_login_keeps_the_verdict_on_the_primary_tenant(self):
        """The mail, mailbox and download results stay readable; the run fails."""
        evidence = {**documents(), 'cross': {}}
        evidence['receipt'].update(outcome='failed', failure={'step': 'sign_in', 'code': 'sign_in_refused'},
                                   commandExitCode=None, completedSteps=['deployment', 'recipient', 'tenant', 'member',
                                                                         'mail', 'password'],
                                   readBack=None)
        evidence['receipt']['cleanup']['session'] = 'not_opened'
        for closing in (evidence['closing'], {}):
            result = judge({**evidence, 'closing': closing}, {**environment(), 'CROSS_TENANT_OUTCOME': 'failure'})
            self.assertEqual((result['status'], result['failed_checks']), ('failed', [
                'workflow_steps', 'cross_tenant_run_completed', 'second_tenant_session', 'second_tenant_invoices',
                'second_tenant_portal', 'second_tenant_closed']))

    def test_no_second_tenant_result_ever_changes_a_primary_check(self):
        nothing = dict.fromkeys(('cross', 'receipt', 'closing'), {})
        failed = judge({**documents(), **nothing})['failed_checks']
        self.assertEqual(sorted([*failed, *PRIMARY_CHECKS]), sorted(WRONG))
        # And the other way round: a perfect second tenant repairs nothing.
        failed = judge({**dict.fromkeys(FILES, {}), **other_tenant()})['failed_checks']
        self.assertEqual(set(PRIMARY_CHECKS) - set(failed), set())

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

        dates = ('2026-02-30T19:00:00.000Z', '2026-10-07T19:00:00Z', '2026-10-07', '2026-W41-3', '2026-10-07T19:00:00',
                 'invalid', '', None)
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

    def run_main(self, evidence, env=None):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder) / '.artifacts/live-invoice-mail-acceptance'
            for name, value in evidence.items():
                path = {'cross': directory / 'evidence-cross-tenant.json',
                        'receipt': directory.parent / 'shared-dev-second-tenant/receipt.json',
                        'closing': directory.parent / 'shared-dev-second-tenant/cleanup.json'}.get(
                            name, directory / f'evidence-{name}.json')
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(value if isinstance(value, str) else json.dumps(value))
            result = subprocess.run([sys.executable, str(ROOT / 'gate-evidence.py')], cwd=folder, text=True,
                                    capture_output=True, env={'PATH': os.environ['PATH'], **(env or environment())})
            return result, json.loads((directory / 'run-status.json').read_text())

    def test_command_reads_every_file_and_writes_the_verdict(self):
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
        evidence['mail'][private] = evidence['cross'][private] = evidence['receipt']['failure'] = private
        result, status = self.run_main(evidence)
        self.assertEqual(result.returncode, 1)
        self.assertNotIn(private, result.stdout + result.stderr + json.dumps(status))
        self.assertIn('Failed checks: bootstrap_completed, browser_run_completed, second_tenant_session\n', result.stdout)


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
