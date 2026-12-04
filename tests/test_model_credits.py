import unittest

from src.model_credits import CREDIT_UNIT, clean_credit_map, clean_entry, clean_rate, credit_config


class RateTests(unittest.TestCase):
    def test_numbers_and_numeric_strings(self):
        self.assertEqual(clean_rate(300), 300.0)
        self.assertEqual(clean_rate('30.5'), 30.5)
        self.assertEqual(clean_rate(None), 0.0)
        self.assertEqual(clean_rate(''), 0.0)

    def test_bad_rates_are_rejected(self):
        for value in (-1, 'abc', True, float('nan'), float('inf'), 2000000):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    clean_rate(value)


class EntryTests(unittest.TestCase):
    def test_all_zero_is_dropped(self):
        self.assertIsNone(clean_entry({'input': 0, 'cached_input': '', 'output': None}))

    def test_missing_fields_are_zero(self):
        self.assertEqual(clean_entry({'output': 1500}), {'input': 0.0, 'cached_input': 0.0, 'output': 1500.0})

    def test_map_keeps_priced_models_only(self):
        clean = clean_credit_map({'a': {'input': 300, 'cached_input': 30, 'output': 1500}, 'b': {}})
        self.assertEqual(list(clean), ['a'])

    def test_map_names_the_bad_model(self):
        with self.assertRaises(ValueError) as caught:
            clean_credit_map({'claude-sonnet-4.6': {'input': -5}})
        self.assertIn('claude-sonnet-4.6', str(caught.exception))

    def test_map_rejects_bad_ids(self):
        for bad in ('', '   ', 'x' * 301):
            with self.subTest(model_id=bad):
                with self.assertRaises(ValueError):
                    clean_credit_map({bad: {'input': 1}})


class ConfigTests(unittest.TestCase):
    def test_bad_saved_entries_are_skipped(self):
        settings = {'model_credits': {'models': {'good': {'input': 1}, 'bad': {'input': 'x'}, 'zero': {}}}}
        expected = {'unit': CREDIT_UNIT, 'models': {'good': {'input': 1.0, 'cached_input': 0.0, 'output': 0.0}}}
        self.assertEqual(credit_config(settings), expected)

    def test_missing_section(self):
        self.assertEqual(credit_config({}), {'unit': CREDIT_UNIT, 'models': {}})


if __name__ == '__main__':
    unittest.main()
