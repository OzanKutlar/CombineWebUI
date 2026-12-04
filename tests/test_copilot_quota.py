import asyncio
import importlib
import importlib.util
import json
import unittest
from unittest import mock

from src.copilot_quota import headline_id, normalize_quota, normalize_snapshot
from src.utils import HTTPError

HAS_FASTAPI = importlib.util.find_spec('fastapi') is not None
PAIRED_URL = 'http://localhost:4141/v1'


def snapshot(entitlement, remaining, has_quota=True, unlimited=False, used=0):
    return {'entitlement': entitlement, 'remaining': remaining, 'has_quota': has_quota,
            'unlimited': unlimited, 'credits_used': used, 'overage_count': 0,
            'overage_permitted': False, 'token_based_billing': True, 'quota_reset_at': 0}


# The shape copilot-api returned on a Free plan in December 2026, with the
# account fields removed.
FREE_PLAN = {
    'copilot_plan': 'individual',
    'token_based_billing': True,
    'quota_reset_date': '2027-01-01',
    'quota_reset_date_utc': '2027-01-01T00:00:00.000Z',
    'quota_snapshots': {
        'chat': snapshot(200, 200),
        'completions': snapshot(2000, 2000),
        'premium_interactions': snapshot(0, 0, has_quota=False),
    },
}


def paid_plan(remaining=1240, used=260):
    """A plan with AI credits. Synthetic: built from the Free shape, not captured."""
    data = json.loads(json.dumps(FREE_PLAN))
    data['quota_snapshots']['premium_interactions'] = snapshot(1500, remaining, used=used)
    return data


class NormalizeTests(unittest.TestCase):
    def test_free_plan_headlines_chat(self):
        quota = normalize_quota(FREE_PLAN)
        self.assertEqual(quota['headline'], 'chat')
        self.assertEqual(quota['reset_at'], '2027-01-01T00:00:00.000Z')
        premium = quota['snapshots'][0]
        self.assertEqual(premium['id'], 'premium_interactions')
        self.assertEqual(premium['label'], 'AI credits')
        self.assertFalse(premium['has_quota'])

    def test_paid_plan_headlines_credits(self):
        quota = normalize_quota(paid_plan())
        self.assertEqual(quota['headline'], 'premium_interactions')
        premium = quota['snapshots'][0]
        self.assertEqual(premium['remaining'], 1240.0)
        self.assertEqual(premium['used'], 260.0)
        self.assertEqual(premium['percent_remaining'], 82.67)

    def test_label_without_token_billing(self):
        data = paid_plan()
        data['token_based_billing'] = False
        self.assertEqual(normalize_quota(data)['snapshots'][0]['label'], 'Premium requests')

    def test_used_falls_back_to_the_difference(self):
        self.assertEqual(normalize_snapshot('chat', {'entitlement': 200, 'remaining': 150}, 'Chat')['used'], 50.0)

    def test_remaining_is_clamped(self):
        self.assertEqual(normalize_snapshot('chat', {'entitlement': 100, 'remaining': 150}, 'Chat')['remaining'], 100.0)

    def test_unlimited_needs_no_numbers(self):
        unlimited = normalize_snapshot('chat', {'unlimited': True}, 'Chat')
        self.assertTrue(unlimited['has_quota'])
        self.assertEqual(unlimited['percent_remaining'], 100.0)
        self.assertIsNone(headline_id([unlimited]))

    def test_unreadable_quotas_raise(self):
        bad_payloads = (None, {}, {'quota_snapshots': []}, {'quota_snapshots': {'other': {}}},
                        {'quota_snapshots': {'chat': {'entitlement': 'x', 'remaining': 1}}})
        for payload in bad_payloads:
            with self.subTest(payload=payload):
                with self.assertRaises(ValueError):
                    normalize_quota(payload)


@unittest.skipUnless(HAS_FASTAPI, 'FastAPI is not installed')
class QuotaRouteTests(unittest.TestCase):
    def setUp(self):
        self.server = importlib.import_module('src.server')

    def call(self):
        response = asyncio.run(self.server.copilot_quota())
        return json.loads(response.body)

    def test_standalone_reports_unavailable(self):
        with mock.patch.object(self.server.state, 'copilot_paired_url', None):
            self.assertEqual(self.call(), {'available': False, 'reason': 'not_paired'})

    def test_paired_returns_the_normalized_quota(self):
        fetch = mock.AsyncMock(return_value=FREE_PLAN)
        with mock.patch.object(self.server.state, 'copilot_paired_url', PAIRED_URL), \
                mock.patch.object(self.server, 'fetch_usage', fetch):
            body = self.call()
        fetch.assert_awaited_once_with(PAIRED_URL)
        self.assertTrue(body['available'])
        self.assertEqual(body['headline'], 'chat')
        self.assertEqual(len(body['snapshots']), 3)

    def test_unreadable_quota_is_an_error(self):
        fetch = mock.AsyncMock(return_value={})
        with mock.patch.object(self.server.state, 'copilot_paired_url', PAIRED_URL), \
                mock.patch.object(self.server, 'fetch_usage', fetch):
            with self.assertRaises(HTTPError):
                self.call()


if __name__ == '__main__':
    unittest.main()
