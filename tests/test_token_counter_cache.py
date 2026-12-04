import unittest
from unittest import mock

from src.config import state
from src.endpoints import DEFAULT_CACHE_TTL_SECONDS
from src.token_counter import (
    _conversation_fingerprint,
    _credits_for,
    _model_cache_ttls,
    _ttl_key,
    count_conversation_tokens
)

T0 = 1764800000000
MINUTE_MS = 60 * 1000
MODEL = 'gpt-4o'
OTHER_MODEL = 'claude-sonnet-4.6'
PROMPT = 'Explain how prompt caching works in a few short paragraphs. ' * 20
RATE = {'input': 300, 'cached_input': 30, 'output': 1500}


def user(text, ts):
    return {'role': 'user', 'content': text, 'ts': ts}


def reply(model, ts, **extra):
    message = {'role': 'assistant', 'model': model, 'content': 'Here is an answer.', 'ts': ts}
    message.update(extra)
    return message


def conversation(*messages):
    return {'id': 'conv_1764800000000_test', 'messages': list(messages)}


def total(result, model_id, field):
    return sum(row.get(field, 0) for row in result.get(model_id, {}).values())


def two_turns(second_model=MODEL, gap_ms=MINUTE_MS, **second_extra):
    return conversation(
        user(PROMPT, T0),
        reply(MODEL, T0),
        user('And how long does the cache last?', T0 + gap_ms),
        reply(second_model, T0 + gap_ms, **second_extra),
    )


def first_turn_input():
    first = conversation(user(PROMPT, T0), reply(MODEL, T0))
    return total(count_conversation_tokens(first), MODEL, 'input')


class CachedEstimateTests(unittest.TestCase):
    def test_a_warm_second_turn_reuses_the_first_prompt(self):
        self.assertGreater(first_turn_input(), 0)
        result = count_conversation_tokens(two_turns())
        self.assertEqual(total(result, MODEL, 'cached'), first_turn_input())

    def test_the_first_turn_is_never_cached(self):
        result = count_conversation_tokens(conversation(user(PROMPT, T0), reply(MODEL, T0)))
        self.assertEqual(total(result, MODEL, 'cached'), 0)

    def test_a_gap_past_the_ttl_is_uncached(self):
        gap = (DEFAULT_CACHE_TTL_SECONDS + 1) * 1000
        self.assertEqual(total(count_conversation_tokens(two_turns(gap_ms=gap)), MODEL, 'cached'), 0)

    def test_a_longer_endpoint_ttl_keeps_it_warm(self):
        result = count_conversation_tokens(two_turns(gap_ms=10 * MINUTE_MS), frozenset(), {MODEL: 900})
        self.assertEqual(total(result, MODEL, 'cached'), first_turn_input())

    def test_a_different_model_starts_cold(self):
        result = count_conversation_tokens(two_turns(second_model=OTHER_MODEL))
        self.assertEqual(total(result, OTHER_MODEL, 'cached'), 0)

    def test_turns_without_timestamps_are_uncached(self):
        conv = two_turns()
        for message in conv['messages']:
            message.pop('ts')
        self.assertEqual(total(count_conversation_tokens(conv), MODEL, 'cached'), 0)

    def test_a_prune_between_turns_is_uncached(self):
        conv = two_turns(sentPrunedIdx=[0])
        conv['messages'][0]['originalContent'] = PROMPT
        conv['messages'][0]['prunedContent'] = 'Pruned by user'
        conv['messages'][1]['sentPrunedIdx'] = []
        self.assertEqual(total(count_conversation_tokens(conv), MODEL, 'cached'), 0)


class TtlTests(unittest.TestCase):
    def test_ttl_changes_invalidate_the_cache(self):
        conv = two_turns()
        self.assertNotEqual(_conversation_fingerprint(conv, '', ''),
                            _conversation_fingerprint(conv, '', MODEL + '=900'))

    def test_only_non_default_ttls_are_keyed(self):
        self.assertEqual(_ttl_key({MODEL: DEFAULT_CACHE_TTL_SECONDS}), '')
        self.assertEqual(_ttl_key({MODEL: 900, OTHER_MODEL: DEFAULT_CACHE_TTL_SECONDS}), MODEL + '=900')

    def test_ttls_come_from_each_model_endpoint(self):
        catalogue = {'data': [
            {'id': MODEL, '_raw_model_id': MODEL, '_custom_endpoint': {'cache_ttl_seconds': 900}},
            {'id': OTHER_MODEL, '_custom_endpoint': {}},
        ]}
        with mock.patch.object(state, 'models', catalogue):
            self.assertEqual(_model_cache_ttls(), {MODEL: 900, OTHER_MODEL: DEFAULT_CACHE_TTL_SECONDS})


class CreditTests(unittest.TestCase):
    def test_each_part_uses_its_own_rate(self):
        # 600k uncached x 300 + 400k cached x 30 + 100k output x 1500, per 1M tokens.
        self.assertAlmostEqual(_credits_for(1000000, 400000, 100000, RATE), 342.0)

    def test_cached_is_capped_at_the_input(self):
        self.assertAlmostEqual(_credits_for(100, 500, 0, RATE), 0.003)

    def test_no_rate_means_no_credits(self):
        self.assertEqual(_credits_for(1000, 0, 1000, None), 0.0)


if __name__ == '__main__':
    unittest.main()
