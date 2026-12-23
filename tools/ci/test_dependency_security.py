import unittest
from unittest.mock import patch, MagicMock, mock_open
import contextlib
import io
import json
import sys
import copy
import tempfile
from pathlib import Path

# Add the directory containing this file to sys.path so we can import dependency_security
sys.path.insert(0, str(Path(__file__).resolve().parent))
import dependency_security


class TestVerifiedDeepmergeMitigation(unittest.TestCase):
    def setUp(self):
        self.root = Path(__file__).resolve().parents[2]
        # GHSA-gcqx-w48m-w2h4 was withdrawn on 2026-11-16, so the manifest no longer
        # lists it. The gate verifies the patch on every run regardless, and still
        # demands the verified_patch condition if the advisory ever returns.
        self.exception = {
            'advisory_id': '1243505', 'module_name': 'deepmerge',
            'expires_at': '2099-01-01T00:00:00Z', 'versions': ['4.3.1'],
            'paths': ['apps__driver-app>expo>@expo/config>deepmerge'],
            'verified_patch': dependency_security.DEEPMERGE_MITIGATION,
        }
        self.audit = {'advisories': {'1243505': {
            'module_name': 'deepmerge', 'severity': 'low', 'title': 'prototype poisoning',
            'findings': [{'version': '4.3.1', 'paths': self.exception['paths']}],
        }}}

    def run_main(self, exception=None, audit=None, verification_error=None, manifest=None):
        # Only the audit transport and Node verification boundary are mocked.
        # Real installed Node verification has separate dependency-security TS tests.
        if manifest is None:
            manifest = [self.exception if exception is None else exception]
        with patch.object(dependency_security, 'run_audit', return_value=audit or self.audit), \
                patch('builtins.open', mock_open(read_data=json.dumps(manifest))), \
                patch.object(dependency_security, 'verify_deepmerge_patch',
                             side_effect=verification_error) as verify:
            with self.assertRaises(SystemExit) as result:
                dependency_security.main()
            for call in verify.call_args_list:
                self.assertEqual(call.args, (self.root,))
            return result.exception.code, verify.call_count

    def test_verified_patch_required_and_invoked(self):
        self.assertEqual(self.run_main(), (0, 1))
        for value in [None, 'unknown-patch']:
            exc = dict(self.exception, verified_patch=value)
            self.assertEqual(self.run_main(exc), (1, 1))
        exc = dict(self.exception)
        del exc['verified_patch']
        self.assertEqual(self.run_main(exc), (1, 1))
        # A clean audit leaves only the condition itself to reject these.
        for changes in [{'module_name': 'another-module'}, {'versions': ['4.3.2']},
                        {'versions': ['4.3.1', '4.3.2']}, {'verified_patch': None}]:
            with self.subTest(changes=changes):
                self.assertEqual(self.run_main(
                    dict(self.exception, **changes), audit={'advisories': {}}), (1, 1))

    def test_verification_errors_fail_closed(self):
        for error in [ValueError('tampered'), FileNotFoundError('missing'),
                      dependency_security.subprocess.TimeoutExpired('node', 30)]:
            with self.subTest(error=error):
                self.assertEqual(self.run_main(verification_error=error), (1, 1))

    def test_empty_manifest_still_verifies_patch_once(self):
        clean = {'advisories': {}}
        self.assertEqual(self.run_main(audit=clean, manifest=[]), (0, 1))
        for error in [ValueError('tampered'), FileNotFoundError('missing'),
                      dependency_security.subprocess.TimeoutExpired('node', 30)]:
            with self.subTest(error=error):
                self.assertEqual(self.run_main(
                    audit=clean, manifest=[], verification_error=error), (1, 1))

    def test_empty_manifest_rejects_patch_that_differs_from_the_reviewed_hash(self):
        # The real verifier runs here. It stops at the hash, before it needs Node.
        output = io.StringIO()
        with patch.object(dependency_security, 'run_audit', return_value={'advisories': {}}), \
                patch('builtins.open', mock_open(read_data='[]')), \
                patch.object(dependency_security, 'DEEPMERGE_PATCH_SHA256', '0' * 64), \
                contextlib.redirect_stdout(output):
            with self.assertRaises(SystemExit) as result:
                dependency_security.main()
        self.assertEqual(result.exception.code, 1)
        self.assertIn('deepmerge patch integrity mismatch', output.getvalue())

    def test_changed_audit_version_path_and_module_rejected(self):
        for field, value in [('version', '4.3.2'), ('paths', ['new>deepmerge'])]:
            report = copy.deepcopy(self.audit)
            report['advisories']['1243505']['findings'][0][field] = value
            self.assertEqual(self.run_main(audit=report), (1, 1))
        report = copy.deepcopy(self.audit)
        report['advisories']['1243505']['module_name'] = 'another-module'
        self.assertEqual(self.run_main(audit=report), (1, 1))

    def test_expiry_and_unsupported_patch_condition_rejected(self):
        self.assertEqual(self.run_main(dict(self.exception, expires_at='2020-01-01T00:00:00Z')), (1, 1))
        self.assertEqual(self.run_main(dict(self.exception, advisory_id='other')), (1, 1))

    def test_reviewed_manifest_and_lock_binding(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            paths = ['package.json', 'pnpm-lock.yaml', dependency_security.DEEPMERGE_PATCH]
            originals = {name: (self.root / name).read_bytes() for name in paths}

            def restore():
                for name, data in originals.items():
                    (root / name).parent.mkdir(parents=True, exist_ok=True)
                    (root / name).write_bytes(data)

            restore()
            with patch.object(dependency_security.subprocess, 'run') as node:
                node.return_value = MagicMock(returncode=0, stdout='verified')
                dependency_security.verify_deepmerge_patch(root)
                self.assertEqual(node.call_args.args[0][:2], ['node', '-e'])
                node.reset_mock()
                mutations = [
                    (dependency_security.DEEPMERGE_PATCH, lambda text: text + '\n'),
                    ('package.json', lambda text: text.replace('"deepmerge@4.3.1"', '"deepmerge@4.3.2"')),
                    ('package.json', lambda text: text.replace(dependency_security.DEEPMERGE_PATCH, 'wrong.patch')),
                    ('pnpm-lock.yaml', lambda text: text.replace(dependency_security.DEEPMERGE_PATCH_SHA256, '0' * 64)),
                    ('pnpm-lock.yaml', lambda text: text.replace(dependency_security.DEEPMERGE_PATCH, 'wrong.patch')),
                    ('pnpm-lock.yaml', lambda text: text.replace('deepmerge: 4.3.1(patch_hash=', 'deepmerge: 4.3.2(patch_hash=')),
                    ('pnpm-lock.yaml', lambda text: text + '\n      deepmerge: 4.3.1\n'),
                    ('pnpm-lock.yaml', lambda text: text + '\n      "deepmerge": 4.3.1\n'),
                    ('pnpm-lock.yaml', lambda text: text + '\npatchedDependencies:\n'),
                ]
                for name, mutate in mutations:
                    with self.subTest(name=name, mutation=mutate):
                        restore()
                        target = root / name
                        target.write_text(mutate(target.read_text()))
                        with self.assertRaises(ValueError):
                            dependency_security.verify_deepmerge_patch(root)
                        node.assert_not_called()
                restore()
                (root / dependency_security.DEEPMERGE_PATCH).unlink()
                with self.assertRaises(FileNotFoundError):
                    dependency_security.verify_deepmerge_patch(root)
                node.assert_not_called()

class TestReviewedExceptionManifest(unittest.TestCase):
    """Run the real gate matching against every entry of the real manifest."""

    # The manifest can be empty. This entry keeps every rejection below exercised.
    FIXTURE = {
        'advisory_id': '123', 'module_name': 'expo', 'expires_at': '2099-01-01T00:00:00Z',
        'versions': ['1.0.0'], 'paths': ['apps__driver-app>expo'],
    }

    def setUp(self):
        manifest = Path(__file__).resolve().parent / 'dependency-security-exceptions.json'
        self.manifest = json.loads(manifest.read_text())
        # Pin expiry so these matching checks do not start failing with the calendar.
        self.exceptions = [dict(exc, expires_at='2099-01-01T00:00:00Z')
                           for exc in self.manifest + [self.FIXTURE]]
        self.audit = {'advisories': {exc['advisory_id']: {
            'module_name': exc['module_name'], 'severity': 'high', 'title': 'fixture',
            'findings': [{'version': version, 'paths': list(exc['paths'])}
                         for version in exc['versions']],
        } for exc in self.exceptions}}

    def run_main(self, exceptions=None, audit=None):
        # Only the audit transport, the manifest file read and the installed patch
        # verification are mocked. The CI job running this file installs nothing.
        output = io.StringIO()
        with patch.object(dependency_security, 'verify_deepmerge_patch'), \
                patch.object(dependency_security, 'run_audit', return_value=audit or self.audit), \
                patch('builtins.open', mock_open(read_data=json.dumps(
                    self.exceptions if exceptions is None else exceptions))), \
                contextlib.redirect_stdout(output):
            with self.assertRaises(SystemExit) as result:
                dependency_security.main()
        return result.exception.code, output.getvalue()

    def test_exact_matches_accepted(self):
        self.assertEqual(self.run_main()[0], 0)

    def test_empty_manifest_accepts_only_a_clean_audit(self):
        self.assertEqual(self.run_main([], {'advisories': {}})[0], 0)
        code, output = self.run_main([])
        self.assertEqual(code, 1)
        self.assertIn('No exception found', output)

    def test_image_size_is_no_longer_excepted(self):
        # Metro 0.83.8 dropped image-size, so its return must fail the gate.
        for advisory in ('1239765', '1239766'):
            with self.subTest(advisory=advisory):
                code, output = self.run_main(self.manifest, {'advisories': {advisory: {
                    'module_name': 'image-size', 'severity': 'high', 'title': 'fixture',
                    'findings': [{'version': '1.2.1', 'paths': [
                        'apps__driver-app>expo>@expo/metro>metro>image-size']}],
                }}})
                self.assertEqual(code, 1)
                self.assertIn(f'ID: {advisory} (image-size)', output)

    def test_unlisted_advisory_rejected(self):
        for exc in self.exceptions:
            with self.subTest(advisory=exc['advisory_id']):
                code, output = self.run_main([e for e in self.exceptions if e is not exc])
                self.assertEqual(code, 1)
                self.assertIn(f"ID: {exc['advisory_id']} ({exc['module_name']})", output)
                self.assertIn('No exception found', output)

    def test_expired_exception_rejected(self):
        for exc in self.exceptions:
            with self.subTest(advisory=exc['advisory_id']):
                code, output = self.run_main([
                    dict(e, expires_at='2020-01-01T00:00:00Z') if e is exc else e
                    for e in self.exceptions])
                self.assertEqual(code, 1)
                self.assertIn(f"Exception for advisory {exc['advisory_id']} has expired!", output)

    def test_changed_version_or_path_rejected(self):
        for exc in self.exceptions:
            for field, value, message in [
                    ('version', '0.0.0-unreviewed', 'Version 0.0.0-unreviewed is not excepted'),
                    ('paths', exc['paths'] + ['apps__api>unreviewed'],
                     'Path apps__api>unreviewed is not excepted')]:
                with self.subTest(advisory=exc['advisory_id'], field=field):
                    audit = copy.deepcopy(self.audit)
                    audit['advisories'][exc['advisory_id']]['findings'][0][field] = value
                    code, output = self.run_main(audit=audit)
                    self.assertEqual(code, 1)
                    self.assertIn(message, output)


class TestFailClosed(unittest.TestCase):
    """Each rejection must come from its own check, not from a later one."""

    EXCEPTION = {
        'advisory_id': '123', 'module_name': 'expo', 'expires_at': '2099-01-01T00:00:00Z',
        'versions': ['1.0.0'], 'paths': ['apps__driver-app>expo'],
    }

    def report(self, high=1, **changes):
        """An otherwise acceptable audit report, so only the changed field can fail."""
        advisories = {'123': {
            'module_name': 'expo', 'severity': 'high', 'title': 'fixture',
            'findings': [{'version': '1.0.0', 'paths': ['apps__driver-app>expo']}],
        }} if high else {}
        counts = {'info': 0, 'low': 0, 'moderate': 0, 'high': high, 'critical': 0}
        return dict({'advisories': advisories, 'metadata': {'vulnerabilities': counts}}, **changes)

    def run_main(self, stdout, returncode=1, exceptions=None):
        # Only the pnpm subprocess, the manifest file read and the installed patch
        # verification are mocked, so the last one cannot cause a rejection here.
        output = io.StringIO()
        with patch.object(dependency_security, 'verify_deepmerge_patch'), \
                patch.object(dependency_security.subprocess, 'run', return_value=MagicMock(
                stdout=stdout if isinstance(stdout, str) else json.dumps(stdout),
                stderr='', returncode=returncode)), \
                patch('builtins.open', mock_open(read_data=json.dumps(
                    [self.EXCEPTION] if exceptions is None else exceptions))), \
                contextlib.redirect_stdout(output):
            with self.assertRaises(SystemExit) as result:
                dependency_security.main()
        return result.exception.code, output.getvalue()

    def assert_rejected(self, message, *args, **kwargs):
        with self.subTest(message=message):
            code, output = self.run_main(*args, **kwargs)
            self.assertEqual(code, 1)
            # Last line: the gate stopped at this check instead of falling through.
            self.assertIn(message, output.strip().splitlines()[-1])

    def test_unmodified_fixture_accepted(self):
        self.assertEqual(self.run_main(self.report())[0], 0)
        self.assertEqual(self.run_main(self.report(high=0), 0)[0], 0)

    def test_audit_service_failure_rejected(self):
        error = {'code': 'ERR_PNPM_AUDIT_BAD_RESPONSE', 'message': 'registry unavailable'}
        for returncode, high in [(0, 0), (1, 1)]:
            self.assert_rejected('returned an operational error',
                                 self.report(high=high, error=error), returncode)
        self.assert_rejected('unexpected exit code: 2', self.report(), 2)
        # Unparsable output is reported as "Failed to parse", then the exit code.
        self.assert_rejected('Exit code: 1', '', 1)

    def test_malformed_audit_report_rejected(self):
        self.assert_rejected('report: not an object', [])
        self.assert_rejected('missing advisories and metadata', {})
        self.assert_rejected('metadata is not an object', self.report(metadata=[]))
        self.assert_rejected('advisories is not an object', self.report(advisories=[]))
        self.assert_rejected('no advisories found to evaluate', self.report(advisories={}))
        self.assert_rejected('metadata indicates no vulnerabilities', self.report(high=0))
        self.assert_rejected('advisories are present', self.report(
            high=0, advisories=self.report()['advisories']), 0)

    def test_malformed_exception_rejected(self):
        self.assert_rejected('must be an object', self.report(), exceptions=['123'])
        for key in self.EXCEPTION:
            exc = {k: v for k, v in self.EXCEPTION.items() if k != key}
            self.assert_rejected(f"missing required keys {{'{key}'}}", self.report(), exceptions=[exc])
        for changes, message in [
                ({'versions': []}, 'versions must be a non-empty list'),
                ({'versions': '1.0.0'}, 'versions must be a non-empty list'),
                ({'paths': []}, 'paths must be a non-empty list'),
                ({'paths': 'apps__driver-app>expo'}, 'paths must be a non-empty list'),
                ({'expires_at': 'next year'}, 'Invalid expires_at format'),
                ({'verified_patch': 'unknown-patch'}, 'Unsupported verified_patch condition')]:
            self.assert_rejected(message, self.report(), exceptions=[dict(self.EXCEPTION, **changes)])
        self.assert_rejected('Duplicate exception', self.report(), exceptions=[self.EXCEPTION] * 2)


class TestDependencySecurity(unittest.TestCase):
    def setUp(self):
        # These cases replace subprocess.run and Path, which verification also uses.
        verification = patch.object(dependency_security, 'verify_deepmerge_patch')
        verification.start()
        self.addCleanup(verification.stop)

    @patch('dependency_security.subprocess.run')
    @patch('dependency_security.Path')
    def test_no_vulnerabilities(self, mock_path, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({"advisories": {}, "metadata": {"vulnerabilities": {"info": 0, "low": 0, "moderate": 0, "high": 0, "critical": 0}}})
        mock_result.returncode = 0
        mock_run.return_value = mock_result
        
        mock_file = MagicMock()
        mock_file.exists.return_value = True
        mock_path.return_value.parent.__truediv__.return_value = mock_file
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            with patch('builtins.open', mock_open(read_data="[]")):
                try:
                    dependency_security.main()
                except SystemExit:
                    pass
                mock_exit.assert_called_with(0)

    @patch('dependency_security.subprocess.run')
    @patch('dependency_security.Path')
    def test_ignored_mobile_vulnerabilities(self, mock_path, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({"metadata": {"vulnerabilities": {"info": 0, "low": 0, "moderate": 0, "high": 1, "critical": 0}}, 
            "advisories": {
                "123": {
                    "module_name": "expo",
                    "severity": "high",
                    "title": "Some expo vulnerability",
                    "findings": [
                        {"version": "1.0.0", "paths": ["apps__driver-app>expo"]}
                    ]
                }
            }
        })
        mock_result.returncode = 1
        mock_run.return_value = mock_result
        
        mock_file = MagicMock()
        mock_file.exists.return_value = True
        mock_path.return_value.parent.__truediv__.return_value = mock_file
        
        exceptions = [
            {
                "advisory_id": "123",
                "module_name": "expo",
                "expires_at": "2099-01-01T00:00:00Z",
                "versions": ["1.0.0"],
                "paths": ["apps__driver-app>expo"]
            }
        ]
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            with patch('builtins.open', mock_open(read_data=json.dumps(exceptions))):
                try:
                    dependency_security.main()
                except SystemExit:
                    pass
                mock_exit.assert_called_with(0)
            
    @patch('dependency_security.subprocess.run')
    @patch('dependency_security.Path')
    def test_unexcepted_vulnerability(self, mock_path, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({"metadata": {"vulnerabilities": {"info": 0, "low": 0, "moderate": 0, "high": 1, "critical": 0}}, 
            "advisories": {
                "456": {
                    "module_name": "some-server-lib",
                    "severity": "critical",
                    "title": "Remote code execution",
                    "findings": [
                        {"version": "2.0.0", "paths": ["apps__api>some-server-lib"]}
                    ]
                }
            }
        })
        mock_result.returncode = 1
        mock_run.return_value = mock_result
        
        mock_file = MagicMock()
        mock_file.exists.return_value = True
        mock_path.return_value.parent.__truediv__.return_value = mock_file
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            with patch('builtins.open', mock_open(read_data="[]")):
                try:
                    dependency_security.main()
                except SystemExit:
                    pass
                mock_exit.assert_called_with(1)

    @patch('dependency_security.subprocess.run')
    def test_error_json(self, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({
            "error": {
                "code": "ERR_PNPM_AUDIT_BAD_RESPONSE",
                "message": "registry unavailable"
            }
        })
        mock_result.returncode = 1
        mock_run.return_value = mock_result
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            try:
                dependency_security.main()
            except SystemExit:
                pass
            mock_exit.assert_called_with(1)

    @patch('dependency_security.subprocess.run')
    def test_malformed_report(self, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({"unexpected": "format"})
        mock_result.returncode = 1
        mock_run.return_value = mock_result
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            try:
                dependency_security.main()
            except SystemExit:
                pass
            mock_exit.assert_called_with(1)

    @patch('dependency_security.subprocess.run')
    def test_unexpected_exit_status_json_decode_error(self, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = "Not JSON"
        mock_result.returncode = 2
        mock_run.return_value = mock_result
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            try:
                dependency_security.main()
            except SystemExit:
                pass
            mock_exit.assert_called_with(1)
            
    @patch('dependency_security.subprocess.run')
    @patch('dependency_security.Path')
    def test_changed_version_reject(self, mock_path, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({"metadata": {"vulnerabilities": {"info": 0, "low": 0, "moderate": 0, "high": 1, "critical": 0}}, 
            "advisories": {
                "123": {
                    "module_name": "expo",
                    "severity": "high",
                    "title": "Some expo vulnerability",
                    "findings": [
                        {"version": "2.0.0", "paths": ["apps__driver-app>expo"]}
                    ]
                }
            }
        })
        mock_result.returncode = 1
        mock_run.return_value = mock_result
        
        mock_file = MagicMock()
        mock_file.exists.return_value = True
        mock_path.return_value.parent.__truediv__.return_value = mock_file
        
        # Exception is for version 1.0.0 only
        exceptions = [
            {
                "advisory_id": "123",
                "module_name": "expo",
                "expires_at": "2099-01-01T00:00:00Z",
                "versions": ["1.0.0"],
                "paths": ["apps__driver-app>expo"]
            }
        ]
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            with patch('builtins.open', mock_open(read_data=json.dumps(exceptions))):
                try:
                    dependency_security.main()
                except SystemExit:
                    pass
                mock_exit.assert_called_with(1)

    @patch('dependency_security.subprocess.run')
    @patch('dependency_security.Path')
    def test_expired_exception(self, mock_path, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({"metadata": {"vulnerabilities": {"info": 0, "low": 0, "moderate": 0, "high": 1, "critical": 0}}, "advisories": {
            "123": {
                "module_name": "expo",
                "severity": "high",
                "title": "Some expo vulnerability",
                "findings": [
                    {"version": "1.0.0", "paths": ["apps__driver-app>expo"]}
                ]
            }
        }})
        mock_result.returncode = 1
        mock_run.return_value = mock_result
        
        mock_file = MagicMock()
        mock_file.exists.return_value = True
        mock_path.return_value.parent.__truediv__.return_value = mock_file
        
        exceptions = [
            {
                "advisory_id": "123",
                "module_name": "expo",
                "expires_at": "2020-01-01T00:00:00Z",
                "versions": ["1.0.0"],
                "paths": ["apps__driver-app>expo"]
            }
        ]
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            with patch('builtins.open', mock_open(read_data=json.dumps(exceptions))):
                try:
                    dependency_security.main()
                except SystemExit:
                    pass
                mock_exit.assert_called_with(1)


    @patch('dependency_security.subprocess.run')
    def test_rc0_metadata_empty(self, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({"metadata":{}})
        mock_result.returncode = 0
        mock_run.return_value = mock_result
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            try:
                dependency_security.main()
            except SystemExit:
                pass
            mock_exit.assert_called_with(1)

    @patch('dependency_security.subprocess.run')
    def test_rc0_metadata_vulnerabilities(self, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({"metadata":{"vulnerabilities":{"info":0,"low":0,"moderate":0,"high":1,"critical":0}}})
        mock_result.returncode = 0
        mock_run.return_value = mock_result
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            try:
                dependency_security.main()
            except SystemExit:
                pass
            mock_exit.assert_called_with(1)

    @patch('dependency_security.subprocess.run')
    def test_rc0_advisories_empty_vulnerabilities(self, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({"advisories":{},"metadata":{"vulnerabilities":{"info":0,"low":0,"moderate":0,"high":1,"critical":0}}})
        mock_result.returncode = 0
        mock_run.return_value = mock_result
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            try:
                dependency_security.main()
            except SystemExit:
                pass
            mock_exit.assert_called_with(1)

    @patch('dependency_security.subprocess.run')
    @patch('dependency_security.Path')
    def test_rc1_known_advisory_empty_findings(self, mock_path, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({
            "advisories": {
                "1119441": {
                    "module_name": "uuid",
                    "severity": "critical",
                    "title": "review probe",
                    "findings": []
                }
            },
            "metadata": {"vulnerabilities": {"info": 0, "low": 0, "moderate": 0, "high": 0, "critical": 1}}
        })
        mock_result.returncode = 1
        mock_run.return_value = mock_result
        
        mock_file = MagicMock()
        mock_file.exists.return_value = True
        mock_path.return_value.parent.__truediv__.return_value = mock_file
        
        exceptions = [{
            "advisory_id": "1119441",
            "module_name": "uuid",
            "expires_at": "2099-01-01T00:00:00Z",
            "versions": ["8.3.2"],
            "paths": ["apps__api>uuid"]
        }]
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            with patch('builtins.open', mock_open(read_data=json.dumps(exceptions))):
                try:
                    dependency_security.main()
                except SystemExit:
                    pass
                mock_exit.assert_called_with(1)

    @patch('dependency_security.subprocess.run')
    @patch('dependency_security.Path')
    def test_rc1_known_advisory_empty_paths(self, mock_path, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({
            "advisories": {
                "1119441": {
                    "module_name": "uuid",
                    "severity": "critical",
                    "title": "review probe",
                    "findings": [{"version": "8.3.2", "paths": []}]
                }
            },
            "metadata": {"vulnerabilities": {"info": 0, "low": 0, "moderate": 0, "high": 0, "critical": 1}}
        })
        mock_result.returncode = 1
        mock_run.return_value = mock_result
        
        mock_file = MagicMock()
        mock_file.exists.return_value = True
        mock_path.return_value.parent.__truediv__.return_value = mock_file
        
        exceptions = [{
            "advisory_id": "1119441",
            "module_name": "uuid",
            "expires_at": "2099-01-01T00:00:00Z",
            "versions": ["8.3.2"],
            "paths": ["apps__api>uuid"]
        }]
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            with patch('builtins.open', mock_open(read_data=json.dumps(exceptions))):
                try:
                    dependency_security.main()
                except SystemExit:
                    pass
                mock_exit.assert_called_with(1)

    @patch('dependency_security.subprocess.run')
    @patch('dependency_security.Path')
    def test_rc1_known_advisory_string_paths(self, mock_path, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({
            "advisories": {
                "1119441": {
                    "module_name": "uuid",
                    "severity": "critical",
                    "title": "review probe",
                    "findings": [{"version": "8.3.2", "paths": ""}]
                }
            },
            "metadata": {"vulnerabilities": {"info": 0, "low": 0, "moderate": 0, "high": 0, "critical": 1}}
        })
        mock_result.returncode = 1
        mock_run.return_value = mock_result
        
        mock_file = MagicMock()
        mock_file.exists.return_value = True
        mock_path.return_value.parent.__truediv__.return_value = mock_file
        
        exceptions = [{
            "advisory_id": "1119441",
            "module_name": "uuid",
            "expires_at": "2099-01-01T00:00:00Z",
            "versions": ["8.3.2"],
            "paths": ["apps__api>uuid"]
        }]
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            with patch('builtins.open', mock_open(read_data=json.dumps(exceptions))):
                try:
                    dependency_security.main()
                except SystemExit:
                    pass
                mock_exit.assert_called_with(1)


    @patch('dependency_security.subprocess.run')
    def test_rc0_metadata_vulnerabilities_empty(self, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({"metadata": {"vulnerabilities": {}}})
        mock_result.returncode = 0
        mock_run.return_value = mock_result
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            try:
                dependency_security.main()
            except SystemExit:
                pass
            mock_exit.assert_called_with(1)

    @patch('dependency_security.subprocess.run')
    def test_rc0_metadata_vulnerabilities_missing_counter(self, mock_run):
        mock_result = MagicMock()
        mock_result.stdout = json.dumps({"metadata": {"vulnerabilities": {"info": 0, "low": 0, "moderate": 0, "high": 0}}})
        mock_result.returncode = 0
        mock_run.return_value = mock_result
        
        with patch('sys.exit', side_effect=SystemExit) as mock_exit:
            try:
                dependency_security.main()
            except SystemExit:
                pass
            mock_exit.assert_called_with(1)

    @patch('dependency_security.subprocess.run')
    def test_rc0_metadata_vulnerabilities_invalid_numeric(self, mock_run):
        invalid_counts = [
            {"info": 0, "low": 0, "moderate": 0, "high": -1, "critical": 0},
            {"info": 0, "low": 0, "moderate": 0, "high": 1.5, "critical": 0},
            {"info": 0, "low": 0, "moderate": 0, "high": True, "critical": 0},
            {"info": 0, "low": 0, "moderate": 0, "high": "0", "critical": 0}
        ]
        
        for counts in invalid_counts:
            mock_result = MagicMock()
            mock_result.stdout = json.dumps({"metadata": {"vulnerabilities": counts}})
            mock_result.returncode = 0
            mock_run.return_value = mock_result
            
            with patch('sys.exit', side_effect=SystemExit) as mock_exit:
                try:
                    dependency_security.main()
                except SystemExit:
                    pass
                mock_exit.assert_called_with(1)

if __name__ == '__main__':
    unittest.main()
